#include "reading_ring.h"

namespace siramin {

bool ReadingRing::push(const ReadingSample& s, uint32_t monoS) {
  if (cap_ == 0) {
    lostTotal_++;
    return true;
  }
  bool dropped = false;
  if (count_ == cap_) {  // full: the oldest goes first
    head_ = (head_ + 1) % cap_;
    count_--;
    lostTotal_++;
    dropped = true;
  }
  buf_[(head_ + count_) % cap_] = BufferedReading{s, monoS};
  count_++;
  return dropped;
}

const BufferedReading* ReadingRing::at(size_t i) const {
  return i < count_ ? &buf_[(head_ + i) % cap_] : nullptr;
}

void ReadingRing::popOldest() {
  if (count_ == 0) return;
  head_ = (head_ + 1) % cap_;
  count_--;
}

uint32_t ReadingRing::takeLost() {
  uint32_t n = lostTotal_ - lostReported_;
  lostReported_ = lostTotal_;
  return n;
}

size_t ReadingRing::fixTimestamps(uint32_t nowMonoS, uint32_t nowUnix, uint32_t minValidUnix) {
  if (nowUnix < minValidUnix) return 0;
  size_t fixed = 0;
  for (size_t i = 0; i < count_; i++) {
    BufferedReading& r = buf_[(head_ + i) % cap_];
    if (r.sample.ts != 0) continue;
    uint32_t age = nowMonoS - r.monoS;  // wrap-safe
    if (r.monoS > nowMonoS) continue;   // taken "after now": cannot be placed
    if (age > nowUnix || nowUnix - age < minValidUnix) continue;
    r.sample.ts = nowUnix - age;
    fixed++;
  }
  return fixed;
}

}  // namespace siramin
