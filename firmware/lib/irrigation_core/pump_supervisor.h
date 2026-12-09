#pragma once
#include <stdint.h>
#include "pump_controller.h"

namespace siramin {

// A manual run request. It always has a duration, is capped, and expires on the node
// itself (wrap-safe against millis() overflow), so losing contact never leaves a pump on.
class ManualCommand {
 public:
  explicit ManualCommand(uint32_t maxDurationMs) : maxMs_(maxDurationMs) {}
  // Returns false (and changes nothing) when durationMs is 0.
  bool start(uint32_t durationMs, uint32_t nowMs);
  void cancel() { active_ = false; }
  bool active(uint32_t nowMs) const;
  uint32_t grantedMs() const { return grantedMs_; }

 private:
  uint32_t maxMs_;
  uint32_t startedAt_ = 0;
  uint32_t grantedMs_ = 0;
  bool active_ = false;
};

struct SupervisorInput {
  float moisturePct;
  bool moistureValid;
  float flowLpm;
  bool tankEmpty;
};

// Owns the pump controller and the manual command so the rules that tie them together
// are in one tested place: a fault cancels a manual command, and nothing runs before
// the first valid sensor reading after boot.
// Result of an operator asking to clear a latched fault.
enum class ClearResult : uint8_t { Cleared, NoFault, CauseActive };

class PumpSupervisor {
 public:
  static PumpConfig withServerDecides(PumpConfig c) { c.localAuto = false; return c; }
  // The server is the decision maker: the node never starts the pump from its own moisture
  // reading. It runs only a manual command that is still inside its duration, and stops on its
  // own when that command expires, when contact is lost, or on any safety condition.
  PumpSupervisor(PumpConfig cfg, uint32_t maxManualMs) : pump_(withServerDecides(cfg)), manual_(maxManualMs) {}
  bool manualStart(uint32_t durationMs, uint32_t nowMs) { return manual_.start(durationMs, nowMs); }
  void manualStop() { manual_.cancel(); }
  bool update(const SupervisorInput& in, uint32_t nowMs);
  bool running() const { return pump_.running(); }
  PumpFault fault() const { return pump_.fault(); }
  // Clears a latched fault only when its cause is gone: the tank is no longer empty, or the
  // sensor reads again. For no-flow and maximum-run the machine cannot tell whether the line
  // is fixed, so that is the operator's call; a repeat latches the fault again.
  ClearResult clearFault(const SupervisorInput& in);
  bool manualActive(uint32_t nowMs) const { return manual_.active(nowMs); }

 private:
  PumpController pump_;
  ManualCommand manual_;
};

}  // namespace siramin
