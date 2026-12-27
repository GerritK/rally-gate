#include <gate_core.h>
#include <stdio.h>
#include <stdlib.h>
#include <unity.h>

using namespace gate;

void setUp() {}
void tearDown() {}

void test_ntp_timestamp_roundtrip() {
  uint8_t p[8];
  int64_t us = 1791493445123456LL;  // 2026-10-08T21:04:05.123456Z
  unixUsToNtp(us, p);
  int64_t back = ntpToUnixUs(p);
  TEST_ASSERT_TRUE(back >= us - 1 && back <= us);
}

void test_ntp_sample_symmetric_path() {
  // Server 500ms ahead, 10ms each way, 1ms processing.
  NtpSample s = ntpSample(1000000, 1510000, 1511000, 1021000);
  TEST_ASSERT_EQUAL_INT64(500000, s.offsetUs);
  TEST_ASSERT_EQUAL_INT64(20000, s.delayUs);
}

void test_iso_time() {
  char out[25];
  isoTime(1791493445123456LL, out);
  TEST_ASSERT_EQUAL_STRING("2026-10-08T21:04:05.123Z", out);
}

void test_uid_hex() {
  uint8_t uid[] = {0x04, 0xa1, 0x0b, 0xff, 0x00, 0x7c, 0x80};
  char out[21];
  uidHex(uid, sizeof uid, out);
  TEST_ASSERT_EQUAL_STRING("04A10BFF007C80", out);
}

void test_uuid_v4_bits() {
  uint8_t b[16];
  memset(b, 0xff, sizeof b);
  char out[37];
  uuidV4(b, out);
  TEST_ASSERT_EQUAL_STRING("ffffffff-ffff-4fff-bfff-ffffffffffff", out);
}

Detection detectionAt(int64_t wallUs, uint32_t bootId, int64_t monoUs) {
  Detection t = {};
  t.wallUs = wallUs;
  t.bootId = bootId;
  t.monoUs = monoUs;
  return t;
}

void test_detection_time_known_at_detection() {
  int64_t out = 0;
  Detection t = detectionAt(5000, 1, 10);
  TEST_ASSERT_TRUE(resolveDetectionTime(t, 2, false, 0, 0, &out) == DetectionTime::Known);
  TEST_ASSERT_EQUAL_INT64(5000, out);
}

void test_detection_time_waits_for_sync() {
  int64_t out = 0;
  Detection t = detectionAt(0, 1, 10);
  TEST_ASSERT_TRUE(resolveDetectionTime(t, 1, false, 0, 0, &out) == DetectionTime::NotYetSyncedWait);
}

void test_detection_time_from_monotonic_after_sync() {
  int64_t out = 0;
  Detection t = detectionAt(0, 1, 2000000);  // detected 2s after boot
  // Synced; 8s after boot it is 1000s wall time, so the detection was 6s earlier.
  TEST_ASSERT_TRUE(resolveDetectionTime(t, 1, true, 1000000000, 8000000, &out) == DetectionTime::Known);
  TEST_ASSERT_EQUAL_INT64(994000000, out);
}

void test_detection_time_unknown_across_reboot() {
  int64_t out = 0;
  Detection t = detectionAt(0, 1, 2000000);
  TEST_ASSERT_TRUE(resolveDetectionTime(t, 2, true, 1000000000, 8000000, &out) == DetectionTime::Unknown);
  TEST_ASSERT_EQUAL_INT64(1000000000, out);
}

// Line `n` of test/mqtt-messages.txt, "<topic> <payload>". rally-server's tests
// read the same lines, so neither side can change the format alone.
void assertMessage(int n, const char *topic, const char *payload) {
  FILE *f = fopen("test/mqtt-messages.txt", "r");
  TEST_ASSERT_NOT_NULL_MESSAGE(f, "test/mqtt-messages.txt: run from firmware/esp32-gate");
  char expected[512] = "";
  for (int i = 0; i <= n; i++) TEST_ASSERT_NOT_NULL(fgets(expected, sizeof expected, f));
  fclose(f);
  expected[strcspn(expected, "\r\n")] = '\0';
  char actual[512];
  snprintf(actual, sizeof actual, "%s %s", topic, payload);
  TEST_ASSERT_EQUAL_STRING(expected, actual);
}

void test_detection_messages() {
  Detection t = {};
  strcpy(t.gateId, "CLUB_CHECKIN");
  strcpy(t.eventId, "0f8fad5b-d9cb-469f-a165-70867728950e");
  strcpy(t.uid, "04A10BFF007C80");
  char topic[64], out[320];
  gateTopic(t.gateId, "detections", topic);
  detectionJson(t, 1791493445123456LL, false, out, sizeof out);
  assertMessage(0, topic, out);
  detectionJson(t, 1791493445123456LL, true, out, sizeof out);
  assertMessage(1, topic, out);
}

void test_heartbeat_messages() {
  char topic[64], out[256];
  gateTopic("CLUB_CHECKIN", "heartbeat", topic);
  heartbeatJson("v0.3.0", "xiao-s3", 1791493445123456LL, true, 0.412f, out, sizeof out);
  assertMessage(2, topic, out);
  heartbeatJson("v0.3.0", "xiao-c5", 0, false, 0, out, sizeof out);
  assertMessage(3, topic, out);
}

