// Pure logic with no Arduino dependency, so `pio test -e native` can run it.
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

namespace gate {

// Seconds between the NTP epoch (1900) and the Unix epoch (1970). The 32-bit
// seconds field wraps in 2036, same as rally-server's NtpService.
const int64_t NTP_EPOCH_OFFSET_S = 2208988800LL;

inline uint32_t readBe32(const uint8_t *p) {
  return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

inline void writeBe32(uint8_t *p, uint32_t v) {
  p[0] = v >> 24;
  p[1] = v >> 16;
  p[2] = v >> 8;
  p[3] = v;
}

inline int64_t ntpToUnixUs(const uint8_t *p) {
  int64_t seconds = (int64_t)readBe32(p) - NTP_EPOCH_OFFSET_S;
  int64_t fractionUs = ((uint64_t)readBe32(p + 4) * 1000000ULL) >> 32;
  return seconds * 1000000 + fractionUs;
}

inline void unixUsToNtp(int64_t us, uint8_t *p) {
  writeBe32(p, (uint32_t)(us / 1000000 + NTP_EPOCH_OFFSET_S));
  writeBe32(p + 4, (uint32_t)(((uint64_t)(us % 1000000) << 32) / 1000000));
}

struct NtpSample {
  int64_t offsetUs;  // add to the local clock to get the server's
  int64_t delayUs;   // round trip, minus the server's own processing time
};

// RFC 5905: t1 request sent, t2 server received, t3 server replied, t4 reply
// received; t1/t4 on our clock, t2/t3 on the server's.
inline NtpSample ntpSample(int64_t t1, int64_t t2, int64_t t3, int64_t t4) {
  return {((t2 - t1) + (t3 - t4)) / 2, (t4 - t1) - (t3 - t2)};
}

// How much of a measured offset adjtime() gets. One Wi-Fi sample is off by
// ±1.5ms, about what the crystal drifts in a whole poll, so a small offset is
// halved rather than trusted; a large one is a real error and taken whole.
inline int64_t phaseCorrectionUs(int64_t offsetUs) {
  return llabs(offsetUs) < 5000 ? offsetUs / 2 : offsetUs;
}

// The frequency half of the clock discipline; adjtime() on each sync is the
// phase half. The phase half alone leaves the crystal's rate error (~30ppm
// measured, 2.4ms per 64s poll) to pile up between syncs, and a beam time
// subtracts two gates' clocks. Times monotonic µs since boot.
//
// The rate is everything corrected since a reference sync, divided by the time
// since. A noisy sample's error is undone by the next sync's correction, so
// the sum is off by about one sample's noise however long the window: ±3ppm
// after 10 minutes. The window slides between 15 and 30 minutes, since the
// rate follows temperature over a day.
struct ClockRate {
  static constexpr int64_t WINDOW_US = 30LL * 60 * 1000000;
  struct Mark {
    int64_t monoUs;  // -1: none
    int64_t appliedUs;
    int64_t correctionUs;
  };

  double ppm = 0;
  int64_t baseUs = 0;     // correction accumulated before anchorUs
  int64_t anchorUs = 0;   // where the current ppm took over
  int64_t appliedUs = 0;  // phase corrections summed since boot
  Mark ref = {-1, 0, 0}, next = {-1, 0, 0};

  int64_t correctionUs(int64_t monoUs) const {
    return baseUs + (int64_t)(ppm * (monoUs - anchorUs) / 1e6);
  }

  // phaseUs: what adjtime() was handed on this sync. A step isn't drift and
  // restarts the window.
  void onSync(int64_t phaseUs, int64_t monoUs, bool stepped) {
    if (stepped) {
      ref = next = {-1, 0, 0};
      return;
    }
    int64_t corr = correctionUs(monoUs);
    appliedUs += phaseUs;
    Mark now = {monoUs, appliedUs, corr};
    // An outlier on the reference sync would never be undone inside the
    // window, so only a small correction may become one.
    bool markable = llabs(phaseUs) < 5000;
    if (ref.monoUs < 0) {
      if (markable) ref = now;
      return;
    }
    if (monoUs - ref.monoUs >= WINDOW_US && next.monoUs >= 0) {
      ref = next;
      next = {-1, 0, 0};
    }
    if (monoUs - ref.monoUs >= WINDOW_US / 2 && next.monoUs < 0 && markable) next = now;
    if (monoUs <= ref.monoUs) return;

    baseUs = corr;
    anchorUs = monoUs;
    ppm = (double)(appliedUs - ref.appliedUs + corr - ref.correctionUs) * 1e6 / (monoUs - ref.monoUs);
    if (ppm > 500) ppm = 500;
    if (ppm < -500) ppm = -500;
  }
};

// An NTP offset is off by at most half the round trip. A round trip well above
// the usual one (rally-server busy starting up or under load) is skipped, as
// chrony's maxdelayratio does. After MAX_SKIPS in a row the path itself has
// changed, so the new round trip becomes the usual one.
struct DelayFilter {
  static const int MAX_SKIPS = 12;
  int64_t minUs = INT64_MAX;
  int skips = 0;

  bool accept(int64_t delayUs) {
    if (delayUs < minUs) minUs = delayUs;
    if (delayUs <= minUs * 2 + 4000 || ++skips > MAX_SKIPS) {
      if (skips > MAX_SKIPS) minUs = delayUs;
      skips = 0;
      return true;
    }
    return false;
  }
};

// "2026-10-08T21:04:05.123Z", what the server parses as timestampGate/sentAt.
inline void isoTime(int64_t unixUs, char out[25]) {
  time_t seconds = (time_t)(unixUs / 1000000);
  struct tm t;
  gmtime_r(&seconds, &t);
  snprintf(out, 25, "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", t.tm_year + 1900,
           t.tm_mon + 1, t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec,
           (int)(unixUs % 1000000 / 1000));
}

// Uppercase hex, no separators, in the order the tag reports. The registration
// desk has to enter exactly this, see docs/esp32-gate.md "Identifying a driver".
inline void uidHex(const uint8_t *uid, size_t len, char *out) {
  for (size_t i = 0; i < len; i++) snprintf(out + 2 * i, 3, "%02X", uid[i]);
  out[2 * len] = '\0';
}

inline void uuidV4(uint8_t b[16], char out[37]) {
  b[6] = (b[6] & 0x0F) | 0x40;
  b[8] = (b[8] & 0x3F) | 0x80;
  snprintf(out, 37,
           "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
           b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10],
           b[11], b[12], b[13], b[14], b[15]);
}

// A detection as buffered in flash, before it is known whether the clock is
// synced. Written raw, so a layout change bumps DETECTION_MAGIC rather than
// misreading detections a previous firmware left in the buffer.
const uint32_t DETECTION_MAGIC = 0x52475431;  // "RGT1"

struct Detection {
  uint32_t magic;
  char gateId[33];    // at detection, so a rename never re-attributes buffered detections
  char eventId[37];
  char uid[21];       // up to 10-byte UIDs
  int64_t wallUs;     // 0 when the detection came before the first sync
  uint32_t bootId;    // boot counter at detection, monoUs is only valid within it
  int64_t monoUs;     // esp_timer_get_time() at detection
};

enum class Buffered { Send, Unreadable, ForeignGate };

// Whether a detection read back from flash can still be sent. The broker lets
// a gate publish only under its own login id and drops the whole connection
// on any other topic, so one detection under an old Gate ID would block every
// detection behind it, for good.
inline Buffered checkBuffered(const Detection &d, size_t bytesRead, const char *gateId) {
  if (bytesRead != sizeof d || d.magic != DETECTION_MAGIC) return Buffered::Unreadable;
  if (strncmp(d.gateId, gateId, sizeof d.gateId) != 0) return Buffered::ForeignGate;
  return Buffered::Send;
}

enum class DetectionTime { Known, NotYetSyncedWait, Unknown };

// A detection before the first sync gets its time back from the monotonic
// clock once synced. A reboot in between leaves no reference, so it is sent
// with the time of sending and flagged: presence proven, time of day not.
inline DetectionTime resolveDetectionTime(const Detection &d, uint32_t bootId,
                                          bool synced, int64_t nowWallUs,
                                          int64_t nowMonoUs, int64_t *outUs) {
  if (d.wallUs != 0) {
    *outUs = d.wallUs;
    return DetectionTime::Known;
  }
  if (!synced) return DetectionTime::NotYetSyncedWait;
  if (d.bootId == bootId) {
    *outUs = nowWallUs - (nowMonoUs - d.monoUs);
    return DetectionTime::Known;
  }
  *outUs = nowWallUs;
  return DetectionTime::Unknown;
}

enum class Status { None, ConnectionLost, ClockUnsynced, Ready };

// Which status sound a marshal should hear next, polled with the current state.
// The same rules as StatusSignals in apps/gate/src/agent/status-signals.ts;
// `ready` means connected, reader found and clock synced.
struct StatusTracker {
  static const uint32_t LOST_AFTER_MS = 15000;
  static const uint32_t CLOCK_BAD_AFTER_MS = 60000;

