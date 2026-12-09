#pragma once
#include <math.h>
#include <stdint.h>

namespace siramin {

// The newest moisture reading the node may trust. A reading that is not valid (sensor silent,
// out of range) cancels the trusted value at once, so a run is never judged on an old number
// after the sensor has already failed. A trusted value also goes stale after maxAgeMs.
class MoistureTracker {
 public:
  // Called at every sample. valid = false when the sensor did not give a usable value.
  void sample(float value, bool valid, uint32_t nowMs) {
    if (valid && !isnan(value)) {
      value_ = value;
      atMs_ = nowMs;
      trusted_ = true;
      everSeen_ = true;
    } else {
      trusted_ = false;
    }
  }

  // True once a VALID sample has ever been taken. The boot gate uses this: an invalid sample does
  // not arm the node.
  bool everSeen() const { return everSeen_; }

  bool fresh(uint32_t nowMs, uint32_t maxAgeMs) const {
    return trusted_ && (uint32_t)(nowMs - atMs_) < maxAgeMs;
  }

  float value() const { return value_; }

 private:
  bool everSeen_ = false;
  bool trusted_ = false;
  float value_ = 0;
  uint32_t atMs_ = 0;
};

}  // namespace siramin
