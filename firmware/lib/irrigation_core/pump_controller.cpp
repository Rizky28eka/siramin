#include "pump_controller.h"

namespace siramin {

void PumpController::stop(uint32_t nowMs) {
  if (on_) {
    on_ = false;
    changedAt_ = nowMs;
    everStopped_ = true;
  }
}

bool PumpController::update(const PumpInput& in, uint32_t nowMs) {
  // Boot / brown-out gate: the pump stays off, even for a manual command, until one
  // valid sensor reading has been seen.
  if (in.moistureValid) armed_ = true;
  if (!armed_) {
    stop(nowMs);
    return false;
  }
  if (fault_ != PumpFault::None) {
    stop(nowMs);
    return false;
  }
  // Safety first: these stop the pump regardless of minimum times.
  if (in.tankEmpty) {
    fault_ = PumpFault::EmptyTank;
    stop(nowMs);
    return false;
  }
  if (on_) {
    uint32_t ran = nowMs - changedAt_;
    if (ran >= cfg_.maxRunMs) {
      fault_ = PumpFault::MaxRun;
      stop(nowMs);
      return false;
    }
    if (ran >= cfg_.flowGraceMs && in.flowLpm < cfg_.minFlowLpm) {
      fault_ = PumpFault::NoFlow;
      stop(nowMs);
      return false;
    }
  }
  // Server-decides mode: a run cannot continue without a sensor the server can trust, so a
  // lost sensor stops the pump and latches a fault until the sensor reads again.
  if (!cfg_.localAuto && !in.moistureValid && on_) {
    fault_ = PumpFault::SensorInvalid;
    stop(nowMs);
    return false;
  }
  if (!in.moistureValid && !in.manualOn) {
    // Without a trustworthy reading, never start; a running pump stops.
    if (on_) fault_ = PumpFault::SensorInvalid;
    stop(nowMs);
    return false;
  }

  bool wantOn;
  if (!cfg_.localAuto) {
    // the server decides: on exactly while a command is still in force; otherwise off, at once
    wantOn = in.manualOn;
  } else {
    wantOn = on_;
    if (in.manualOn) {
      wantOn = true;
    } else if (!on_ && in.moisturePct <= cfg_.onBelow) {
      wantOn = true;
    } else if (on_ && in.moisturePct >= cfg_.offAbove) {
      wantOn = false;
    }
  }

  uint32_t since = nowMs - changedAt_;
  if (wantOn && !on_) {
    if (everStopped_ && since < cfg_.minOffMs) return false;  // rest first
    on_ = true;
    changedAt_ = nowMs;
  } else if (!wantOn && on_) {
    if (since < cfg_.minOnMs) return true;  // finish minimum run
    stop(nowMs);
  }
  return on_;
}

}  // namespace siramin
