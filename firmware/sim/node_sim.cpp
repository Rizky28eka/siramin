// Host simulator of the sensor node's control and messaging logic.
//
// It links the SAME pure libraries the device uses (lib/irrigation_core) and mirrors the
// orchestration in src/main.cpp (command handling, control step, sampling, buffer drain). Only the
// hardware glue (Arduino, I2C, GPIO, Wi-Fi, PubSubClient, LittleFS) is replaced by the input
// protocol below. Run by backend/test/sim (see docs/simulation.md).
//
// Protocol, one JSON object per line on stdin, one JSON object per line on stdout:
//   in : {"t":<ms since boot>,"unix":<s or 0>,"reboot":<bool>,"link":<bool>,
//         "moisture":<number|null>,"flowPulses":<cumulative>,"tankEmpty":<bool>,"cmd":<string|null>}
//   out: {"pump":<bool>,"fault":"<name>","armed":<bool>,"ring":<n>,"lost":<n>,
//         "published":[{"topic":"reading|ack|event","payload":"<json>"}]}
#include <ArduinoJson.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <string>
#include <vector>
#include <iostream>

#include "command_codec.h"
#include "filters.h"
#include "moisture_tracker.h"
#include "pump_supervisor.h"
#include "reading_journal.h"
#include "reading_payload.h"
#include "reading_ring.h"

using namespace siramin;

// ---- constants mirrored from firmware/include/config.h (keep in sync) ----
static const uint32_t SAMPLE_INTERVAL_MS = 60000;
static const uint32_t CONTROL_INTERVAL_MS = 1000;
static const uint32_t PUMP_MAX_MANUAL_MS = 300000;
static const float FLOW_PULSES_PER_LITRE_SIM = 450.0f;
static const uint32_t MIN_VALID_UNIX_TS = 1700000000UL;
static const size_t BUFFER_CAPACITY = 1440;
static const int REPLAY_BATCH = 5;
static const uint32_t REPLAY_MIN_GAP_MS = 50;
static const float EMA_ALPHA = 0.3f;

// Flash stand-in: survives a simulated reboot because it lives outside the node state.
struct MemRecords : RecordStorage {
  std::vector<std::vector<uint8_t>> recs;
  size_t recordCount() override { return recs.size(); }
  bool readRecord(size_t i, uint8_t* out) override {
    if (i >= recs.size()) return false;
    memcpy(out, recs[i].data(), kRecordSize);
    return true;
  }
  bool appendRecord(const uint8_t* r) override {
    recs.emplace_back(r, r + kRecordSize);
    return true;
  }
  bool clear() override { recs.clear(); return true; }
};
static MemRecords flash;

// ---- node state (mirrors the globals of main.cpp) ----
struct Node {
  PumpSupervisor pump{PumpConfig{}, PUMP_MAX_MANUAL_MS};
  PumpFault lastFault = PumpFault::None;
  bool pumpWasRunning = false;
  CommandSequencer sequencer;
  uint32_t seq = 0;
  uint32_t lastSampleMs = 0, lastControlMs = 0;
  uint32_t pulses = 0, pulsesAtLastControl = 0, pulsesAtLastReading = 0;
  float controlFlowLpm = 0;
  MoistureTracker moistureTrust;
  Ema moistureEma{EMA_ALPHA};
  uint32_t lastReplayMs = 0;
  uint32_t lastFixMs = 0;
  uint32_t monoS = 0;   // uptime seconds, for buffered readings
  uint32_t nowMs = 0;
  uint32_t unix = 0;
  bool link = false;
  float moisture = NAN;
  bool tankEmpty = false;
  BufferedReading bufferStore[BUFFER_CAPACITY];
  ReadingRing ring{bufferStore, BUFFER_CAPACITY};
  ReadingJournal journal{flash, BUFFER_CAPACITY};
  std::vector<std::string> out;   // published messages for this step
  std::vector<std::string> outTopics;
};

static Node* N = nullptr;

// Returns false when the broker is unreachable: the message is lost, as on the device.
static bool publish(const char* topic, const std::string& payload) {
  if (!N->link) return false;
  N->outTopics.push_back(topic);
  N->out.push_back(payload);
  return true;
}

