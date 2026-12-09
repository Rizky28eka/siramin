#include "pump_supervisor.h"

namespace siramin {

bool ManualCommand::start(uint32_t durationMs, uint32_t nowMs) {
  if (durationMs == 0) return false;
  grantedMs_ = durationMs < maxMs_ ? durationMs : maxMs_;
  startedAt_ = nowMs;
  active_ = true;
  return true;
}

bool ManualCommand::active(uint32_t nowMs) const {
  return active_ && (uint32_t)(nowMs - startedAt_) < grantedMs_;
}

ClearResult PumpSupervisor::clearFault(const SupervisorInput& in) {
  PumpFault f = pump_.fault();
  if (f == PumpFault::None) return ClearResult::NoFault;
  if (f == PumpFault::EmptyTank && in.tankEmpty) return ClearResult::CauseActive;
  if (f == PumpFault::SensorInvalid && !in.moistureValid) return ClearResult::CauseActive;
  pump_.clearFault();
  return ClearResult::Cleared;
}

bool PumpSupervisor::update(const SupervisorInput& in, uint32_t nowMs) {
  PumpInput pi{in.moisturePct, in.moistureValid, in.flowLpm, in.tankEmpty,
               manual_.active(nowMs)};
  bool on = pump_.update(pi, nowMs);
  // A fault, or a gate that is still closed, drops the command so it cannot resume later.
  if (pump_.fault() != PumpFault::None || !pump_.armed()) manual_.cancel();
  return on;
}

}  // namespace siramin
