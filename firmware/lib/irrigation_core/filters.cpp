#include "filters.h"

namespace siramin {

float medianOf(const float* samples, size_t n) {
  if (n == 0) return 0;
  if (n > 15) n = 15;
  float tmp[15];
  for (size_t i = 0; i < n; i++) tmp[i] = samples[i];
  for (size_t i = 1; i < n; i++) {  // insertion sort
    float key = tmp[i];
    size_t j = i;
    while (j > 0 && tmp[j - 1] > key) {
      tmp[j] = tmp[j - 1];
      j--;
    }
    tmp[j] = key;
  }
  if (n % 2 == 1) return tmp[n / 2];
  return (tmp[n / 2 - 1] + tmp[n / 2]) / 2.0f;
}

float Ema::update(float x) {
  if (!seeded_) {
    value_ = x;
    seeded_ = true;
  } else {
    value_ = alpha_ * x + (1.0f - alpha_) * value_;
  }
  return value_;
}

float moisturePercent(float raw, float rawDry, float rawWet) {
  if (rawDry == rawWet) return 0;
  float pct = (raw - rawDry) * 100.0f / (rawWet - rawDry);
  if (pct < 0) return 0;
  if (pct > 100) return 100;
  return pct;
}

}  // namespace siramin
