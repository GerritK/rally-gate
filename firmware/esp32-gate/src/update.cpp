// A new firmware through POST /api/update (docs/updates.md): checked while it
// is written into the unused app slot, selected only once all of it is right.
#include <Preferences.h>
#include <esp_ota_ops.h>
#include <mbedtls/pk.h>
#include <update_core.h>

#include <memory>

#include "gate.h"
#include "release_keys.h"

static const uint32_t PROVE_WITHIN_MS = 180000;

// Arduino's default marks every image good before our code runs, which would
// leave the bootloader nothing to go back from.
extern "C" bool verifyRollbackLater() { return true; }

// Only set after an update: an image flashed over USB, or one that proved
// itself once, is never in this state and so never goes back.
static bool proving = false;
// The update came while the server was out of reach, over the emergency Wi-Fi:
// waiting for it would undo every such update, so opening the page counts too.
static bool pageProves = false;

static void keep(const char *why) {
  proving = esp_ota_mark_app_valid_cancel_rollback() != ESP_OK;
  if (!proving) Serial.printf("[update] %s, keeping the new firmware\n", why);
}

void updateBegin() {
  esp_ota_img_states_t state;
  proving = esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
            state == ESP_OTA_IMG_PENDING_VERIFY;
  if (!proving) return;
  Preferences prefs;
  pageProves = prefs.begin("update", true) && prefs.getBool("offline", false);
  Serial.printf("[update] new firmware, has 3 minutes to reach the server%s\n",
                pageProves ? " or have its page opened" : "");
}

void updateTick() {
  if (!proving) return;
  if (uplinkConnected()) {
    keep("reached the server");
  } else if (millis() > PROVE_WITHIN_MS) {
    Serial.println("[update] server not reached, going back to the previous firmware");
    proving = false;  // returns only when there is nothing to go back to
    esp_ota_mark_app_invalid_rollback_and_reboot();
  }
}

void updatePageOpened() {
  if (proving && pageProves) keep("page opened");
}

struct Update {
  gate::UpdateHead head;
  gate::UpdateManifest manifest;
  gate::Sha256 hash;
  size_t bodySize = 0;
  size_t received = 0;  // of the image
  const esp_partition_t *slot = nullptr;
  esp_ota_handle_t handle = 0;
  bool writing = false;
  bool offline = false;
  int status = 0;  // 0: not refused
  const char *error = nullptr;

  ~Update() {
    if (writing) esp_ota_abort(handle);
  }
  void refuse(int withStatus, const char *withError) {
    if (error) return;
    status = withStatus;
    error = withError;
    Serial.printf("[update] refused: %s\n", error);
  }
};
static std::unique_ptr<Update> update;

static bool signedByRelease(const gate::UpdateHead &head) {
  uint8_t digest[32];
  gate::Sha256 hash;
  hash.update(head.manifest(), head.manifestLen);
  hash.finish(digest);
  for (const char *const *pem = RELEASE_PUBLIC_KEYS; *pem; pem++) {
    mbedtls_pk_context key;
    mbedtls_pk_init(&key);
    bool ok = mbedtls_pk_parse_public_key(&key, (const uint8_t *)*pem, strlen(*pem) + 1) == 0 &&
              mbedtls_pk_verify(&key, MBEDTLS_MD_SHA256, digest, sizeof digest, head.signature(),
                                head.signatureLen) == 0;
    mbedtls_pk_free(&key);
    if (ok) return true;
  }
  return false;
}

// The head is complete: everything that can be refused before the image.
static void checkHead() {
  Update &u = *update;
  gate::UpdateManifest &m = u.manifest;
  size_t imageSize = u.bodySize - u.head.size();
  if (!signedByRelease(u.head) || !m.parse(u.head.manifest(), u.head.manifestLen, GATE_BOARD, imageSize))
    return u.refuse(400, "invalid");
  if (!gate::isNewerRelease(m.version, FIRMWARE_VERSION)) return u.refuse(409, "notNewer");
  // A server's manifest lists every board, so only the size tells that the
  // file behind it is another board's.
  if (!m.listed || (imageSize != m.size && m.forOtherBoard)) return u.refuse(400, "wrongBoard");
  if (imageSize != m.size) return u.refuse(400, "invalid");
  if (bufferedCount() > 0) return u.refuse(409, "waitingDetections");
  // The other slot is the one to go back to until this firmware proved itself.
  if (proving) return u.refuse(409, "busy");
  u.slot = esp_ota_get_next_update_partition(nullptr);
  if (!u.slot || m.size > u.slot->size) return u.refuse(507, "noSpace");
  Serial.printf("[update] receiving %s, %lu bytes\n", m.version, (unsigned long)m.size);
  u.writing = esp_ota_begin(u.slot, m.size, &u.handle) == ESP_OK;
  if (!u.writing) u.refuse(507, "noSpace");
}

void updateStart(bool unlocked, size_t bodySize) {
  silenceBuzzer();
  update.reset(new Update());
  update->bodySize = bodySize;
  update->offline = !uplinkConnected();
  if (!unlocked) update->refuse(403, "locked");
}

void updateWrite(const uint8_t *data, size_t len) {
  if (!update || update->error) return;
  Update &u = *update;
  if (!u.head.complete()) {
    size_t taken = u.head.feed(data, len);
    if (u.head.invalid) return u.refuse(400, "invalid");
    if (!u.head.complete()) return;
    data += taken;
    len -= taken;
    checkHead();
    if (u.error) return;
  }
  if (len == 0) return;
  u.received += len;
  u.hash.update(data, len);
  if (u.received > u.manifest.size || esp_ota_write(u.handle, data, len) != ESP_OK) u.refuse(400, "invalid");
}

void updateAbort() {
  Serial.println("[update] upload broke off, nothing changed");
  update.reset();
}

// For the new firmware, across the restart.
static bool rememberOffline(bool offline) {
  Preferences prefs;
  return prefs.begin("update") && prefs.putBool("offline", offline) == 1;
}

const char *updateFinish(int *status) {
  *status = 400;
  if (!update) return "invalid";  // a multipart body never comes through updateStart
  std::unique_ptr<Update> done = std::move(update);
  Update &u = *done;
  if (!u.error) {
    uint8_t digest[32];
    char hex[65];
    u.hash.finish(digest);
    gate::hexLower(digest, sizeof digest, hex);
    if (!u.writing || u.received != u.manifest.size || strcmp(hex, u.manifest.sha256) != 0) {
      u.refuse(400, "invalid");
    } else {
      u.writing = false;  // esp_ota_end frees the handle even when it fails
      if (esp_ota_end(u.handle) != ESP_OK) u.refuse(400, "invalid");
      else if (bufferedCount() > 0) u.refuse(409, "waitingDetections");
      else if (!rememberOffline(u.offline)) u.refuse(507, "noSpace");
      else if (esp_ota_set_boot_partition(u.slot) != ESP_OK) u.refuse(400, "invalid");
      else Serial.printf("[update] %s is in place, restarting\n", u.manifest.version);
    }
  }
  *status = u.status;
  return u.error;
}
