#pragma once

namespace openhouse::installer::update {

#ifdef _WIN32
inline constexpr const char* kVerifier = "cosign.exe";
#else
inline constexpr const char* kVerifier = "cosign";
#endif
inline constexpr const char* kTrustRoot = "sigstore-trusted-root.json";

}  // namespace openhouse::installer::update
