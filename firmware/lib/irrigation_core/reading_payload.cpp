#include "reading_payload.h"
#include <math.h>
#include <stdio.h>

namespace siramin {

float flowLpm(uint32_t pulses, uint32_t elapsedMs, float pulsesPerLitre) {
  if (elapsedMs == 0 || !(pulsesPerLitre > 0.0f)) return 0.0f;
  float litres = (float)pulses / pulsesPerLitre;
  return litres * 60000.0f / (float)elapsedMs;
}

static bool inRange(float v, float lo, float hi) {
  return !isnan(v) && v >= lo && v <= hi;  // NaN fails; inf is out of range
}

bool sampleValuesValid(const ReadingSample& s) {
  return inRange(s.moisturePct, 0, 100) && inRange(s.tempC, -20, 80) &&
         inRange(s.humidityPct, 0, 100) && inRange(s.flowLpm, 0, 100);
}

size_t buildReadingJson(const ReadingSample& s, char* out, size_t cap) {
  if (cap == 0) return 0;
  out[0] = '\0';
  if (s.ts == 0 || !sampleValuesValid(s)) return 0;
  int n = snprintf(out, cap,
                   "{\"seq\":%lu,\"ts\":%lu,\"moisturePct\":%.2f,\"tempC\":%.2f,"
                   "\"humidityPct\":%.2f,\"flowLpm\":%.2f,\"tankEmpty\":%s}",
                   (unsigned long)s.seq, (unsigned long)s.ts, (double)s.moisturePct,
                   (double)s.tempC, (double)s.humidityPct, (double)s.flowLpm,
                   s.tankEmpty ? "true" : "false");
  if (n < 0 || (size_t)n >= cap) {
    out[0] = '\0';
    return 0;
  }
  return (size_t)n;
}

}  // namespace siramin
