# Firmware

- `lib/irrigation_core/`: pure logic, no Arduino dependency, all tested on the host with `pio test -e native` (64 tests):
  - `pump_controller.*`: boot gate, hysteresis (only when `localAuto`), minimum on and rest times, maximum run, no-flow, empty tank, invalid sensor.
  - `pump_supervisor.*`: the server decides. Runs only a manual command still in force, stops on expiry, and cancels the command on any fault. Lost sensor while running stops the pump and latches `sensor-invalid`.
  - `command_codec.*`: command parsing (`on`, `off`, `clear-fault`), acknowledgements, pump events, and the sequencer that refuses stale or repeated command ids.
  - `moisture_tracker.h`: the trusted soil reading. An invalid sample cancels trust at once; only a valid sample arms the node.
  - `reading_payload.*`, `reading_ring.*`, `reading_journal.*`: reading JSON, the offline ring buffer, and the flash journal (CRC-protected records).
  - `ota_policy.*`: over-the-air update policy (signature, anti-rollback, product and channel, size and digest, probation and rollback). The signature check is injected; the device verifier is not yet chosen.
- `src/main.cpp`: ESP32-S3 entry point. Compiles with `pio run -e esp32s3`. **Not flashed or tested on a device.** Its orchestration is mirrored by `sim/`.
- `sim/node_sim.cpp`: host simulator of the node's control and messaging logic, driven by the backend end-to-end tests (see `docs/simulasi.md`). It uses the same library sources; it is not the device.
- `include/config.h`: pins and timings. Calibration values are examples (see `docs/keputusan.md`).
- `include/secrets.example.h`: copy to `secrets.h` (git-ignored) and fill in locally.

Known limits: publishing is QoS 0 (PubSubClient) until task 3.5b; the OTA verifier library and partition writing are not chosen or tested on hardware.