static void publishEvent(const char* kind, const char* reason) {
  char buf[128];
  uint32_t ts = N->unix >= MIN_VALID_UNIX_TS ? N->unix : 0;
  if (buildPumpEventJson(ts, kind, reason, buf, sizeof buf) > 0) publish("event", buf);
}

static void ack(uint32_t id, AckStatus st, const char* reason) {
  char buf[128];
  if (buildAckJson(id, st, reason, buf, sizeof buf) > 0) publish("ack", buf);
}

static SupervisorInput currentInput(uint32_t now) {
  return SupervisorInput{N->moistureTrust.value(), N->moistureTrust.fresh(now, 3 * SAMPLE_INTERVAL_MS), N->controlFlowLpm, N->tankEmpty};
}

static void controlStep(uint32_t now) {
  uint32_t p = N->pulses;
  uint32_t dt = now - N->lastControlMs;
  if (dt > 0) N->controlFlowLpm = flowLpm(p - N->pulsesAtLastControl, dt, FLOW_PULSES_PER_LITRE_SIM);
  N->pulsesAtLastControl = p;
  N->lastControlMs = now;

  bool on = N->pump.update(currentInput(now), now);
  if (on != N->pumpWasRunning) {
    publishEvent(on ? "start" : "stop",
                 on ? (N->pump.manualActive(now) ? "manual" : "rule")
                    : (N->pump.fault() != PumpFault::None ? faultName(N->pump.fault()) : "rule"));
    N->pumpWasRunning = on;
  }
  if (N->pump.fault() != N->lastFault) {
    N->lastFault = N->pump.fault();
    if (N->lastFault != PumpFault::None) publishEvent("fault", faultName(N->lastFault));
  }
}

static void onMessage(const std::string& json) {
  PumpCommand c{};
  if (parsePumpCommand(json.c_str(), json.size(), c) != ParseResult::Ok) return;  // no id to acknowledge
  uint32_t now = N->nowMs;
  CommandOrder order = N->sequencer.classify(c.id);
  if (order == CommandOrder::Duplicate) {
    ack(c.id, N->sequencer.lastStatus(), N->sequencer.lastReason());
    return;
  }
  if (order == CommandOrder::Stale) {
    ack(c.id, AckStatus::Rejected, "stale");
    return;
  }
  auto answer = [&](AckStatus st, const char* reason) {
    N->sequencer.remember(st, reason);
    ack(c.id, st, reason);
  };
  if (c.action == CommandAction::Off) {
    N->pump.manualStop();
    answer(AckStatus::Accepted, "");
    return;
  }
  if (c.action == CommandAction::ClearFault) {
    PumpFault before = N->pump.fault();
    switch (N->pump.clearFault(currentInput(now))) {
      case ClearResult::Cleared:
        answer(AckStatus::Accepted, "");
        publishEvent("manual", "fault-cleared");
        break;
      case ClearResult::NoFault:
        answer(AckStatus::Rejected, "no-fault");
        break;
      case ClearResult::CauseActive:
        answer(AckStatus::Rejected, faultName(before));
        break;
    }
    return;
  }
  if (N->pump.fault() != PumpFault::None) {
    answer(AckStatus::Rejected, faultName(N->pump.fault()));
  } else if (!N->moistureTrust.everSeen()) {
    answer(AckStatus::Rejected, "not-armed");
  } else if (N->pump.manualStart(c.durationS * 1000UL, now)) {
    answer(AckStatus::Accepted, "");
    publishEvent("manual", "command");
  } else {
    answer(AckStatus::Rejected, "invalid");
  }
}

static void drainBuffer(uint32_t now, bool force) {
  if (N->ring.empty()) return;
  if (N->unix >= MIN_VALID_UNIX_TS && (force || now - N->lastFixMs >= 1000)) {
    N->lastFixMs = now;
    N->ring.fixTimestamps(N->monoS, N->unix, MIN_VALID_UNIX_TS);
  }
  if (!N->link) return;
  if (!force && now - N->lastReplayMs < REPLAY_MIN_GAP_MS) return;
  N->lastReplayMs = now;
  char buf[192];
  for (int i = 0; i < REPLAY_BATCH && !N->ring.empty(); i++) {
    const BufferedReading* r = N->ring.oldest();
    if (buildReadingJson(r->sample, buf, sizeof buf) == 0) {
      if (r->sample.ts == 0) break;   // time still unknown: keep it, try again after the clock syncs
      N->ring.popOldest();            // cannot be sent as it is; do not block the ones behind it
      continue;
    }
    if (!publish("reading", buf)) break;
    N->ring.popOldest();
  }
  if (N->ring.empty()) N->journal.onDrained();
}

