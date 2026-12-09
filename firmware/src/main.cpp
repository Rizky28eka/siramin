// Siramin sensor node. Phase 1: sample soil moisture, air temperature/humidity and
// water flow, filter (median + EMA) and publish JSON over MQTT. Phase 2: drive the
// pump through PumpSupervisor, which enforces the safety limits on the node itself
// (boot gate, maximum run, empty tank, no flow, expiring manual commands).
// Compiles for ESP32-S3 but has not been flashed or bench-tested; see README, Status.
#include <Arduino.h>
#include <Adafruit_SHT31.h>
#include <PubSubClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <Wire.h>
#include <time.h>

#include "config.h"
#include "command_codec.h"
#include "filters.h"
#include "pump_supervisor.h"
#include "reading_payload.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Copy include/secrets.example.h to include/secrets.h and fill it in."
#endif

using namespace siramin;

static Adafruit_SHT31 sht31;
static WiFiClient plainClient;
static WiFiClientSecure tlsClient;
static PubSubClient mqtt;

static Ema moistureEma(EMA_ALPHA), tempEma(EMA_ALPHA), humidityEma(EMA_ALPHA);
static volatile uint32_t flowPulses = 0;  // monotonic; readers take differences
static uint32_t pulsesAtLastReading = 0;
static uint32_t pulsesAtLastControl = 0;
static uint32_t lastControlMs = 0;
static float controlFlowLpm = 0;
static float lastMoisture = NAN;
static uint32_t lastMoistureMs = 0;
static bool moistureEverSeen = false;
static PumpSupervisor pump(PumpConfig{}, PUMP_MAX_MANUAL_MS);
static bool pumpWasRunning = false;
static PumpFault lastFault = PumpFault::None;
static CommandSequencer sequencer;
static uint32_t seq = 0;
static uint32_t lastSampleMs = 0;
static uint32_t lastWifiTryMs = 0;
static uint32_t lastMqttTryMs = 0;
static bool shtOk = false;

static String topic;

void IRAM_ATTR onFlowPulse() { flowPulses = flowPulses + 1; }

static void pumpOff() {
  pinMode(PIN_PUMP_RELAY, OUTPUT);
  digitalWrite(PIN_PUMP_RELAY, PUMP_RELAY_OFF_LEVEL);
}

static void driveRelay(bool on) {
  digitalWrite(PIN_PUMP_RELAY, on ? !PUMP_RELAY_OFF_LEVEL : PUMP_RELAY_OFF_LEVEL);
}

static String zoneTopic(const char* leaf) {
  return String("siramin/") + DEVICE_ID + "/zone/" + String(ZONE_ID) + "/" + leaf;
}

static void publishJson(const String& t, const char* json) {
  if (mqtt.connected()) mqtt.publish(t.c_str(), json);
}

static void publishEvent(const char* kind, const char* reason) {
  char buf[128];
  uint32_t ts = (uint32_t)time(nullptr);
  if (ts < MIN_VALID_UNIX_TS) ts = 0;
  if (buildPumpEventJson(ts, kind, reason, buf, sizeof buf) > 0) publishJson(zoneTopic("event"), buf);
}

static void ack(uint32_t id, AckStatus st, const char* reason) {
  char buf[128];
  if (buildAckJson(id, st, reason, buf, sizeof buf) > 0) publishJson(zoneTopic("ack"), buf);
}

static SupervisorInput currentInput(uint32_t now);

// Commands arrive on siramin/<id>/cmd/zone/<zone>/pump. The node decides what it accepts.
static void onMessage(char* t, uint8_t* payload, unsigned int len) {
  (void)t;
  PumpCommand c{};
  if (parsePumpCommand((const char*)payload, len, c) != ParseResult::Ok) {
    Serial.println("command rejected: malformed");
    return;  // no id to acknowledge
  }
  uint32_t now = millis();
  CommandOrder order = sequencer.classify(c.id);
  if (order == CommandOrder::Duplicate) {  // QoS 1 redelivery: repeat the original answer, do not act twice
    ack(c.id, sequencer.lastStatus(), sequencer.lastReason());
    return;
  }
  if (order == CommandOrder::Stale) {  // older than a command already seen
    ack(c.id, AckStatus::Rejected, "stale");
    return;
  }
  auto answer = [&](AckStatus st, const char* reason) {
    sequencer.remember(st, reason);
    ack(c.id, st, reason);
  };
  if (c.action == CommandAction::Off) {
    pump.manualStop();
    answer(AckStatus::Accepted, "");
    return;
  }
  if (c.action == CommandAction::ClearFault) {
    PumpFault before = pump.fault();
    switch (pump.clearFault(currentInput(now))) {
      case ClearResult::Cleared:
        answer(AckStatus::Accepted, "");
        publishEvent("manual", "fault-cleared");  // the server closes the fault alerts on this
        break;
      case ClearResult::NoFault:
        answer(AckStatus::Rejected, "no-fault");
        break;
      case ClearResult::CauseActive:
        answer(AckStatus::Rejected, faultName(before));  // the cause is still there
        break;
    }
    return;
  }
  if (pump.fault() != PumpFault::None) {
    answer(AckStatus::Rejected, faultName(pump.fault()));
  } else if (!moistureEverSeen) {
    answer(AckStatus::Rejected, "not-armed");
  } else if (pump.manualStart(c.durationS * 1000UL, now)) {
    answer(AckStatus::Accepted, "");
    publishEvent("manual", "command");
  } else {
    answer(AckStatus::Rejected, "invalid");
  }
}

