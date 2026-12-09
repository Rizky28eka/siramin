#include "ota_policy.h"
#include <string.h>

namespace siramin {

void OtaPolicy::copy(char* dst, size_t cap, const char* src) {
  if (!dst || cap == 0) return;
  size_t i = 0;
  if (src) for (; i + 1 < cap && src[i]; i++) dst[i] = src[i];
  dst[i] = '\0';
}

bool OtaPolicy::sameText(const char* a, const char* b) {
  return a && b && strcmp(a, b) == 0;
}

OtaVerdict OtaPolicy::checkOffer(const OtaManifest& m, bool signatureValid) {
  if (state_ != OtaState::Idle) return OtaVerdict::RejectMalformed;   // one offer at a time
  if (!signatureValid) { state_ = OtaState::Rejected; return OtaVerdict::RejectSignature; }
  if (m.version <= current_) { state_ = OtaState::Rejected; return OtaVerdict::RejectRollback; }
  if (!sameText(m.product, product_)) { state_ = OtaState::Rejected; return OtaVerdict::RejectProduct; }
  if (!sameText(m.channel, channel_)) { state_ = OtaState::Rejected; return OtaVerdict::RejectChannel; }
  if (m.size == 0 || strlen(m.sha256Hex) != 64) { state_ = OtaState::Rejected; return OtaVerdict::RejectMalformed; }
  offered_ = m;
  state_ = OtaState::Offered;
  return OtaVerdict::Accept;
}

OtaVerdict OtaPolicy::checkImage(uint32_t bytesWritten, const char* computedSha256Hex) {
  if (state_ != OtaState::Offered) return OtaVerdict::RejectMalformed;
  if (bytesWritten != offered_.size) { state_ = OtaState::Rejected; return OtaVerdict::RejectSize; }
  if (!computedSha256Hex || !sameText(computedSha256Hex, offered_.sha256Hex)) {
    state_ = OtaState::Rejected;
    return OtaVerdict::RejectDigest;
  }
  state_ = OtaState::Verified;
  return OtaVerdict::Accept;
}

bool OtaPolicy::markInstalled(uint32_t nowMs) {
  if (state_ != OtaState::Verified) return false;
  installedAt_ = nowMs;
  state_ = OtaState::Installed;
  return true;
}

bool OtaPolicy::confirmHealthy(uint32_t nowMs) {
  if (state_ != OtaState::Installed) return false;
  if (expired(nowMs)) return false;   // too late: the next tick() rolls it back
  state_ = OtaState::Confirmed;
  current_ = offered_.version;
  return true;
}

bool OtaPolicy::tick(uint32_t nowMs) {
  if (state_ == OtaState::Installed && expired(nowMs)) {
    state_ = OtaState::RolledBack;
    return true;
  }
  return false;
}

}  // namespace siramin
