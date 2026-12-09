#pragma once
#include <stddef.h>

namespace siramin {

// Median of up to 15 samples. Returns 0 when n == 0.
float medianOf(const float* samples, size_t n);

// Exponential moving average. alpha in (0, 1]; first sample seeds the value.
class Ema {
 public:
  explicit Ema(float alpha) : alpha_(alpha) {}
  float update(float x);
  bool ready() const { return seeded_; }

 private:
  float alpha_;
  float value_ = 0;
  bool seeded_ = false;
};

// Linear two-point calibration: raw ADC counts -> percent (clamped 0..100).
// rawDry is the reading in dry air, rawWet the reading in water.
float moisturePercent(float raw, float rawDry, float rawWet);

}  // namespace siramin
