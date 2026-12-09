#pragma once
#include <stddef.h>
#include <stdint.h>
#include "pump_controller.h"

namespace siramin {

// Command published by the backend to siramin/<deviceId>/cmd/zone/<zone>/pump:
//   {"id":12,"action":"on","durationS":120}   or   {"id":13,"action":"off"}
//   or   {"id":14,"action":"clear-fault"}  (an operator clears a latched fault)
// "on" always carries a duration; the node still caps it (see PumpSupervisor).
enum class CommandAction : uint8_t { On, Off, ClearFault };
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

// Command ids from the server only increase. A repeat of the last id is a redelivery
// (answer again with the same verdict, do not act twice); a lower id is stale (for example
// an "on" held by the broker that arrives after a newer "off") and must not be acted on.
enum class CommandOrder : uint8_t { New, Duplicate, Stale };

class CommandSequencer {
 public:
  CommandOrder classify(uint32_t id);
  void remember(AckStatus st, const char* reason);
  AckStatus lastStatus() const { return status_; }
  const char* lastReason() const { return reason_; }

 private:
  bool have_ = false;
  uint32_t last_ = 0;
  AckStatus status_ = AckStatus::Accepted;
  char reason_[16] = "";
};

}  // namespace siramin
