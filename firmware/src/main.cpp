// Siramin firmware entry point. SKELETON: only the structure exists.
// Sampling, MQTT, LittleFS buffer and OTA are not implemented yet; see
// docs/implementasi.md. Not compiled for ESP32 in CI (see README, Status).
#include <Arduino.h>
#include "pump_controller.h"

static siramin::PumpController pump{siramin::PumpConfig{}};

void setup() {
  Serial.begin(115200);
}

void loop() {
  delay(1000);
}
