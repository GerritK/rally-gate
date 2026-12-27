// Status page on 57439, where the dashboard's gate link points (gateConfigUrl),
// plus the captive portal on 80 while the hotspot is up, as on a Pi gate.
#include <DNSServer.h>
#include <WebServer.h>
#include <WiFi.h>
#include <lwip/sockets.h>

#include "gate.h"
#include "page.h"

static const uint32_t UPLOAD_STALL_MS = 10000;

// WebServer parses no query (?t=) for a raw body: arg() would still answer
// with the previous request's. So the request line is peeked at before
// WebServer consumes it. Accepting here as well leaves no gap in which a
// request could get past that.
class GateServer : public WebServer {
 public:
  using WebServer::WebServer;

  void handleClient() override {
    if (_currentStatus == HC_NONE) {
      _currentClient = _server.accept();
      if (!_currentClient) {
        delay(1);
        return;
      }
      _currentStatus = HC_WAIT_READ;
      _statusChange = millis();
    }
    if (!_currentClient.available() && _currentClient.connected() && millis() - _statusChange <= HTTP_MAX_DATA_WAIT) {
      delay(1);
      return;
    }
    parseQuery();
    WebServer::handleClient();
  }

  bool isRaw() const { return (bool)_currentRaw; }

  // Core 2.x waits for a full buffer even when less than that is left of the
  // body, so there the end of every upload costs one timeout: keep it short.
  void setBodyTimeout() {
    uint32_t left = clientContentLength() - raw().totalSize;
    uint32_t ms = left < sizeof raw().buf ? 2000 : UPLOAD_STALL_MS;
#if ESP_ARDUINO_VERSION_MAJOR >= 3
    _currentClient.setTimeout(ms);
#else
    _currentClient.setTimeout(ms / 1000);
#endif
  }

 private:
  void parseQuery() {
    char line[256];
    int n = recv(_currentClient.fd(), line, sizeof line - 1, MSG_PEEK | MSG_DONTWAIT);
    line[n > 0 ? n : 0] = '\0';
    line[strcspn(line, "\r\n")] = '\0';
    char *query = strchr(line, '?');
    if (query) query[strcspn(query, " ")] = '\0';
    _parseArguments(query ? query + 1 : "");
  }
};

static GateServer server(GATE_CONFIG_PORT);
static WebServer portal(80);
static DNSServer dns;
static bool dnsUp = false;

static const int64_t PASS_LIFETIME_MS = 60000;
static const int64_t SESSION_LIFETIME_MS = 3600000;
static const uint32_t POWER_ON_WINDOW_MS = 180000;

// Latched: a later disconnect must not reopen it.
static bool powerOnWindowOpen() {
  static bool closed = false;
  closed = closed || uplinkConnected() || millis() > POWER_ON_WINDOW_MS;
  return !closed;
}

static String sessionCookie() {
  String cookies = "; " + server.header("Cookie");
  int i = cookies.indexOf("; rally_gate_session=");
  if (i < 0) return "";
  i += 21;
  int end = cookies.indexOf(';', i);
  return cookies.substring(i, end < 0 ? cookies.length() : end);
}

// docs/auth.md "gate-config", as gate-config's middleware on a Pi: open on the
// emergency Wi-Fi and in the power-on window, on the rally Wi-Fi only with a
// session opened by the server's pass (?t=).
static bool hasSession() {
  return gate::validSigned(gateKey, "session.", sessionCookie().c_str(), SESSION_LIFETIME_MS, wallUs() / 1000);
}

static bool mayOpenSession() {
  String passPrefix = "config." + settings.gateId + ".";
  return (hotspotUp && server.client().localIP() == WiFi.softAPIP()) || powerOnWindowOpen() ||
         gate::validSigned(gateKey, passPrefix.c_str(), server.arg("t").c_str(), PASS_LIFETIME_MS, wallUs() / 1000);
}

// Sets the session cookie.
static bool unlocked() {
  int64_t now = wallUs() / 1000;
  bool session = hasSession();
  bool open = session || mayOpenSession();
  if (open && !session) {
    char value[86];
    gate::signExpiry(gateKey, "session.", now + SESSION_LIFETIME_MS, value);
    server.sendHeader("Set-Cookie",
                      String("rally_gate_session=") + value + "; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict");
  }
  return open;
}

