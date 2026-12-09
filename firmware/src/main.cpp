// Siramin sensor node, phase 1: sample soil moisture, air temperature/humidity and
// water flow, filter (median + EMA) and publish JSON over MQTT. The pump relay is
// held OFF; pump control and its safety limits arrive in phase 2.
// Not yet flashed to a real board; see README, Status.
#include <Arduino.h>
#include <Adafruit_SHT31.h>
#include <PubSubClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <Wire.h>
#include <time.h>

#include "config.h"
#include "filters.h"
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
static volatile uint32_t flowPulses = 0;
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
  mqtt.connect(DEVICE_ID, MQTT_USER, MQTT_PASS);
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
  if (!isnan(moisture)) moisture = moistureEma.update(moisture);
  if (!isnan(t)) t = tempEma.update(t);
  if (!isnan(h)) h = humidityEma.update(h);

  noInterrupts();
  uint32_t pulses = flowPulses;
  flowPulses = 0;
  interrupts();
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
  pumpOff();  // first thing: the pump is off until phase 2 logic says otherwise
  Serial.begin(115200);
  pinMode(PIN_TANK_EMPTY, INPUT_PULLUP);
  pinMode(PIN_FLOW_PULSE, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(PIN_FLOW_PULSE), onFlowPulse, FALLING);
  analogReadResolution(12);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  shtOk = sht31.begin(0x44);
  if (!shtOk) Serial.println("SHT31 not found: temperature/humidity readings will be skipped");

  topic = String("siramin/") + DEVICE_ID + "/zone/" + String(ZONE_ID) + "/reading";
#if MQTT_USE_TLS
  tlsClient.setCACert(MQTT_CA_PEM);
  mqtt.setClient(tlsClient);
#else
  mqtt.setClient(plainClient);
#endif
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  WiFi.mode(WIFI_STA);
  lastSampleMs = millis();
}

void loop() {
  uint32_t now = millis();
  pumpOff();  // phase 1 never switches the pump
  ensureWifi(now);
  ensureMqtt(now);
  mqtt.loop();
  if (now - lastSampleMs >= SAMPLE_INTERVAL_MS) {
    sampleAndPublish(now);
    lastSampleMs = now;
  }
}
