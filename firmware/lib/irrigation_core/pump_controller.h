#pragma once
#include <stdint.h>

namespace siramin {

struct PumpConfig {
  float onBelow = 30.0f;          // start watering at or below this moisture (%)
  float offAbove = 45.0f;         // stop at or above this moisture (%)
  uint32_t minOnMs = 30000;       // minimum run time once started
  uint32_t minOffMs = 60000;      // minimum rest time once stopped
  uint32_t maxRunMs = 600000;     // hard cap per run
  uint32_t flowGraceMs = 15000;   // time allowed before flow must be seen
  float minFlowLpm = 0.2f;        // flow below this while running = no flow
  // true: the controller may start the pump by itself from moisture (standalone use and the
  // pure-logic tests). The supervisor sets it to false: the server decides, the node obeys.
  bool localAuto = true;
};

enum class PumpFault : uint8_t { None = 0, MaxRun, NoFlow, EmptyTank, SensorInvalid };

struct PumpInput {
  float moisturePct;      // filtered moisture; NaN-free, valid flag below
  bool moistureValid;
  float flowLpm;
  bool tankEmpty;
  bool manualOn;          // time-limited manual command already checked by caller
};

// Decides the pump state. Pure logic: no hardware, time passed in.
// A fault latches until clearFault() is called (an operator action).
class PumpController {
 public:
  explicit PumpController(PumpConfig cfg) : cfg_(cfg) {}
  bool update(const PumpInput& in, uint32_t nowMs);
  bool running() const { return on_; }
  // False after boot until the first valid sensor reading; nothing runs while false.
  bool armed() const { return armed_; }
  PumpFault fault() const { return fault_; }
  void clearFault() { fault_ = PumpFault::None; }

 private:
  void stop(uint32_t nowMs);
  PumpConfig cfg_;
  bool on_ = false;
  bool armed_ = false;
  bool everStopped_ = false;
  uint32_t changedAt_ = 0;
  PumpFault fault_ = PumpFault::None;
};

}  // namespace siramin