static void sampleAndPublish(uint32_t now) {
  float moisture = N->moisture;      // the simulator already produces the percentage
  bool valid = !isnan(moisture);
  if (valid) moisture = N->moistureEma.update(moisture);
  N->moistureTrust.sample(moisture, valid, now);
  uint32_t pulses = N->pulses - N->pulsesAtLastReading;
  N->pulsesAtLastReading = N->pulses;
  uint32_t elapsed = now - N->lastSampleMs;
  float flow = flowLpm(pulses, elapsed, FLOW_PULSES_PER_LITRE_SIM);

  ReadingSample s{N->seq, N->unix >= MIN_VALID_UNIX_TS ? N->unix : 0, moisture, 25.0f, 60.0f, flow, N->tankEmpty};
  if (!sampleValuesValid(s)) return;   // invalid sensor: nothing is stored or sent
  N->seq++;
  if (N->ring.push(s, N->monoS)) { /* oldest dropped; counted by the ring */ }
  drainBuffer(now, true);
  const BufferedReading* newest = N->ring.at(N->ring.size() - 1);
  if (newest && newest->sample.seq == s.seq && newest->sample.ts != 0) {
    N->journal.onUnsent(newest->sample, N->ring);
  }
}

// Power-up: fresh node state. Flash survives; the unsent readings are restored and the sequence
// continues after them. The pump is off until the supervisor has a valid reading.
static void boot() {
  Node* fresh = new Node();
  fresh->journal.load(fresh->ring);
  uint32_t next = 0;
  for (size_t i = 0; i < fresh->ring.size(); i++) {
    uint32_t q = fresh->ring.at(i)->sample.seq;
    if (q >= next) next = q + 1;
  }
  fresh->seq = next;
  delete N;
  N = fresh;
}

static const char* faultOf(PumpFault f) { return faultName(f); }

int main() {
  boot();
  std::string line;
  while (std::getline(std::cin, line)) {
    JsonDocument doc;
    if (deserializeJson(doc, line)) {
      printf("{\"error\":\"bad input\"}\n");
      fflush(stdout);
      continue;
    }
    if (doc["reboot"].as<bool>()) boot();
    N->nowMs = doc["t"].as<uint32_t>();
    N->unix = doc["unix"].as<uint32_t>();
    N->link = doc["link"].as<bool>();
    N->monoS = N->nowMs / 1000;
    N->moisture = doc["moisture"].isNull() ? NAN : doc["moisture"].as<float>();
    N->pulses = doc["flowPulses"].as<uint32_t>();
    N->tankEmpty = doc["tankEmpty"].as<bool>();
    N->out.clear();
    N->outTopics.clear();

    if (!doc["cmd"].isNull()) onMessage(doc["cmd"].as<std::string>());

    uint32_t now = N->nowMs;
    if (now - N->lastControlMs >= CONTROL_INTERVAL_MS) controlStep(now);
    drainBuffer(now, false);
    if (now - N->lastSampleMs >= SAMPLE_INTERVAL_MS) {
      sampleAndPublish(now);
      N->lastSampleMs = now;
    }

    // one answer line
    JsonDocument res;
    res["pump"] = N->pump.running();
    res["fault"] = faultOf(N->pump.fault());
    res["armed"] = N->moistureTrust.everSeen();
    res["ring"] = (uint32_t)N->ring.size();
    res["lost"] = N->ring.lost();
    JsonArray pub = res["published"].to<JsonArray>();
    for (size_t i = 0; i < N->out.size(); i++) {
      JsonObject o = pub.add<JsonObject>();
      o["topic"] = N->outTopics[i];
      o["payload"] = N->out[i];
    }
    serializeJson(res, std::cout);
    std::cout << "\n";
    std::cout.flush();
  }
  return 0;
}
