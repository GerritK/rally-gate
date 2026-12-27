#pragma once

#include <Arduino.h>
#include <IPAddress.h>
#include <gate_core.h>

#ifndef FIRMWARE_VERSION
#define FIRMWARE_VERSION "unknown"
#endif

// GATE_BOARDS in packages/shared; the board, not the chip, picks the update file.
#if defined(ARDUINO_XIAO_ESP32S3)
#define GATE_BOARD "xiao-s3"
#elif defined(ARDUINO_XIAO_ESP32C5)
#define GATE_BOARD "xiao-c5"
#else
#error "No GATE_BOARD for this board"
#endif

const uint16_t MQTT_PORT = 57431;
const uint16_t NTP_PORT = 57432;
const uint16_t GATE_CONFIG_PORT = 57439;

struct Settings {
  String gateId;
  String wifiSsid;
  String wifiPass;
  String hotspotPass;
  String serverHost;  // default rally-server.local, mDNS like a Pi gate
  bool buzzerStatus = true;  // status sounds; power-on and the tap beep ignore it
};

struct RecentTap {
  char uid[21];
  int64_t wallUs;  // 0 until the clock is set
};

// main.cpp
extern Settings settings;
extern uint32_t bootId;
extern uint8_t gateKey[32];  // broker login, docs/auth.md "Gates"
extern IPAddress serverIp;
extern bool readerFound;
extern bool hotspotUp;
extern RecentTap recentTaps[5];
void saveSettings(const Settings &s);
void powerOff();
void silenceBuzzer();  // before blocking the loop: it would hold a status tone

// clock.cpp
void clockTick(IPAddress server);
bool clockSet();    // set from rally-server at least once since boot
bool clockFresh();  // and synced within the last few minutes
float clockOffsetMs();
int64_t wallUs();

// uplink.cpp
void uplinkBegin();
void uplinkTick(IPAddress server);
bool uplinkConnected();
bool bufferDetection(const gate::Detection &d);
int bufferedCount();
int clearBuffered();  // deletes every waiting detection, returns how many

// update.cpp
void updateBegin();
void updateTick();  // keeps a freshly updated firmware, or goes back
void updatePageOpened();
// One upload to /api/update: start, its bytes, then finish or abort.
void updateStart(bool unlocked, size_t bodySize);
void updateWrite(const uint8_t *data, size_t len);
void updateAbort();
// Null once the new firmware is selected and only the restart is missing,
// otherwise the refusal, with its HTTP status.
const char *updateFinish(int *status);

// web.cpp
void webBegin();
void webTick();
