#pragma once
#include <stddef.h>
#include <stdint.h>
#include "pump_controller.h"

namespace siramin {

// Command published by the backend to siramin/<deviceId>/cmd/zone/<zone>/pump:
//   {"id":12,"action":"on","durationS":120}   or   {"id":13,"action":"off"}
// "on" always carries a duration; the node still caps it (see PumpSupervisor).
enum class CommandAction : uint8_t { On, Off };
constexpr uint32_t kMaxCommandDurationS = 86400;  // sanity ceiling for parsing only

struct PumpCommand {
  uint32_t id;
  CommandAction action;
  uint32_t durationS;  // 0 for "off"
};

enum class ParseResult : uint8_t { Ok, BadJson, Invalid };
ParseResult parsePumpCommand(const char* json, size_t len, PumpCommand& out);

// Node -> server on siramin/<deviceId>/zone/<zone>/ack
enum class AckStatus : uint8_t { Accepted, Rejected };
// reason may be "" (omitted). Returns 0 on unsafe text or a buffer that is too small.
size_t buildAckJson(uint32_t id, AckStatus st, const char* reason, char* out, size_t cap);

// Node -> server on siramin/<deviceId>/zone/<zone>/event. kind: start|stop|fault|manual.
// ts 0 is omitted (clock not synchronised).
size_t buildPumpEventJson(uint32_t ts, const char* kind, const char* reason, char* out, size_t cap);

const char* faultName(PumpFault f);

}  // namespace siramin
