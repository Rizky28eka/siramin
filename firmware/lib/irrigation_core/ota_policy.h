#pragma once
#include <stddef.h>
#include <stdint.h>

namespace siramin {

// Over-the-air update policy. Pure logic: the signature check and the flash writes are done by the
// caller (the device uses a verifier library and the ESP32 update API; see docs). This class decides
// what is allowed, in which order, and when a new image must be rolled back.

struct OtaManifest {
  uint32_t version;
  uint32_t size;
  char product[32];
  char channel[16];
  char keyId[32];
  char sha256Hex[65];
};

enum class OtaState : uint8_t { Idle, Offered, Verified, Installed, Confirmed, RolledBack, Rejected };

enum class OtaVerdict : uint8_t {
  Accept,
  RejectSignature,
  RejectRollback,   // older or equal version: no replay, no downgrade
  RejectProduct,
  RejectChannel,
  RejectSize,
  RejectDigest,
  RejectMalformed,
};

class OtaPolicy {
 public:
  // probationMs: how long a newly installed image has to confirm that it is healthy.
  OtaPolicy(uint32_t currentVersion, const char* product, const char* channel, uint32_t probationMs = 600000)
      : current_(currentVersion), probationMs_(probationMs) {
    product_[0] = '\0';
    channel_[0] = '\0';
    copy(product_, sizeof product_, product);
    copy(channel_, sizeof channel_, channel);
  }

  // Step 1, before any download. signatureValid comes from the verifier over the raw manifest bytes.
  OtaVerdict checkOffer(const OtaManifest& m, bool signatureValid);
  // Step 2, after the whole image is written to the staging partition.
  OtaVerdict checkImage(uint32_t bytesWritten, const char* computedSha256Hex);
  // Step 3, after the image is switched in. Starts the probation timer. Refused unless verified.
  bool markInstalled(uint32_t nowMs);
  // Step 4, the application reports it is healthy (sensors read, MQTT up). True when accepted in time.
  bool confirmHealthy(uint32_t nowMs);
  // Called regularly. True exactly once: the caller must roll back now.
  bool tick(uint32_t nowMs);

  OtaState state() const { return state_; }
  uint32_t currentVersion() const { return current_; }

 private:
  static void copy(char* dst, size_t cap, const char* src);
  static bool sameText(const char* a, const char* b);
  bool expired(uint32_t nowMs) const { return (uint32_t)(nowMs - installedAt_) >= probationMs_; }

  uint32_t current_;
  uint32_t probationMs_;
  char product_[32];
  char channel_[16];
  OtaManifest offered_{};
  OtaState state_ = OtaState::Idle;
  uint32_t installedAt_ = 0;
};

}  // namespace siramin