void test_valid_gate_id() {
  TEST_ASSERT_TRUE(validGateId("CLUB_START_WP1"));
  TEST_ASSERT_FALSE(validGateId(""));
  TEST_ASSERT_FALSE(validGateId("club_start"));
  TEST_ASSERT_FALSE(validGateId("A/B"));
  TEST_ASSERT_FALSE(validGateId("A+"));
}

void test_check_buffered() {
  Detection d = {};
  d.magic = DETECTION_MAGIC;
  strcpy(d.gateId, "ESP32_A1B2C3");
  TEST_ASSERT_TRUE(checkBuffered(d, sizeof d, "ESP32_A1B2C3") == Buffered::Send);
  TEST_ASSERT_TRUE(checkBuffered(d, sizeof d, "START_WP1") == Buffered::ForeignGate);
  TEST_ASSERT_TRUE(checkBuffered(d, sizeof d, "ESP32_A1B2") == Buffered::ForeignGate);
  TEST_ASSERT_TRUE(checkBuffered(d, sizeof d - 1, "ESP32_A1B2C3") == Buffered::Unreadable);
  d.magic = 0x52475430;  // a previous layout
  TEST_ASSERT_TRUE(checkBuffered(d, sizeof d, "ESP32_A1B2C3") == Buffered::Unreadable);
}

void test_json_escape() {
  char out[32];
  jsonEscape("a\"b\\c\nd", out, sizeof out);
  TEST_ASSERT_EQUAL_STRING("a\\\"b\\\\c\\u000ad", out);
  jsonEscape("0123456789012345678901234567890123", out, 16);
  TEST_ASSERT_TRUE(strlen(out) < 16);
}

// A crystal 37ppm slow, synced every 64s for an hour (past the window slide),
// each sample off by ±1.5ms as on Wi-Fi; `outlierAt` adds 150ms to one sample.
// Returns the clock's error just before the last sync.
static int64_t simulateClock(ClockRate &rate, int outlierAt) {
  const int64_t poll = 64000000;
  int64_t sys = 0, error = 0;
  for (int k = 1; k <= 60; k++) {
    int64_t mono = k * poll;
    sys += poll - poll * 37 / 1000000;
    error = mono - (sys + rate.correctionUs(mono));
    int64_t phase = phaseCorrectionUs(error + (k % 2 ? 1500 : -1500) + (k == outlierAt ? 150000 : 0));
    sys += phase;
    rate.onSync(phase, mono, false);
  }
  return error;
}

void test_clock_rate_converges() {
  ClockRate rate;
  int64_t error = simulateClock(rate, 0);
  TEST_ASSERT_TRUE(rate.ppm > 36 && rate.ppm < 38);
  TEST_ASSERT_TRUE(llabs(error) < 1500);
}

void test_clock_rate_outlier_cancels() {
  // The next sync takes the 150ms back, so the sum doesn't keep it.
  ClockRate rate;
  simulateClock(rate, 40);
  TEST_ASSERT_TRUE(rate.ppm > 36 && rate.ppm < 38);
}

void test_phase_correction() {
  TEST_ASSERT_EQUAL_INT64(-700, phaseCorrectionUs(-1400));
  TEST_ASSERT_EQUAL_INT64(150000, phaseCorrectionUs(150000));
}

void test_delay_filter() {
  DelayFilter f;
  TEST_ASSERT_TRUE(f.accept(5000));
  TEST_ASSERT_TRUE(f.accept(13000));    // within 2x + 4ms
  TEST_ASSERT_FALSE(f.accept(300000));  // server busy
  TEST_ASSERT_TRUE(f.accept(6000));
  // A path that stays slow is accepted after MAX_SKIPS and becomes the usual.
  for (int i = 0; i < DelayFilter::MAX_SKIPS; i++) TEST_ASSERT_FALSE(f.accept(50000));
  TEST_ASSERT_TRUE(f.accept(50000));
  TEST_ASSERT_TRUE(f.accept(60000));
}

void test_status_ready_then_lost_then_ready() {
  StatusTracker s;
  TEST_ASSERT_EQUAL(Status::None, s.next(0, false, true, true));
  TEST_ASSERT_EQUAL(Status::Ready, s.next(1000, true, true, true));
  TEST_ASSERT_EQUAL(Status::None, s.next(2000, true, true, true));
  // A hiccup under 15s is silent both ways.
  TEST_ASSERT_EQUAL(Status::None, s.next(3000, false, true, true));
  TEST_ASSERT_EQUAL(Status::None, s.next(17999, false, true, true));
  TEST_ASSERT_EQUAL(Status::None, s.next(18000, true, true, true));
  // Longer is heard once, and the return is announced.
  TEST_ASSERT_EQUAL(Status::None, s.next(20000, false, true, true));
  TEST_ASSERT_EQUAL(Status::ConnectionLost, s.next(35000, false, true, true));
  TEST_ASSERT_EQUAL(Status::None, s.next(40000, false, true, true));
  TEST_ASSERT_EQUAL(Status::Ready, s.next(50000, true, true, true));
}

