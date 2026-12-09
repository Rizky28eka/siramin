#pragma once
#include <stddef.h>
#include <stdint.h>

namespace siramin {

struct ReadingSample {
  uint32_t seq;
  uint32_t ts;         // unix seconds; 0 means the clock is not synchronised
  float moisturePct;
  float tempC;
  float humidityPct;
  float flowLpm;
  bool tankEmpty;
};

// Pulses counted over elapsedMs -> litres per minute. 0 on bad input.
float flowLpm(uint32_t pulses, uint32_t elapsedMs, float pulsesPerLitre);

// True when every measured value is inside its physical range. The clock (ts) is not checked,
// so a reading taken before the clock synchronised can still be buffered.
bool sampleValuesValid(const ReadingSample& s);

// Writes the JSON the backend's readingSchema expects. Returns the length written,
// or 0 when the sample is outside the physical ranges (never published), the clock
// is unsynchronised, or the buffer is too small. Output is always NUL-terminated
// when cap > 0.
size_t buildReadingJson(const ReadingSample& s, char* out, size_t cap);

}  // namespace siramin
