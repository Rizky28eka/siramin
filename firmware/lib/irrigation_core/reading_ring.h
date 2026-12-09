#pragma once
#include <stddef.h>
#include <stdint.h>
#include "reading_payload.h"

namespace siramin {

// A reading kept while the network is down. monoS is the uptime in seconds when it was taken,
// so a reading taken before the clock was synchronised can get its real time afterwards.
struct BufferedReading {
  ReadingSample sample;
  uint32_t monoS;
};

// Fixed-size FIFO over caller-provided storage (no heap, no Arduino, no file system).
// When full, the oldest reading is dropped first and the loss is counted. Readings are sent
// oldest-first and removed only after a successful publish (peek with oldest(), then popOldest()).
class ReadingRing {
 public:
  ReadingRing(BufferedReading* storage, size_t capacity) : buf_(storage), cap_(storage ? capacity : 0) {}

  // Returns true when an older reading had to be dropped to make room (or when there is no
  // storage at all, so the new one is lost).
  bool push(const ReadingSample& s, uint32_t monoS);

  bool empty() const { return count_ == 0; }
  size_t size() const { return count_; }
  size_t capacity() const { return cap_; }
  const BufferedReading* oldest() const { return at(0); }
  const BufferedReading* at(size_t i) const;  // 0 = oldest; nullptr past the end
  void popOldest();

  uint32_t lost() const { return lostTotal_; }  // every reading dropped since boot
  uint32_t takeLost();                          // dropped since the last call, then reset

  // Gives readings taken before the clock was synchronised (ts == 0) their real time:
  // unix = nowUnix - (nowMonoS - monoS). Does nothing unless nowUnix >= minValidUnix, and
  // leaves a reading alone when the result would be impossible. Returns how many were fixed.
  size_t fixTimestamps(uint32_t nowMonoS, uint32_t nowUnix, uint32_t minValidUnix);

 private:
  BufferedReading* buf_;
  size_t cap_;
  size_t head_ = 0;  // index of the oldest
  size_t count_ = 0;
  uint32_t lostTotal_ = 0;
  uint32_t lostReported_ = 0;
};

}  // namespace siramin
