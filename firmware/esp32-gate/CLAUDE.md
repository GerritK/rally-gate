# firmware/esp32-gate

ESP32 + PN532 NFC check-in gate, PlatformIO, outside the npm workspaces (CI job `firmware`). Design, the mapping of the Pi gate stack, time without an RTC and the flash budget: `docs/esp32-gate.md`.

```bash
pio test -e native        # core tests on the host (lib/gate_core)
pio run -e xiao_esp32s3   # firmware build
pio run -e xiao_esp32c5   # the other board
```

The S3 builds on Arduino core 2.x (ESP-IDF 4.4), the C5 on 3.x (5.5), which is all the official platform and pioarduino offer: a change to `src/` has to build for both. Switching between them locally reinstalls the core. On Windows run `pio` from PowerShell, Git Bash fails the C5's toolchain install.

It speaks the same MQTT topics and `DetectionEvent`/heartbeat payloads as gate-agent in `apps/gate` (`packages/shared`), so a change to those shapes has to land here too — nothing type-checks across the boundary. `test/mqtt-messages.txt` is what holds the two together: the native tests must produce its lines, `rally-server`'s tests must understand them (`esp32Messages`). A changed payload changes that file.

`lib/gate_core/update_core.h` is the other half of `packages/shared/src/release.ts`, whose version cases its tests repeat. The body and answers of `POST /api/update` and the NVS record `update`/`offline`, which the next firmware reads, are fixed (`docs/updates.md`). The release keys are taken from `packages/shared` at build time, never copied here.