  bool needReady = true, everConnected = false, lostAnnounced = false, clockAnnounced = false;
  int64_t downSince = -1, clockBadSince = -1;

  Status next(int64_t now, bool connected, bool readerFound, bool clockSynced) {
    if (connected) {
      everConnected = true;
      downSince = -1;
      if (lostAnnounced) {
        lostAnnounced = false;
        needReady = true;
      }
    } else if (everConnected && !lostAnnounced) {
      if (downSince < 0) downSince = now;
      if (now - downSince >= LOST_AFTER_MS) {
        lostAnnounced = true;
        return Status::ConnectionLost;
      }
    }

    if (!clockSynced) {
      if (clockBadSince < 0) clockBadSince = now;
      if (!clockAnnounced && now - clockBadSince >= CLOCK_BAD_AFTER_MS) {
        clockAnnounced = true;
        return Status::ClockUnsynced;
      }
    } else {
      clockBadSince = -1;
      if (clockAnnounced) {
        clockAnnounced = false;
        needReady = true;
      }
    }

    if (needReady && connected && readerFound && clockSynced) {
      needReady = false;
      return Status::Ready;
    }
    return Status::None;
  }
};

// Every value here is generated by the firmware (hex, UUID, ISO time) or a
// gate id restricted to [A-Z0-9_], so nothing needs JSON escaping.
inline int detectionJson(const Detection &d, int64_t timeUs, bool timeUnknown,
                         char *out, size_t size) {
  char iso[25];
  isoTime(timeUs, iso);
  return snprintf(out, size,
                  "{\"eventId\":\"%s\",\"gateId\":\"%s\",\"transponderId\":\"%s\","
                  "\"transponderKind\":\"NFC\",\"timestampGate\":\"%s\","
                  "\"source\":\"nfc\"%s}",
                  d.eventId, d.gateId, d.uid, iso,
                  timeUnknown ? ",\"metadata\":{\"timeUnknown\":true}" : "");
}

// `sentAtUs` 0 while the clock was never set: a 1970 timestamp would read on
// the server as a gate fifty years off. ntpSynced/ntpOffsetMs are named for
// chrony, filled from our own client: same meaning, see gate-heartbeat.ts.
inline int heartbeatJson(const char *version, const char *board, int64_t sentAtUs,
                         bool synced, float offsetMs, char *out, size_t size) {
  char sentAt[40] = "";
  if (sentAtUs != 0) {
    char iso[25];
    isoTime(sentAtUs, iso);
    snprintf(sentAt, sizeof sentAt, ",\"sentAt\":\"%s\"", iso);
  }
  char offset[40] = "";
  if (synced) snprintf(offset, sizeof offset, ",\"ntpOffsetMs\":%.3f", offsetMs);
  return snprintf(out, size,
                  "{\"capabilities\":\"nfc\",\"version\":\"%s\",\"board\":\"%s\"%s,"
                  "\"ntpSynced\":%s%s}",
                  version, board, sentAt, synced ? "true" : "false", offset);
}

// `kind` is "detections" or "heartbeat".
inline void gateTopic(const char *gateId, const char *kind, char out[64]) {
  snprintf(out, 64, "rally/gates/%s/%s", gateId, kind);
}

// GATE_ID_PATTERN in packages/shared, by hand: the server ignores heartbeats
// from any other id, and the Pi gates use the same rule.
inline bool validGateId(const char *id) {
  size_t len = strlen(id);
  if (len == 0 || len > 32) return false;
  for (size_t i = 0; i < len; i++) {
    char c = id[i];
    if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_')) return false;
  }
  return true;
}

// For the strings a marshal typed (SSID, server host) on the status page.
inline void jsonEscape(const char *in, char *out, size_t size) {
  size_t o = 0;
  for (; *in && o + 7 < size; in++) {
    unsigned char c = *in;
    if (c == '"' || c == '\\') {
      out[o++] = '\\';
      out[o++] = c;
    } else if (c < 0x20) {
      o += snprintf(out + o, size - o, "\\u%04x", c);
    } else {
      out[o++] = c;
    }
  }
  out[o] = '\0';
}

// SHA-256 and HMAC here rather than mbedtls, so the native tests check the
// token against the same vector as gate-agent and rally-server.
struct Sha256 {
  uint32_t h[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                   0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  uint8_t buf[64];
  size_t used = 0;
  uint64_t bits = 0;

  static uint32_t rotr(uint32_t x, int n) { return x >> n | x << (32 - n); }

  void block(const uint8_t *p) {
    static const uint32_t k[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
    uint32_t w[64];
    for (int i = 0; i < 16; i++) w[i] = readBe32(p + 4 * i);
    for (int i = 16; i < 64; i++) {
      uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (int i = 0; i < 64; i++) {
      uint32_t t1 = hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
      uint32_t t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      hh = g, g = f, f = e, e = d + t1, d = c, c = b, b = a, a = t1 + t2;
    }
    h[0] += a, h[1] += b, h[2] += c, h[3] += d, h[4] += e, h[5] += f, h[6] += g, h[7] += hh;
  }

  void update(const uint8_t *p, size_t len) {
    bits += (uint64_t)len * 8;
    while (len--) {
      buf[used++] = *p++;
      if (used == 64) block(buf), used = 0;
    }
  }

  void finish(uint8_t out[32]) {
    uint64_t total = bits;
    uint8_t pad = 0x80;
    update(&pad, 1);
    pad = 0;
    while (used != 56) update(&pad, 1);
    for (int i = 7; i >= 0; i--) buf[used++] = total >> (8 * i);
    block(buf);
    for (int i = 0; i < 8; i++) writeBe32(out + 4 * i, h[i]);
  }
};

inline void hmacSha256(const uint8_t key[32], const uint8_t *msg, size_t len, uint8_t out[32]) {
  uint8_t pad[64];
  Sha256 inner, outer;
  for (int i = 0; i < 64; i++) pad[i] = (i < 32 ? key[i] : 0) ^ 0x36;
  inner.update(pad, 64);
  inner.update(msg, len);
  inner.finish(out);
  for (int i = 0; i < 64; i++) pad[i] = (i < 32 ? key[i] : 0) ^ 0x5c;
  outer.update(pad, 64);
  outer.update(out, 32);
  outer.finish(out);
}

inline void hexLower(const uint8_t *b, size_t len, char *out) {
  for (size_t i = 0; i < len; i++) snprintf(out + 2 * i, 3, "%02x", b[i]);
  out[2 * len] = '\0';
}

// "<expiryMs>.<hex HMAC(key, prefix + expiryMs)>": the broker token (prefix
// "<gateId>."), the config pass ("config.<gateId>.") and the session cookie
// ("session."), as in apps/gate (docs/auth.md). out needs 86 bytes.
inline void signExpiry(const uint8_t key[32], const char *prefix, int64_t expiryMs, char out[86]) {
  char msg[64];
  int n = snprintf(msg, sizeof msg, "%s%lld", prefix, (long long)expiryMs);
  uint8_t mac[32];
  hmacSha256(key, (const uint8_t *)msg, n, mac);
  n = snprintf(out, 86, "%lld.", (long long)expiryMs);
  hexLower(mac, 32, out + n);
}

// The MQTT password, as gatePassword() in apps/gate/src/agent/gate-key.ts:
// the signed token, or "key:<hex key>" once the server answered CONNACK 4
// (docs/auth.md "Gates"). out needs 86 bytes.
inline void gatePassword(const uint8_t key[32], const char *gateId, int64_t expiryMs,
                         bool sendKey, char out[86]) {
  if (sendKey) {
    memcpy(out, "key:", 4);
    hexLower(key, 32, out + 4);
    return;
  }
  char prefix[40];
  snprintf(prefix, sizeof prefix, "%s.", gateId);
  signExpiry(key, prefix, expiryMs, out);
}

// A pass or session cookie signed with prefix, its expiry within lifetimeMs
// of now, 10 s of slack either way for clocks, as access.ts in apps/gate.
inline bool validSigned(const uint8_t key[32], const char *prefix, const char *value,
                        int64_t lifetimeMs, int64_t nowMs) {
  char *end;
  long long expiry = strtoll(value, &end, 10);
  if (end == value || *end != '.' || expiry < nowMs - 10000 || expiry > nowMs + lifetimeMs + 10000)
    return false;
  char expected[86];
  signExpiry(key, prefix, expiry, expected);
  size_t len = strlen(expected);
  if (strlen(value) != len) return false;
  uint8_t diff = 0;  // constant time, like timingSafeEqual
  for (size_t i = 0; i < len; i++) diff |= expected[i] ^ value[i];
  return diff == 0;
}

}  // namespace gate
