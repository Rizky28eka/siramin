# Firmware

- `lib/irrigation_core/`: pure logic (filters, calibration, pump controller), no Arduino dependency.
- `src/main.cpp`: ESP32-S3 entry point, skeleton only.
- `test/test_native/`: host tests, run with `pio test -e native`.