void test_status_never_connected_is_silent() {
  StatusTracker s;
  for (int64_t t = 0; t < 300000; t += 1000) TEST_ASSERT_EQUAL(Status::None, s.next(t, false, true, true));
}

void test_status_clock_withholds_ready_and_warns_once() {
  StatusTracker s;
  TEST_ASSERT_EQUAL(Status::None, s.next(0, true, true, false));
  TEST_ASSERT_EQUAL(Status::None, s.next(59999, true, true, false));
  TEST_ASSERT_EQUAL(Status::ClockUnsynced, s.next(60000, true, true, false));
  TEST_ASSERT_EQUAL(Status::None, s.next(61000, true, true, false));
  TEST_ASSERT_EQUAL(Status::Ready, s.next(62000, true, true, true));
}

void test_status_reader_missing_withholds_ready() {
  StatusTracker s;
  TEST_ASSERT_EQUAL(Status::None, s.next(0, true, false, true));
  TEST_ASSERT_EQUAL(Status::Ready, s.next(1000, true, true, true));
}

void test_sha256() {
  uint8_t out[32];
  char hex[65];
  Sha256 h;
  h.update((const uint8_t *)"abc", 3);
  h.finish(out);
  hexLower(out, 32, hex);
  TEST_ASSERT_EQUAL_STRING("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", hex);
}

// The vector gate-key.spec.ts and gate-pairing.service.spec.ts share.
void test_gate_password() {
  uint8_t key[32];
  memset(key, 0xaa, sizeof key);
  char out[86];
  gatePassword(key, "G1", 1800000060000LL, false, out);
  TEST_ASSERT_EQUAL_STRING(
      "1800000060000.4231b15975d7e3739ed595c7308c5cb7aee07c44536aa735be18c701e45de59a", out);
  gatePassword(key, "G1", 1800000060000LL, true, out);
  TEST_ASSERT_EQUAL_STRING("key:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", out);
}

// The vector access.spec.ts and gate-pairing.service.spec.ts share.
void test_config_pass() {
  uint8_t key[32];
  memset(key, 0xaa, sizeof key);
  const char *pass = "1800000060000.cec4c7c97d5c4899e5ebc6b33e679d2bbb5e6a4eb34632478ad54024ecedd02b";
  const int64_t now = 1800000000000LL;
  TEST_ASSERT_TRUE(validSigned(key, "config.G1.", pass, 60000, now));
  TEST_ASSERT_TRUE(validSigned(key, "config.G1.", pass, 60000, now + 69000));
  TEST_ASSERT_FALSE(validSigned(key, "config.G1.", pass, 60000, now + 71000));
  TEST_ASSERT_FALSE(validSigned(key, "config.G1.", pass, 60000, now - 11000));
  TEST_ASSERT_FALSE(validSigned(key, "config.G2.", pass, 60000, now));
  // The broker token for the same expiry is no pass.
  TEST_ASSERT_FALSE(validSigned(
      key, "config.G1.", "1800000060000.4231b15975d7e3739ed595c7308c5cb7aee07c44536aa735be18c701e45de59a",
      60000, now));
  TEST_ASSERT_FALSE(validSigned(key, "config.G1.", "", 60000, now));
  TEST_ASSERT_FALSE(validSigned(key, "config.G1.", "1800000060000.", 60000, now));
  char session[86];
  signExpiry(key, "session.", now + 3600000, session);
  TEST_ASSERT_TRUE(validSigned(key, "session.", session, 3600000, now));
  TEST_ASSERT_FALSE(validSigned(key, "config.G1.", session, 60000, now));
}

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_ntp_timestamp_roundtrip);
  RUN_TEST(test_ntp_sample_symmetric_path);
  RUN_TEST(test_iso_time);
  RUN_TEST(test_uid_hex);
  RUN_TEST(test_uuid_v4_bits);
  RUN_TEST(test_detection_time_known_at_detection);
  RUN_TEST(test_detection_time_waits_for_sync);
  RUN_TEST(test_detection_time_from_monotonic_after_sync);
  RUN_TEST(test_detection_time_unknown_across_reboot);
  RUN_TEST(test_detection_messages);
  RUN_TEST(test_heartbeat_messages);
  RUN_TEST(test_valid_gate_id);
  RUN_TEST(test_check_buffered);
  RUN_TEST(test_json_escape);
  RUN_TEST(test_clock_rate_converges);
  RUN_TEST(test_clock_rate_outlier_cancels);
  RUN_TEST(test_phase_correction);
  RUN_TEST(test_delay_filter);
  RUN_TEST(test_status_ready_then_lost_then_ready);
  RUN_TEST(test_status_never_connected_is_silent);
  RUN_TEST(test_status_clock_withholds_ready_and_warns_once);
  RUN_TEST(test_status_reader_missing_withholds_ready);
  RUN_TEST(test_sha256);
  RUN_TEST(test_gate_password);
  RUN_TEST(test_config_pass);
  return UNITY_END();
}
