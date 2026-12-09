#pragma once
#include <stddef.h>
#include <stdint.h>
#include "reading_payload.h"
#include "reading_ring.h"

namespace siramin {

// One reading as stored on flash: fixed size, little-endian, protected by a CRC so a torn or
// damaged write is detected and skipped instead of being sent to the server.
constexpr size_t kRecordSize = 32;

void encodeRecord(const ReadingSample& s, uint8_t out[kRecordSize]);
// False for a wrong magic/version/CRC, impossible values, or a reading without a time.
bool decodeRecord(const uint8_t in[kRecordSize], ReadingSample& out);

// A file of fixed-size records (LittleFS on the device, an in-memory fake in tests).
class RecordStorage {
 public:
  virtual ~RecordStorage() {}
  virtual size_t recordCount() = 0;
  virtual bool readRecord(size_t index, uint8_t out[kRecordSize]) = 0;
  virtual bool appendRecord(const uint8_t rec[kRecordSize]) = 0;
  virtual bool clear() = 0;
};

// Keeps readings that could not be sent across a reboot. Nothing is written while the network
// is fine (no flash wear); the file only grows during an outage, stays within twice the ring
// size, and is emptied once everything was sent. A reading without a time is never written:
// after a reboot its uptime-based time could not be recovered, so it stays in RAM only.
// After a reboot some already-sent readings may be sent again; the server drops duplicates.
class ReadingJournal {
 public:
  ReadingJournal(RecordStorage& storage, size_t ringCapacity) : fs_(storage), cap_(ringCapacity) {}

  // Fills the ring from the file, oldest first, skipping damaged records. Returns how many were restored.
  size_t load(ReadingRing& ring);
  // Call after pushing s into the ring and failing to send it. True when it was written.
  bool onUnsent(const ReadingSample& s, const ReadingRing& ring);
  // Call when the ring is empty again.
  void onDrained();

  uint32_t writeErrors() const { return writeErrors_; }

 private:
  bool compact(const ReadingRing& ring);
  RecordStorage& fs_;
  size_t cap_;
  size_t fileCount_ = 0;
  uint32_t writeErrors_ = 0;
};

}  // namespace siramin
