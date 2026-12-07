#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "openvr/face_tracking_types.hpp"

namespace lh::face {

// Zero-heap-allocation OSC 1.0 Bundle writer (sized safely under VRChat OscCore's 4096 B UDP buffer).
class OscBundleWriter {
 public:
  static constexpr size_t kCapacity = 3840;

  OscBundleWriter();
  void Reset();

  bool WriteFloat(std::string_view address, float value);
  bool WriteBool(std::string_view address, bool value);
  bool WriteFloatArray(std::string_view address, const float* values, size_t count);

  size_t Size() const { return pos_; }
  size_t MessageCount() const { return count_; }
  bool Empty() const { return count_ == 0; }
  const uint8_t* Data() const { return buf_.data(); }

 private:
  bool AppendPaddedString(std::string_view s);
  bool AppendBE32(uint32_t v);
  bool ReserveMessage(size_t payloadBytes, size_t* sizeFieldOffset);
  void CommitMessage(size_t sizeFieldOffset);

  std::array<uint8_t, kCapacity> buf_{};
  size_t pos_ = 0;
  size_t count_ = 0;
};

// Parsed OSC message view (zero-copy over incoming UDP packet buffer).
struct OscArg {
  char tag = 0;  // 'f', 'i', 's', 'T', 'F'
  float f = 0.0f;
  int32_t i = 0;
  std::string_view s;
};

struct OscMessageView {
  std::string_view address;
  std::array<OscArg, 80> args{};
  size_t argCount = 0;
};

using OscMessageCallback = std::function<void(const OscMessageView&)>;

// Recursively parses an OSC message or #bundle packet and invokes cb for each message.
// Safe against malformed/truncated packets.
bool ParseOscPacket(const uint8_t* data, size_t len, const OscMessageCallback& cb, int depth = 0);

// Pre-compiled VRChat Avatar parameter table for zero-lookup frame emission.
struct CompiledFloatParam {
  UeParam param = UeParam::EyeX;
  std::string address;
  float lastSent = -999.0f;
  bool hasSent = false;
};

struct CompiledBinaryParam {
  UeParam param = UeParam::EyeX;
  bool isSigned = false;
  int bitCount = 0;  // 1..5 -> weights 1, 2, 4, 8, 16
  std::array<std::string, 5> bitAddresses;
  std::array<int, 5> bitWeights{};
  std::string negativeAddress;
  int lastQuantized = -999;
  bool lastNegative = false;
  bool hasSent = false;
};

class AvatarOscTable {
 public:
  void Clear();
  // Parses a VRChat Avatar OSC JSON object (from %LOCALAPPDATA%Low/VRChat/VRChat/OSC/.../Avatars/*.json).
  bool LoadFromJson(const nlohmann::json& j);
  // Locates and loads avatar JSON from VRChat's standard OSC directory.
  // If avatarId is empty, loads the most recently modified avtr_*.json found.
  bool LoadFromVrchatDir(const std::string& avatarId, const std::string& overrideOscRoot = {});

  // Resets delta-tracking so the next emit forces a full state sync.
  void InvalidateDelta();

  // Emits changed parameters into writer using UE v2 values + optional custom rules.
  // When `onFlush` is provided and the current bundle reaches capacity, `onFlush(writer)` is called
  // to transmit & reset `writer` so large full-sync frames never drop messages or overflow VRChat's UDP buffer.
  void EmitFrame(
      const std::array<float, kUeCount>& values,
      float deadband,
      bool allowBinary,
      const std::vector<FaceCustomRule>& customRules,
      OscBundleWriter& writer,
      const std::function<void(OscBundleWriter&)>& onFlush = nullptr);

  const std::string& AvatarId() const { return avatarId_; }
  const std::string& AvatarName() const { return avatarName_; }
  int TotalParams() const { return totalAvatarParams_; }
  int MatchedParams() const { return static_cast<int>(floatParams_.size() + binaryParams_.size()); }
  int BinaryParamCount() const { return static_cast<int>(binaryParams_.size()); }
  bool Loaded() const { return loaded_; }

 private:
  bool loaded_ = false;
  std::string avatarId_;
  std::string avatarName_;
  int totalAvatarParams_ = 0;
  std::vector<CompiledFloatParam> floatParams_;
  std::vector<CompiledBinaryParam> binaryParams_;

  struct CustomRuleState {
    float lastFloat = -999.0f;
    bool lastBool = false;
    bool hasSent = false;
  };
  std::unordered_map<std::string, CustomRuleState> customDelta_;
};

// Lightweight zero-dependency OSCQuery server (ephemeral TCP HTTP + ephemeral UDP OSC + mDNS)
// Allows VRChat to discover XJBHouse without ever conflicting with UDP 9001.
class OscQueryServer {
 public:
  using AvatarChangeCallback = std::function<void(const std::string& avatarId)>;

  OscQueryServer();
  ~OscQueryServer();

  bool Start(AvatarChangeCallback onAvatarChange);
  void Stop();

  int HttpPort() const { return httpPort_.load(std::memory_order_relaxed); }
  int UdpPort() const { return udpPort_.load(std::memory_order_relaxed); }

  // Helper exposed for unit testing OSCQuery JSON payload format.
  static std::string BuildHostInfoJson(int udpPort);
  static std::string BuildRootNodeJson();

 private:
  void Run();
  void SendMdnsAnnouncement();
  void HandleHttpClient(intptr_t clientSock);

  AvatarChangeCallback onAvatarChange_;
  std::atomic<bool> stop_{false};
  std::atomic<int> httpPort_{0};
  std::atomic<int> udpPort_{0};
  intptr_t tcpSock_ = -1;
  intptr_t udpSock_ = -1;
  intptr_t mdnsSock_ = -1;
#ifdef _WIN32
  bool wsaStarted_ = false;
#endif
  std::thread thread_;
};

}  // namespace lh::face