// Every change goes through here; reading the status needs nothing.
static void onChange(const char *uri, void (*handler)()) {
  server.on(uri, HTTP_POST, [handler] {
    if (unlocked()) return handler();
    server.send(403, "application/json", "{\"error\":\"locked\"}");
  });
}

static void restartSoon() {
  delay(300);  // let the response leave first
  ESP.restart();
}

static void appendString(String &json, const char *key, const String &value) {
  char escaped[160];
  gate::jsonEscape(value.c_str(), escaped, sizeof escaped);
  json += "\"";
  json += key;
  json += "\":\"";
  json += escaped;
  json += "\",";
}

static void handleStatus() {
  String json = "{";
  appendString(json, "gateId", settings.gateId);
  appendString(json, "version", FIRMWARE_VERSION);
  appendString(json, "wifiSsid", settings.wifiSsid);
  appendString(json, "wifiIp", WiFi.status() == WL_CONNECTED ? WiFi.localIP().toString() : "");
  appendString(json, "serverHost", settings.serverHost);
  appendString(json, "serverIp", serverIp == IPAddress() ? "" : serverIp.toString());
  json += "\"wifiConnected\":" + String(WiFi.status() == WL_CONNECTED ? "true" : "false");
  json += ",\"wifiRssi\":" + String(WiFi.RSSI());
  json += ",\"hotspot\":" + String(hotspotUp ? "true" : "false");
  json += ",\"serverConnected\":" + String(uplinkConnected() ? "true" : "false");
  json += ",\"clockSynced\":" + String(clockFresh() ? "true" : "false");
  json += ",\"clockOffsetMs\":" + String(clockOffsetMs(), 3);
  json += ",\"buzzerStatus\":" + String(settings.buzzerStatus ? "true" : "false");
  json += ",\"readerFound\":" + String(readerFound ? "true" : "false");
  json += ",\"buffered\":" + String(bufferedCount());
  json += ",\"unlocked\":" + String(unlocked() ? "true" : "false");
  json += ",\"recent\":[";
  bool first = true;
  for (auto &t : recentTaps) {
    if (!t.uid[0]) continue;
    char iso[25] = "";
    if (t.wallUs) gate::isoTime(t.wallUs, iso);
    json += String(first ? "" : ",") + "{\"uid\":\"" + t.uid + "\",\"time\":\"" + iso + "\"}";
    first = false;
  }
  json += "]}";
  server.send(200, "application/json", json);
}

// The page shows the message under the field with this name. Both are
// literals here, so nothing needs escaping.
static void rejectField(const char *field, const char *message) {
  server.send(400, "application/json", String("{\"field\":\"") + field + "\",\"message\":\"" + message + "\"}");
}

static void handleSettings() {
  Settings s = settings;
  if (server.hasArg("gateId")) s.gateId = server.arg("gateId");
  if (server.hasArg("serverHost")) s.serverHost = server.arg("serverHost");
  if (server.hasArg("hotspotPass")) s.hotspotPass = server.arg("hotspotPass");
  s.buzzerStatus = server.hasArg("buzzerStatus");  // an unchecked box is not sent
  s.gateId.trim();
  s.serverHost.trim();

  if (!gate::validGateId(s.gateId.c_str()))
    return rejectField("gateId", "A-Z, 0-9 and _ only, at most 32 characters.");
  if (s.serverHost.isEmpty() || s.serverHost.length() > 63 || s.serverHost.indexOf(' ') >= 0)
    return rejectField("serverHost", "A host name or IP address.");
  if (s.hotspotPass.length() < 8 || s.hotspotPass.length() > 63)
    return rejectField("hotspotPass", "8 to 63 characters.");

  // The page asked first: under the new ID they could never be sent.
  if (s.gateId != settings.gateId) clearBuffered();
  saveSettings(s);
  server.send(200, "text/plain", "Saved, restarting");
  restartSoon();
}

static void handleWifi() {
  Settings s = settings;
  s.wifiSsid = server.arg("ssid");
  s.wifiPass = server.arg("pass");
  if (s.wifiSsid.isEmpty() || s.wifiSsid.length() > 32)
    return rejectField("ssid", "1 to 32 characters.");
  if (!s.wifiPass.isEmpty() && (s.wifiPass.length() < 8 || s.wifiPass.length() > 63))
    return rejectField("pass", "Empty, or 8 to 63 characters.");
  saveSettings(s);
  server.send(200, "text/plain", "Saved, restarting to join");
  restartSoon();
}