// Fresh enough to trust: three sampling intervals.
static bool moistureFresh(uint32_t now) {
  return moistureEverSeen && !isnan(lastMoisture) && (now - lastMoistureMs) < 3 * SAMPLE_INTERVAL_MS;
}

static SupervisorInput currentInput(uint32_t now) {
  return SupervisorInput{isnan(lastMoisture) ? 0.0f : lastMoisture, moistureFresh(now), controlFlowLpm,
                         digitalRead(PIN_TANK_EMPTY) == LOW};
}

// Runs every CONTROL_INTERVAL_MS: the safety limits live here, not on the server.
static void controlStep(uint32_t now) {
  uint32_t pulses = flowPulses;
  uint32_t dt = now - lastControlMs;
  if (dt > 0) controlFlowLpm = flowLpm(pulses - pulsesAtLastControl, dt, FLOW_PULSES_PER_LITRE);
  pulsesAtLastControl = pulses;
  lastControlMs = now;

  bool on = pump.update(currentInput(now), now);
  driveRelay(on);

  if (on != pumpWasRunning) {
    publishEvent(on ? "start" : "stop", on ? (pump.manualActive(now) ? "manual" : "rule")
                                           : (pump.fault() != PumpFault::None ? faultName(pump.fault()) : "rule"));
    pumpWasRunning = on;
  }
  if (pump.fault() != lastFault) {
    lastFault = pump.fault();
    if (lastFault != PumpFault::None) publishEvent("fault", faultName(lastFault));
  }
}

static void ensureWifi(uint32_t now) {
  if (WiFi.status() == WL_CONNECTED) return;
  if (lastWifiTryMs != 0 && now - lastWifiTryMs < 10000) return;
  lastWifiTryMs = now ? now : 1;
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

static void ensureMqtt(uint32_t now) {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  if (lastMqttTryMs != 0 && now - lastMqttTryMs < 5000) return;
  lastMqttTryMs = now ? now : 1;
  if (mqtt.connect(DEVICE_ID, MQTT_USER, MQTT_PASS)) {
    String cmd = String("siramin/") + DEVICE_ID + "/cmd/zone/" + String(ZONE_ID) + "/pump";
    mqtt.subscribe(cmd.c_str());
  }
}

// Median of several spaced raw samples for one channel.
template <typename Fn>
static float sampleMedian(Fn read) {
  float v[SAMPLES_PER_READING];
  size_t n = 0;
  for (int i = 0; i < SAMPLES_PER_READING; i++) {
    float x = read();
    if (!isnan(x)) v[n++] = x;
    delay(SAMPLE_SPACING_MS);
  }
  return n == 0 ? NAN : medianOf(v, n);
}

static void sampleAndPublish(uint32_t now) {
  float t = shtOk ? sampleMedian([] { return sht31.readTemperature(); }) : NAN;
  float h = shtOk ? sampleMedian([] { return sht31.readHumidity(); }) : NAN;
  float raw = sampleMedian([] { return (float)analogRead(PIN_SOIL_ADC); });

  float moisture = isnan(raw) ? NAN : moisturePercent(raw, SOIL_RAW_DRY, SOIL_RAW_WET);
  // Only valid values enter the filters; an invalid channel blocks the publish.
  if (!isnan(moisture)) {
    moisture = moistureEma.update(moisture);
    lastMoisture = moisture;
    lastMoistureMs = now;
    moistureEverSeen = true;
  }
  if (!isnan(t)) t = tempEma.update(t);
  if (!isnan(h)) h = humidityEma.update(h);

  uint32_t pulses = flowPulses - pulsesAtLastReading;
  pulsesAtLastReading = flowPulses;
  uint32_t elapsed = now - lastSampleMs;
  float flow = flowLpm(pulses, elapsed, FLOW_PULSES_PER_LITRE);

  ReadingSample s{seq, (uint32_t)time(nullptr), moisture, t, h, flow,
                  digitalRead(PIN_TANK_EMPTY) == LOW};
  char buf[192];
  if (buildReadingJson(s, buf, sizeof buf) == 0) {
    Serial.println("reading skipped: invalid value or clock not synchronised");
    return;
  }
  seq++;  // only advance on a reading that exists
  if (mqtt.connected() && mqtt.publish(topic.c_str(), buf)) {
    Serial.println(buf);
  } else {
    // Offline buffering (LittleFS) is phase 3; for now the reading is dropped.
    Serial.println("not published: broker unreachable");
  }
}

void setup() {
  pumpOff();  // first thing: the pump is off until the supervisor has a valid reading
  Serial.begin(115200);
  pinMode(PIN_TANK_EMPTY, INPUT_PULLUP);
  pinMode(PIN_FLOW_PULSE, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(PIN_FLOW_PULSE), onFlowPulse, FALLING);
  analogReadResolution(12);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  shtOk = sht31.begin(0x44);
  if (!shtOk) Serial.println("SHT31 not found: temperature/humidity readings will be skipped");

  topic = zoneTopic("reading");
#if MQTT_USE_TLS
  tlsClient.setCACert(MQTT_CA_PEM);
  mqtt.setClient(tlsClient);
#else
  mqtt.setClient(plainClient);
#endif
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMessage);
  mqtt.setBufferSize(512);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  WiFi.mode(WIFI_STA);
  lastSampleMs = millis();
  lastControlMs = lastSampleMs;
}

void loop() {
  uint32_t now = millis();
  ensureWifi(now);
  ensureMqtt(now);
  mqtt.loop();
  if (now - lastControlMs >= CONTROL_INTERVAL_MS) controlStep(now);
  if (now - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    sampleAndPublish(now);
    lastSampleMs = now;
  }
}
