#include "command_codec.h"
#include <ArduinoJson.h>
#include <stdio.h>
#include <string.h>

namespace siramin {

ParseResult parsePumpCommand(const char* json, size_t len, PumpCommand& out) {
  JsonDocument doc;
  if (deserializeJson(doc, json, len)) return ParseResult::BadJson;
  if (!doc.is<JsonObject>()) return ParseResult::Invalid;
  if (!doc["id"].is<uint32_t>() || !doc["action"].is<const char*>()) return ParseResult::Invalid;
  PumpCommand c{doc["id"].as<uint32_t>(), CommandAction::Off, 0};
  const char* action = doc["action"].as<const char*>();
  if (strcmp(action, "on") == 0) {
    if (!doc["durationS"].is<uint32_t>()) return ParseResult::Invalid;
    uint32_t d = doc["durationS"].as<uint32_t>();
    if (d == 0 || d > kMaxCommandDurationS) return ParseResult::Invalid;
    c.action = CommandAction::On;
    c.durationS = d;
  } else if (strcmp(action, "clear-fault") == 0) {
    c.action = CommandAction::ClearFault;
  } else if (strcmp(action, "off") != 0) {
    return ParseResult::Invalid;
  }
  out = c;
  return ParseResult::Ok;
}

// Only short, fixed words go into payloads: refuse anything that could break the JSON.
static bool safeText(const char* s) {
  if (!s) return false;
  for (; *s; ++s) {
    if (*s == '"' || *s == '\\' || (unsigned char)*s < 0x20) return false;
  }
  return true;
}

static size_t finish(int n, char* out, size_t cap) {
  if (n < 0 || (size_t)n >= cap) {
    if (cap) out[0] = '\0';
    return 0;
  }
  return (size_t)n;
}

size_t buildAckJson(uint32_t id, AckStatus st, const char* reason, char* out, size_t cap) {
  if (cap == 0) return 0;
  out[0] = '\0';
  if (!safeText(reason)) return 0;
  const char* status = st == AckStatus::Accepted ? "accepted" : "rejected";
  int n = reason[0] ? snprintf(out, cap, "{\"id\":%lu,\"status\":\"%s\",\"reason\":\"%s\"}",
                               (unsigned long)id, status, reason)
                    : snprintf(out, cap, "{\"id\":%lu,\"status\":\"%s\"}", (unsigned long)id, status);
  return finish(n, out, cap);
}

size_t buildPumpEventJson(uint32_t ts, const char* kind, const char* reason, char* out, size_t cap) {
  if (cap == 0) return 0;
  out[0] = '\0';
  if (!safeText(kind) || !safeText(reason)) return 0;
  int n;
  if (ts != 0) {
    n = snprintf(out, cap, "{\"ts\":%lu,\"kind\":\"%s\",\"reason\":\"%s\"}", (unsigned long)ts, kind, reason);
  } else {
    n = snprintf(out, cap, "{\"kind\":\"%s\",\"reason\":\"%s\"}", kind, reason);
  }
  return finish(n, out, cap);
}

CommandOrder CommandSequencer::classify(uint32_t id) {
  if (!have_ || id > last_) {
    have_ = true;
    last_ = id;
    status_ = AckStatus::Accepted;
    reason_[0] = '\0';
    return CommandOrder::New;
  }
  return id == last_ ? CommandOrder::Duplicate : CommandOrder::Stale;
}

void CommandSequencer::remember(AckStatus st, const char* reason) {
  status_ = st;
  strncpy(reason_, reason ? reason : "", sizeof reason_ - 1);
  reason_[sizeof reason_ - 1] = '\0';
}

const char* faultName(PumpFault f) {
  switch (f) {
    case PumpFault::MaxRun: return "max-run";
    case PumpFault::NoFlow: return "no-flow";
    case PumpFault::EmptyTank: return "tank-empty";
    case PumpFault::SensorInvalid: return "sensor-invalid";
    default: return "none";
  }
}

}  // namespace siramin
