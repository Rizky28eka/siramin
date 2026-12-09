#pragma once
// RecordStorage on LittleFS: one file of fixed-size records. Compiles for the device only.
#include <Arduino.h>
#include <LittleFS.h>
#include "reading_journal.h"

class LittleFsRecords : public siramin::RecordStorage {
 public:
  explicit LittleFsRecords(const char* path) : path_(path) {}

  bool begin() {
    ok_ = LittleFS.begin(true);  // format on first use
    if (ok_) repairTail();
    return ok_;
  }

  size_t recordCount() override {
    if (!ok_) return 0;
    File f = LittleFS.open(path_, "r");
    if (!f) return 0;
    size_t n = f.size() / siramin::kRecordSize;
    f.close();
    return n;
  }

  bool readRecord(size_t i, uint8_t* out) override {
    if (!ok_) return false;
    File f = LittleFS.open(path_, "r");
    if (!f) return false;
    bool good = f.seek(i * siramin::kRecordSize) && f.read(out, siramin::kRecordSize) == siramin::kRecordSize;
    f.close();
    return good;
  }

  bool appendRecord(const uint8_t* rec) override {
    if (!ok_) return false;
    File f = LittleFS.open(path_, FILE_APPEND);
    if (!f) return false;
    bool good = f.write(rec, siramin::kRecordSize) == siramin::kRecordSize;
    f.close();
    if (!good) repairTail();  // a partial record would shift every later one out of alignment
    return good;
  }

  bool clear() override {
    if (!ok_) return false;
    return !LittleFS.exists(path_) || LittleFS.remove(path_);
  }

 private:
  // Power loss in the middle of an append leaves a partial record at the end. Copy the whole
  // records to a temporary file and swap it in, so later appends stay aligned.
  void repairTail() {
    File f = LittleFS.open(path_, "r");
    if (!f) return;
    size_t whole = (f.size() / siramin::kRecordSize) * siramin::kRecordSize;
    if (whole == f.size()) {
      f.close();
      return;
    }
    String tmp = String(path_) + ".tmp";
    File t = LittleFS.open(tmp, "w");
    uint8_t rec[siramin::kRecordSize];
    bool good = (bool)t;
    for (size_t off = 0; good && off < whole; off += siramin::kRecordSize) {
      good = f.read(rec, siramin::kRecordSize) == siramin::kRecordSize && t.write(rec, siramin::kRecordSize) == siramin::kRecordSize;
    }
    f.close();
    if (t) t.close();
    if (good) {
      LittleFS.remove(path_);
      LittleFS.rename(tmp, path_);
    } else {
      LittleFS.remove(tmp);
    }
  }

  const char* path_;
  bool ok_ = false;
};