// With no network saved, the gate raises its emergency Wi-Fi straight at boot.
static void handleWifiReset() {
  Settings s = settings;
  s.wifiSsid = "";
  s.wifiPass = "";
  saveSettings(s);
  server.send(200, "text/plain", "Network forgotten, restarting with emergency Wi-Fi");
  restartSoon();
}

// Async, so the loop keeps reading tags during the seconds a scan takes: the
// page asks with ?start=1, then polls while it gets 202.
static void handleScan() {
  int n = WiFi.scanComplete();
  if (server.hasArg("start") && n != WIFI_SCAN_RUNNING) n = WiFi.scanNetworks(true);
  if (n == WIFI_SCAN_RUNNING) return server.send(202, "text/plain", "Scanning");
  if (n < 0) return server.send(500, "text/plain", "Scan failed");
  String json = "[";
  for (int i = 0; i < n; i++) {
    char escaped[80];
    gate::jsonEscape(WiFi.SSID(i).c_str(), escaped, sizeof escaped);
    json += String(i ? "," : "") + "{\"ssid\":\"" + escaped + "\",\"rssi\":" + WiFi.RSSI(i) +
            ",\"open\":" + (WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? "true" : "false") + "}";
  }
  json += "]";
  server.send(200, "application/json", json);
}

static void handleClearBuffered() {
  int n = clearBuffered();
  server.send(200, "text/plain", String("Cleared ") + n + (n == 1 ? " detection" : " detections"));
}

// "Shut down all gates" on the Hardware page. There is no SD card to protect,
// so this only saves the battery.
static void handlePowerOff() {
  server.send(200, "application/json", "{\"started\":true}");
  delay(300);
  powerOff();
}

// Called for each piece of the body, handleUpdated after the last one. No
// session cookie here: after a broken upload it would go out with the next
// response, to whoever that is.
static void receiveUpdate() {
  if (!server.isRaw()) return;  // multipart: not our body, and raw() is null on core 2.x
  HTTPRaw &raw = server.raw();
  if (raw.status == RAW_START) updateStart(hasSession() || mayOpenSession(), server.clientContentLength());
  if (raw.status == RAW_WRITE) updateWrite(raw.buf, raw.currentSize);
  if (raw.status == RAW_ABORTED) return updateAbort();
  server.setBodyTimeout();
}

static void handleUpdated() {
  int status;
  const char *error = updateFinish(&status);
  if (error) return server.send(status, "application/json", String("{\"error\":\"") + error + "\"}");
  server.send(200, "application/json", "{\"started\":true}");
  restartSoon();
}

void webBegin() {
  server.on("/", HTTP_GET, [] {
    // The pass sits in the address bar otherwise.
    if (server.hasArg("t")) {
      unlocked();
      server.sendHeader("Location", "/");
      return server.send(302, "text/plain", "");
    }
    server.sendHeader("Content-Encoding", "gzip");
    server.send_P(200, "text/html", (const char *)PAGE_GZ, sizeof PAGE_GZ);
    updatePageOpened();
  });
  server.on("/api/status", HTTP_GET, handleStatus);
  onChange("/api/settings", handleSettings);
  onChange("/api/wifi", handleWifi);
  server.on("/api/wifi/scan", HTTP_GET, handleScan);
  onChange("/api/wifi/reset", handleWifiReset);
  onChange("/api/power-off", handlePowerOff);
  onChange("/api/buffered/clear", handleClearBuffered);
  server.on("/api/update", HTTP_POST, handleUpdated, receiveUpdate);
  server.onNotFound([] { server.send(404, "text/plain", "Not found"); });
  const char *headers[] = {"Cookie"};
  server.collectHeaders(headers, 1);
  server.begin();

  portal.onNotFound([] {
    portal.sendHeader("Location", "http://" + WiFi.softAPIP().toString() + ":" + GATE_CONFIG_PORT + "/");
    portal.send(302, "text/plain", "");
  });
  portal.begin();
}

void webTick() {
  if (hotspotUp && !dnsUp) dnsUp = dns.start(53, "*", WiFi.softAPIP());
  if (!hotspotUp && dnsUp) {
    dns.stop();
    dnsUp = false;
  }
  if (dnsUp) dns.processNextRequest();
  server.handleClient();
  portal.handleClient();
}
