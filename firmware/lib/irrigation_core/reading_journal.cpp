#include "reading_journal.h"
#include <string.h>

namespace siramin {

namespace {
constexpr uint8_t kMagic = 0xA7;
constexpr uint8_t kVersion = 1;

uint32_t crc32(const uint8_t* d, size_t n) {
  uint32_t c = 0xFFFFFFFFu;
  for (size_t i = 0; i < n; i++) {
    c ^= d[i];
    for (int k = 0; k < 8; k++) c = (c >> 1) ^ (0xEDB88320u & (0u - (c & 1u)));
  }
  return ~c;
}
void put32(uint8_t* p, uint32_t v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
uint32_t get32(const uint8_t* p) { return p[0] | (p[1] << 8) | (p[2] << 16) | ((uint32_t)p[3] << 24); }
void putF(uint8_t* p, float f) { uint32_t b; memcpy(&b, &f, 4); put32(p, b); }
float getF(const uint8_t* p) { uint32_t b = get32(p); float f; memcpy(&f, &b, 4); return f; }
}  // namespace

void encodeRecord(const ReadingSample& s, uint8_t out[kRecordSize]) {
  memset(out, 0, kRecordSize);
  out[0] = kMagic;
  out[1] = kVersion;
  put32(out + 2, s.seq);
  put32(out + 6, s.ts);
  putF(out + 10, s.moisturePct);
  putF(out + 14, s.tempC);
  putF(out + 18, s.humidityPct);
  putF(out + 22, s.flowLpm);
  out[26] = s.tankEmpty ? 1 : 0;
  put32(out + 28, crc32(out, 28));
}

bool decodeRecord(const uint8_t in[kRecordSize], ReadingSample& out) {
  if (in[0] != kMagic || in[1] != kVersion) return false;
  if (get32(in + 28) != crc32(in, 28)) return false;
  ReadingSample s{get32(in + 2), get32(in + 6), getF(in + 10), getF(in + 14),
                  getF(in + 18), getF(in + 22), (in[26] & 1) != 0};
  if (s.ts == 0 || !sampleValuesValid(s)) return false;
  out = s;
  return true;
}

size_t ReadingJournal::load(ReadingRing& ring) {
  size_t n = fs_.recordCount();
  size_t restored = 0;
  for (size_t i = 0; i < n; i++) {
    uint8_t rec[kRecordSize];
    ReadingSample s{};
    if (!fs_.readRecord(i, rec) || !decodeRecord(rec, s)) continue;  // damaged: skip, keep the rest
    ring.push(s, 0);
    restored++;
  }
  fileCount_ = n;
  return restored;
}

bool ReadingJournal::compact(const ReadingRing& ring) {
  if (!fs_.clear()) { writeErrors_++; return false; }
  fileCount_ = 0;
  for (size_t i = 0; i < ring.size(); i++) {
    const BufferedReading* r = ring.at(i);
    if (r->sample.ts == 0) continue;
    uint8_t rec[kRecordSize];
    encodeRecord(r->sample, rec);
    if (!fs_.appendRecord(rec)) { writeErrors_++; return false; }
    fileCount_++;
  }
  return true;
}

bool ReadingJournal::onUnsent(const ReadingSample& s, const ReadingRing& ring) {
  if (s.ts == 0) return false;
  // The ring already holds s. When the file would outgrow twice the ring, rewrite it from the ring.
  if (cap_ > 0 && fileCount_ >= 2 * cap_) return compact(ring);
  uint8_t rec[kRecordSize];
  encodeRecord(s, rec);
  if (!fs_.appendRecord(rec)) { writeErrors_++; return false; }
  fileCount_++;
  return true;
}

void ReadingJournal::onDrained() {
  if (fileCount_ == 0) return;
  if (fs_.clear()) fileCount_ = 0; else writeErrors_++;
}

}  // namespace siramin
