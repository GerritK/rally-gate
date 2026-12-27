// What a gate update says about itself (docs/updates.md "What is sent"), as
// pure logic: the head of the body, release.json and the version comparison.
// The formats are fixed; packages/shared/src/release.ts is their other half.
#pragma once

#include <gate_core.h>

namespace gate {

// "v1.2.3" or "v1.2.3-rc.1" as five numbers that compare in order. False for
// anything else: a development build ("v0.4.0-3-gabc1234") is no release.
inline bool versionParts(const char *p, long out[5]) {
  auto number = [&p](long &n) {
    const char *start = p;
    for (n = 0; *p >= '0' && *p <= '9' && p - start < 6; p++) n = n * 10 + (*p - '0');
    return p > start && (*start != '0' || p - start == 1);
  };
  if (*p++ != 'v' || !number(out[0]) || *p++ != '.' || !number(out[1]) || *p++ != '.' || !number(out[2]))
    return false;
  out[3] = 3;  // a release comes after its pre-releases
  out[4] = 0;
  if (!*p) return true;
  const char *stages[] = {"-alpha.", "-beta.", "-rc."};
  for (int i = 0; i < 3; i++) {
    size_t len = strlen(stages[i]);
    if (strncmp(p, stages[i], len) != 0) continue;
    p += len;
    out[3] = i;
    return number(out[4]) && !*p;
  }
  return false;
}

inline bool isReleaseVersion(const char *version) {
  long parts[5];
  return versionParts(version, parts);
}

// False also when either one is not a release: those are never updated.
inline bool isNewerRelease(const char *candidate, const char *current) {
  long a[5], b[5];
  if (!versionParts(candidate, a) || !versionParts(current, b)) return false;
  for (int i = 0; i < 5; i++)
    if (a[i] != b[i]) return a[i] > b[i];
  return false;
}

// Collects the body's head from the chunks it arrives in:
// "RGU1", u16 signature length, u32 manifest length, signature, manifest.
struct UpdateHead {
  static const size_t FIXED = 10;
  static const size_t MAX_SIGNATURE = 128;  // DER of a P-256 signature: at most 72
  static const size_t MAX_MANIFEST = 8192;  // about 200 B per file

  uint8_t buf[FIXED + MAX_SIGNATURE + MAX_MANIFEST];
  size_t used = 0;
  size_t signatureLen = 0, manifestLen = 0;
  bool invalid = false;

  size_t size() const { return FIXED + signatureLen + manifestLen; }
  bool complete() const { return manifestLen > 0 && used == size(); }
  const uint8_t *signature() const { return buf + FIXED; }
  const uint8_t *manifest() const { return buf + FIXED + signatureLen; }

  // Returns how many of the bytes belonged to the head.
  size_t feed(const uint8_t *data, size_t len) {
    size_t taken = 0;
    while (taken < len && !invalid && !complete()) {
      buf[used++] = data[taken++];
      if (used != FIXED) continue;
      size_t sig = (size_t)buf[4] << 8 | buf[5];
      size_t man = readBe32(buf + 6);
      invalid = memcmp(buf, "RGU1", 4) != 0 || sig == 0 || sig > MAX_SIGNATURE || man == 0 || man > MAX_MANIFEST;
      if (!invalid) signatureLen = sig, manifestLen = man;
    }
    return taken;
  }
};

// Just enough JSON to pick known fields out of an object that may gain others.
struct JsonReader {
  const char *p, *end;

  void space() {
    while (p < end && (*p == ' ' || *p == '\n' || *p == '\r' || *p == '\t')) p++;
  }

  bool take(char c) {
    space();
    if (p >= end || *p != c) return false;
    p++;
    return true;
  }

  // A string that doesn't fit becomes "", never a shorter one. No value read
  // here ever needs an escape, so an escaped character is only stepped over.
  bool string(char *out, size_t size) {
    if (!take('"')) return false;
    size_t n = 0;
    bool fits = true;
    for (; p < end && *p != '"'; p++) {
      if (*p == '\\' && ++p >= end) return false;
      if (n + 1 < size) out[n++] = *p;
      else fits = false;
    }
    if (size) out[fits ? n : 0] = '\0';
    return take('"');
  }

  bool number(uint32_t &out) {
    space();
    uint64_t n = 0;
    const char *start = p;
    for (; p < end && *p >= '0' && *p <= '9' && p - start < 10; p++) n = n * 10 + (*p - '0');
    out = (uint32_t)n;
    return p > start && n <= UINT32_MAX && (p == end || !strchr("0123456789.eE", *p));
  }

  template <typename F>
  bool object(F field) {
    if (!take('{')) return false;
    if (take('}')) return true;
    do {
      char key[16];
      if (!string(key, sizeof key) || !take(':') || !field(key)) return false;
    } while (take(','));
    return take('}');
  }

  template <typename F>
  bool array(F element) {
    if (!take('[')) return false;
    if (take(']')) return true;
    do {
      if (!element()) return false;
    } while (take(','));
    return take(']');
  }

  bool skip(int depth = 0) {
    if (depth > 8) return false;
    space();
    if (p >= end) return false;
    if (*p == '"') return string(nullptr, 0);
    if (*p == '{') return object([&](const char *) { return skip(depth + 1); });
    if (*p == '[') return array([&] { return skip(depth + 1); });
    const char *start = p;
    while (p < end && ((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'z') || strchr("+-.E", *p))) p++;
    return p > start;
  }
};

// release.json as far as one gate needs it.
struct UpdateManifest {
  char version[40] = "";
  bool listed = false;  // a file for this board
  uint32_t size = 0;
  char sha256[65] = "";
  bool forOtherBoard = false;  // `imageSize` is that of another board's file

  // Only once the signature is checked. False when it is no release.
  bool parse(const uint8_t *json, size_t len, const char *board, uint32_t imageSize) {
    JsonReader r = {(const char *)json, (const char *)json + len};
    bool ok = r.object([&](const char *key) {
      if (strcmp(key, "version") == 0) return r.string(version, sizeof version);
      if (strcmp(key, "files") != 0) return r.skip();
      return r.array([&] {
        char target[24] = "", hash[65] = "";
        uint32_t fileSize = 0;
        bool read = r.object([&](const char *field) {
          if (strcmp(field, "target") == 0) return r.string(target, sizeof target);
          if (strcmp(field, "size") == 0) return r.number(fileSize);
          if (strcmp(field, "sha256") == 0) return r.string(hash, sizeof hash);
          return r.skip();
        });
        if (strcmp(target, board) != 0) {
          forOtherBoard = forOtherBoard || fileSize == imageSize;
        } else if (!listed) {
          listed = true;
          size = fileSize;
          memcpy(sha256, hash, sizeof sha256);
        }
        return read;
      });
    });
    return ok && isReleaseVersion(version);
  }
};

}  // namespace gate
