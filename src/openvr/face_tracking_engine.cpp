#include "openvr/face_tracking_engine.hpp"
#include "openvr/pico_sdk_hook.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <initializer_list>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <tlhelp32.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

namespace lh::face {

namespace {

constexpr float kPi = 3.14159265358979323846f;

#ifdef _WIN32
using NativeSocket = SOCKET;
constexpr NativeSocket kInvalidSock = INVALID_SOCKET;
#ifndef WSA_FLAG_NO_HANDLE_INHERIT
#define WSA_FLAG_NO_HANDLE_INHERIT 0x80
#endif

void CloseNativeSock(intptr_t& s) {
  if (s != -1 && static_cast<NativeSocket>(s) != INVALID_SOCKET) {
    ::closesocket(static_cast<NativeSocket>(s));
  }
  s = -1;
}

void SetSocketNonBlocking(NativeSocket s) {
  u_long nb = 1;
  ::ioctlsocket(s, FIONBIO, &nb);
}

NativeSocket CreateNoInheritSocket(int type, int proto) {
  NativeSocket s = ::WSASocketW(
      AF_INET, type, proto, nullptr, 0, WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET) {
    s = ::WSASocketW(AF_INET, type, proto, nullptr, 0, WSA_FLAG_OVERLAPPED);
  }
  if (s != INVALID_SOCKET) {
    ::SetHandleInformation(reinterpret_cast<HANDLE>(s), HANDLE_FLAG_INHERIT, 0);
  }
  return s;
}

// Dynamically requests 1 ms OS timer resolution while face tracking is active
// (avoids Windows' 15.625 ms / 64 Hz quantization of short select() waits without
// adding a winmm link dependency).
class ScopedHighResTimer {
 public:
  ScopedHighResTimer() {
    winmm_ = ::LoadLibraryA("winmm.dll");
    if (winmm_) {
      beginFn_ = reinterpret_cast<PeriodFn>(reinterpret_cast<void*>(::GetProcAddress(winmm_, "timeBeginPeriod")));
      endFn_ = reinterpret_cast<PeriodFn>(reinterpret_cast<void*>(::GetProcAddress(winmm_, "timeEndPeriod")));
    }
  }
  ~ScopedHighResTimer() {
    SetActive(false);
    if (winmm_) {
      ::FreeLibrary(winmm_);
      winmm_ = nullptr;
    }
  }
  void SetActive(bool active) {
    if (active == active_) return;
    if (active) {
      if (beginFn_ && beginFn_(1) == 0) {
        active_ = true;
      }
    } else {
      if (endFn_) endFn_(1);
      active_ = false;
    }
  }

 private:
  using PeriodFn = UINT(WINAPI*)(UINT);
  HMODULE winmm_ = nullptr;
  PeriodFn beginFn_ = nullptr;
  PeriodFn endFn_ = nullptr;
  bool active_ = false;
};
#else
using NativeSocket = int;
constexpr NativeSocket kInvalidSock = -1;

void CloseNativeSock(intptr_t& s) {
  if (s >= 0) {
    ::close(static_cast<int>(s));
  }
  s = -1;
}

class ScopedHighResTimer {
 public:
  void SetActive(bool) {}
};

void SetSocketNonBlocking(NativeSocket s) {
  const int flags = ::fcntl(s, F_GETFL, 0);
  if (flags >= 0) ::fcntl(s, F_SETFL, flags | O_NONBLOCK);
}

NativeSocket CreateNoInheritSocket(int type, int proto) {
#ifdef SOCK_CLOEXEC
  NativeSocket sCloexec = ::socket(AF_INET, type | SOCK_CLOEXEC, proto);
  if (sCloexec >= 0) return sCloexec;
#endif
  NativeSocket s = ::socket(AF_INET, type, proto);
  if (s >= 0) {
    const int fdFlags = ::fcntl(s, F_GETFD, 0);
    if (fdFlags >= 0) ::fcntl(s, F_SETFD, fdFlags | FD_CLOEXEC);
  }
  return s;
}
#endif

std::string GetJsonString(const nlohmann::json& obj, const char* key, const std::string& fallback = {}) {
  if (!obj.is_object()) return fallback;
  const auto it = obj.find(key);
  if (it != obj.end() && it->is_string()) return it->get<std::string>();
  return fallback;
}

bool GetJsonBool(const nlohmann::json& obj, const char* key, bool fallback) {
  if (!obj.is_object()) return fallback;
  const auto it = obj.find(key);
  if (it != obj.end() && it->is_boolean()) return it->get<bool>();
  return fallback;
}

float Sanitize(float v, float lo = 0.0f, float hi = 1.0f) {
  return ClampF(v, lo, hi);
}

float ReadLEFloat(const uint8_t* p) {
  uint32_t bits = static_cast<uint32_t>(p[0]) |
                  (static_cast<uint32_t>(p[1]) << 8) |
                  (static_cast<uint32_t>(p[2]) << 16) |
                  (static_cast<uint32_t>(p[3]) << 24);
  float f = 0.0f;
  std::memcpy(&f, &bits, sizeof(f));
  return f;
}

uint32_t ReadBE32(const uint8_t* p) {
  return (static_cast<uint32_t>(p[0]) << 24) |
         (static_cast<uint32_t>(p[1]) << 16) |
         (static_cast<uint32_t>(p[2]) << 8) |
         static_cast<uint32_t>(p[3]);
}

float ReadBEFloat(const uint8_t* p) {
  const uint32_t bits = ReadBE32(p);
  float f = 0.0f;
  std::memcpy(&f, &bits, sizeof(f));
  return f;
}

uint64_t HashBytes(const uint8_t* data, size_t len) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < len; ++i) {
    h ^= data[i];
    h *= 1099511628211ULL;
  }
  return h;
}

intptr_t BindUdpPort(int port, bool loopback = false) {
  if (port < 1024 || port > 65535) return -1;
  NativeSocket s = CreateNoInheritSocket(SOCK_DGRAM, IPPROTO_UDP);
  if (s == kInvalidSock) return -1;

  int reuse = 1;
  ::setsockopt(s, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&reuse), sizeof(reuse));
  SetSocketNonBlocking(s);

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(loopback ? INADDR_LOOPBACK : INADDR_ANY);
  addr.sin_port = htons(static_cast<uint16_t>(port));
  if (::bind(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
    intptr_t tmp = static_cast<intptr_t>(s);
    CloseNativeSock(tmp);
    return -1;
  }
  return static_cast<intptr_t>(s);
}

// OpenXR XR_FB_face_tracking2 indices (0..69), matching openxr.h XrFaceExpression2FB.
enum Fb2 : size_t {
  FB_BrowLowererL = 0,
  FB_BrowLowererR = 1,
  FB_CheekPuffL = 2,
  FB_CheekPuffR = 3,
  FB_CheekRaiserL = 4,
  FB_CheekRaiserR = 5,
  FB_CheekSuckL = 6,
  FB_CheekSuckR = 7,
  FB_ChinRaiserB = 8,
  FB_ChinRaiserT = 9,
  FB_DimplerL = 10,
  FB_DimplerR = 11,
  FB_EyesClosedL = 12,
  FB_EyesClosedR = 13,
  FB_EyesLookDownL = 14,
  FB_EyesLookDownR = 15,
  FB_EyesLookLeftL = 16,
  FB_EyesLookLeftR = 17,
  FB_EyesLookRightL = 18,
  FB_EyesLookRightR = 19,
  FB_EyesLookUpL = 20,
  FB_EyesLookUpR = 21,
  FB_InnerBrowRaiserL = 22,
  FB_InnerBrowRaiserR = 23,
  FB_JawDrop = 24,
  FB_JawSidewaysLeft = 25,
  FB_JawSidewaysRight = 26,
  FB_JawThrust = 27,
  FB_LidTightenerL = 28,
  FB_LidTightenerR = 29,
  FB_LipCornerDepressorL = 30,
  FB_LipCornerDepressorR = 31,
  FB_LipCornerPullerL = 32,
  FB_LipCornerPullerR = 33,
  FB_LipFunnelerLb = 34,
  FB_LipFunnelerLt = 35,
  FB_LipFunnelerRb = 36,
  FB_LipFunnelerRt = 37,
  FB_LipPressorL = 38,
  FB_LipPressorR = 39,
  FB_LipPuckerL = 40,
  FB_LipPuckerR = 41,
  FB_LipStretcherL = 42,
  FB_LipStretcherR = 43,
  FB_LipSuckLb = 44,
  FB_LipSuckLt = 45,
  FB_LipSuckRb = 46,
  FB_LipSuckRt = 47,
  FB_LipTightenerL = 48,
  FB_LipTightenerR = 49,
  FB_LipsToward = 50,
  FB_LowerLipDepressorL = 51,
  FB_LowerLipDepressorR = 52,
  FB_MouthLeft = 53,
  FB_MouthRight = 54,
  FB_NoseWrinklerL = 55,
  FB_NoseWrinklerR = 56,
  FB_OuterBrowRaiserL = 57,
  FB_OuterBrowRaiserR = 58,
  FB_UpperLidRaiserL = 59,
  FB_UpperLidRaiserR = 60,
  FB_UpperLipRaiserL = 61,
  FB_UpperLipRaiserR = 62,
  FB_TongueTipInterdental = 63,
  FB_TongueTipAlveolar = 64,
  FB_TongueFrontDorsalPalate = 65,
  FB_TongueMidDorsalPalate = 66,
  FB_TongueBackDorsalVelar = 67,
  FB_TongueOut = 68,
  FB_TongueRetreat = 69,
};

// PICO wire-order shape indices (0..51), matching PICO Connect UDP 29765 / UnifiedPicoModule.
enum PicoWire : size_t {
  PICO_EyeLookDownL = 0,
  PICO_NoseSneerL = 1,
  PICO_EyeLookInL = 2,
  PICO_BrowInnerUp = 3,
  PICO_BrowDownR = 4,
  PICO_MouthClose = 5,
  PICO_MouthLowerDownR = 6,
  PICO_JawOpen = 7,
  PICO_MouthUpperUpR = 8,
  PICO_MouthShrugUpper = 9,
  PICO_MouthFunnel = 10,
  PICO_EyeLookInR = 11,
  PICO_EyeLookDownR = 12,
  PICO_NoseSneerR = 13,
  PICO_MouthRollUpper = 14,
  PICO_JawRight = 15,
  PICO_BrowDownL = 16,
  PICO_MouthShrugLower = 17,
  PICO_MouthRollLower = 18,
  PICO_MouthSmileL = 19,
  PICO_MouthPressL = 20,
  PICO_MouthSmileR = 21,
  PICO_MouthPressR = 22,
  PICO_MouthDimpleR = 23,
  PICO_MouthLeft = 24,
  PICO_JawForward = 25,
  PICO_EyeSquintL = 26,
  PICO_MouthFrownL = 27,
  PICO_EyeBlinkL = 28,
  PICO_CheekSquintL = 29,
  PICO_BrowOuterUpL = 30,
  PICO_EyeLookUpL = 31,
  PICO_JawLeft = 32,
  PICO_MouthStretchL = 33,
  PICO_MouthPucker = 34,
  PICO_EyeLookUpR = 35,
  PICO_BrowOuterUpR = 36,
  PICO_CheekSquintR = 37,
  PICO_EyeBlinkR = 38,
  PICO_MouthUpperUpL = 39,
  PICO_MouthFrownR = 40,
  PICO_EyeSquintR = 41,
  PICO_MouthStretchR = 42,
  PICO_CheekPuff = 43,
  PICO_EyeLookOutL = 44,
  PICO_EyeLookOutR = 45,
  PICO_EyeWideR = 46,
  PICO_EyeWideL = 47,
  PICO_MouthRight = 48,
  PICO_MouthDimpleL = 49,
  PICO_MouthLowerDownL = 50,
  PICO_TongueOut = 51,
};

// Standard Apple ARKit 52 blendshape indices (LiveLinkFace v6 / MeowFace / /xjb/arkit52).
enum Arkit52 : size_t {
  ARKIT_EyeBlinkL = 0,
  ARKIT_EyeLookDownL = 1,
  ARKIT_EyeLookInL = 2,
  ARKIT_EyeLookOutL = 3,
  ARKIT_EyeLookUpL = 4,
  ARKIT_EyeSquintL = 5,
  ARKIT_EyeWideL = 6,
  ARKIT_EyeBlinkR = 7,
  ARKIT_EyeLookDownR = 8,
  ARKIT_EyeLookInR = 9,
  ARKIT_EyeLookOutR = 10,
  ARKIT_EyeLookUpR = 11,
  ARKIT_EyeSquintR = 12,
  ARKIT_EyeWideR = 13,
  ARKIT_JawForward = 14,
  ARKIT_JawLeft = 15,
  ARKIT_JawRight = 16,
  ARKIT_JawOpen = 17,
  ARKIT_MouthClose = 18,
  ARKIT_MouthFunnel = 19,
  ARKIT_MouthPucker = 20,
  ARKIT_MouthLeft = 21,
  ARKIT_MouthRight = 22,
  ARKIT_MouthSmileL = 23,
  ARKIT_MouthSmileR = 24,
  ARKIT_MouthFrownL = 25,
  ARKIT_MouthFrownR = 26,
  ARKIT_MouthDimpleL = 27,
  ARKIT_MouthDimpleR = 28,
  ARKIT_MouthStretchL = 29,
  ARKIT_MouthStretchR = 30,
  ARKIT_MouthRollLower = 31,
  ARKIT_MouthRollUpper = 32,
  ARKIT_MouthShrugLower = 33,
  ARKIT_MouthShrugUpper = 34,
  ARKIT_MouthPressL = 35,
  ARKIT_MouthPressR = 36,
  ARKIT_MouthLowerDownL = 37,
  ARKIT_MouthLowerDownR = 38,
  ARKIT_MouthUpperUpL = 39,
  ARKIT_MouthUpperUpR = 40,
  ARKIT_BrowDownL = 41,
  ARKIT_BrowDownR = 42,
  ARKIT_BrowInnerUp = 43,
  ARKIT_BrowOuterUpL = 44,
  ARKIT_BrowOuterUpR = 45,
  ARKIT_CheekPuff = 46,
  ARKIT_CheekSquintL = 47,
  ARKIT_CheekSquintR = 48,
  ARKIT_NoseSneerL = 49,
  ARKIT_NoseSneerR = 50,
  ARKIT_TongueOut = 51,
};

int FindArkit52IndexByName(std::string_view rawName) {
  static const std::unordered_map<std::string, int> kMap = {
    {"eyeblinkleft", ARKIT_EyeBlinkL}, {"eyeblinkl", ARKIT_EyeBlinkL},
    {"eyelookdownleft", ARKIT_EyeLookDownL}, {"eyelookdownl", ARKIT_EyeLookDownL},
    {"eyelookinleft", ARKIT_EyeLookInL}, {"eyelookinl", ARKIT_EyeLookInL},
    {"eyelookoutleft", ARKIT_EyeLookOutL}, {"eyelookoutl", ARKIT_EyeLookOutL},
    {"eyelookupleft", ARKIT_EyeLookUpL}, {"eyelookupl", ARKIT_EyeLookUpL},
    {"eyesquintleft", ARKIT_EyeSquintL}, {"eyesquintl", ARKIT_EyeSquintL},
    {"eyewideleft", ARKIT_EyeWideL}, {"eyewidel", ARKIT_EyeWideL},
    {"eyeblinkright", ARKIT_EyeBlinkR}, {"eyeblinkr", ARKIT_EyeBlinkR},
    {"eyelookdownright", ARKIT_EyeLookDownR}, {"eyelookdownr", ARKIT_EyeLookDownR},
    {"eyelookinright", ARKIT_EyeLookInR}, {"eyelookinr", ARKIT_EyeLookInR},
    {"eyelookoutright", ARKIT_EyeLookOutR}, {"eyelookoutr", ARKIT_EyeLookOutR},
    {"eyelookupright", ARKIT_EyeLookUpR}, {"eyelookupr", ARKIT_EyeLookUpR},
    {"eyesquintright", ARKIT_EyeSquintR}, {"eyesquintr", ARKIT_EyeSquintR},
    {"eyewideright", ARKIT_EyeWideR}, {"eyewider", ARKIT_EyeWideR},
    {"jawforward", ARKIT_JawForward},
    {"jawleft", ARKIT_JawLeft},
    {"jawright", ARKIT_JawRight},
    {"jawopen", ARKIT_JawOpen},
    {"mouthclose", ARKIT_MouthClose}, {"mouthclosed", ARKIT_MouthClose},
    {"mouthfunnel", ARKIT_MouthFunnel},
    {"mouthpucker", ARKIT_MouthPucker},
    {"mouthleft", ARKIT_MouthLeft},
    {"mouthright", ARKIT_MouthRight},
    {"mouthsmileleft", ARKIT_MouthSmileL}, {"mouthsmilel", ARKIT_MouthSmileL},
    {"mouthsmileright", ARKIT_MouthSmileR}, {"mouthsmiler", ARKIT_MouthSmileR},
    {"mouthfrownleft", ARKIT_MouthFrownL}, {"mouthfrownl", ARKIT_MouthFrownL},
    {"mouthfrownright", ARKIT_MouthFrownR}, {"mouthfrownr", ARKIT_MouthFrownR},
    {"mouthdimpleleft", ARKIT_MouthDimpleL}, {"mouthdimplel", ARKIT_MouthDimpleL},
    {"mouthdimpleright", ARKIT_MouthDimpleR}, {"mouthdimpler", ARKIT_MouthDimpleR},
    {"mouthstretchleft", ARKIT_MouthStretchL}, {"mouthstretchl", ARKIT_MouthStretchL},
    {"mouthstretchright", ARKIT_MouthStretchR}, {"mouthstretchr", ARKIT_MouthStretchR},
    {"mouthrolllower", ARKIT_MouthRollLower},
    {"mouthrollupper", ARKIT_MouthRollUpper},
    {"mouthshruglower", ARKIT_MouthShrugLower},
    {"mouthshrugupper", ARKIT_MouthShrugUpper},
    {"mouthpressleft", ARKIT_MouthPressL}, {"mouthpressl", ARKIT_MouthPressL},
    {"mouthpressright", ARKIT_MouthPressR}, {"mouthpressr", ARKIT_MouthPressR},
    {"mouthlowerdownleft", ARKIT_MouthLowerDownL}, {"mouthlowerdownl", ARKIT_MouthLowerDownL},
    {"mouthlowerdownright", ARKIT_MouthLowerDownR}, {"mouthlowerdownr", ARKIT_MouthLowerDownR},
    {"mouthupperupleft", ARKIT_MouthUpperUpL}, {"mouthupperupl", ARKIT_MouthUpperUpL},
    {"mouthupperupright", ARKIT_MouthUpperUpR}, {"mouthupperupr", ARKIT_MouthUpperUpR},
    {"browdownleft", ARKIT_BrowDownL}, {"browdownl", ARKIT_BrowDownL},
    {"browdownright", ARKIT_BrowDownR}, {"browdownr", ARKIT_BrowDownR},
    {"browinnerup", ARKIT_BrowInnerUp},
    {"browouterupleft", ARKIT_BrowOuterUpL}, {"browouterupl", ARKIT_BrowOuterUpL},
    {"browouterupright", ARKIT_BrowOuterUpR}, {"browouterupr", ARKIT_BrowOuterUpR},
    {"cheekpuff", ARKIT_CheekPuff},
    {"cheeksquintleft", ARKIT_CheekSquintL}, {"cheeksquintl", ARKIT_CheekSquintL},
    {"cheeksquintright", ARKIT_CheekSquintR}, {"cheeksquintr", ARKIT_CheekSquintR},
    {"nosesneerleft", ARKIT_NoseSneerL}, {"nosesneerl", ARKIT_NoseSneerL},
    {"nosesneerright", ARKIT_NoseSneerR}, {"nosesneerr", ARKIT_NoseSneerR},
    {"tongueout", ARKIT_TongueOut},
  };
  const std::string key = NormalizeParamKey(rawName);
  if (auto it = kMap.find(key); it != kMap.end()) return it->second;
  return -1;
}

int FindFb2IndexByName(std::string_view name) {
  static const std::unordered_map<std::string_view, int> kMap = {
    {"BrowLowererL", FB_BrowLowererL}, {"BrowLowererR", FB_BrowLowererR},
    {"CheekPuffL", FB_CheekPuffL}, {"CheekPuffR", FB_CheekPuffR},
    {"CheekRaiserL", FB_CheekRaiserL}, {"CheekRaiserR", FB_CheekRaiserR},
    {"CheekSuckL", FB_CheekSuckL}, {"CheekSuckR", FB_CheekSuckR},
    {"ChinRaiserB", FB_ChinRaiserB}, {"ChinRaiserT", FB_ChinRaiserT},
    {"DimplerL", FB_DimplerL}, {"DimplerR", FB_DimplerR},
    {"EyesClosedL", FB_EyesClosedL}, {"EyesClosedR", FB_EyesClosedR},
    {"EyesLookDownL", FB_EyesLookDownL}, {"EyesLookDownR", FB_EyesLookDownR},
    {"EyesLookLeftL", FB_EyesLookLeftL}, {"EyesLookLeftR", FB_EyesLookLeftR},
    {"EyesLookRightL", FB_EyesLookRightL}, {"EyesLookRightR", FB_EyesLookRightR},
    {"EyesLookUpL", FB_EyesLookUpL}, {"EyesLookUpR", FB_EyesLookUpR},
    {"InnerBrowRaiserL", FB_InnerBrowRaiserL}, {"InnerBrowRaiserR", FB_InnerBrowRaiserR},
    {"JawDrop", FB_JawDrop}, {"JawSidewaysLeft", FB_JawSidewaysLeft},
    {"JawSidewaysRight", FB_JawSidewaysRight}, {"JawThrust", FB_JawThrust},
    {"LidTightenerL", FB_LidTightenerL}, {"LidTightenerR", FB_LidTightenerR},
    {"LipCornerDepressorL", FB_LipCornerDepressorL}, {"LipCornerDepressorR", FB_LipCornerDepressorR},
    {"LipCornerPullerL", FB_LipCornerPullerL}, {"LipCornerPullerR", FB_LipCornerPullerR},
    {"LipFunnelerLb", FB_LipFunnelerLb}, {"LipFunnelerLt", FB_LipFunnelerLt},
    {"LipFunnelerRb", FB_LipFunnelerRb}, {"LipFunnelerRt", FB_LipFunnelerRt},
    {"LipPressorL", FB_LipPressorL}, {"LipPressorR", FB_LipPressorR},
    {"LipPuckerL", FB_LipPuckerL}, {"LipPuckerR", FB_LipPuckerR},
    {"LipStretcherL", FB_LipStretcherL}, {"LipStretcherR", FB_LipStretcherR},
    {"LipSuckLb", FB_LipSuckLb}, {"LipSuckLt", FB_LipSuckLt},
    {"LipSuckRb", FB_LipSuckRb}, {"LipSuckRt", FB_LipSuckRt},
    {"LipTightenerL", FB_LipTightenerL}, {"LipTightenerR", FB_LipTightenerR},
    {"LipsToward", FB_LipsToward},
    {"LowerLipDepressorL", FB_LowerLipDepressorL}, {"LowerLipDepressorR", FB_LowerLipDepressorR},
    {"MouthLeft", FB_MouthLeft}, {"MouthRight", FB_MouthRight},
    {"NoseWrinklerL", FB_NoseWrinklerL}, {"NoseWrinklerR", FB_NoseWrinklerR},
    {"OuterBrowRaiserL", FB_OuterBrowRaiserL}, {"OuterBrowRaiserR", FB_OuterBrowRaiserR},
    {"UpperLidRaiserL", FB_UpperLidRaiserL}, {"UpperLidRaiserR", FB_UpperLidRaiserR},
    {"UpperLipRaiserL", FB_UpperLipRaiserL}, {"UpperLipRaiserR", FB_UpperLipRaiserR},
    {"TongueTipInterdental", FB_TongueTipInterdental}, {"TongueTipAlveolar", FB_TongueTipAlveolar},
    {"TongueFrontDorsalPalate", FB_TongueFrontDorsalPalate},
    {"TongueMidDorsalPalate", FB_TongueMidDorsalPalate},
    {"TongueBackDorsalVelar", FB_TongueBackDorsalVelar},
    {"TongueOut", FB_TongueOut}, {"TongueRetreat", FB_TongueRetreat},
  };
  if (auto it = kMap.find(name); it != kMap.end()) return it->second;
  // Also accept numeric string "0".."69"
  if (!name.empty() && name.size() <= 2) {
    int idx = 0;
    for (char c : name) {
      if (c < '0' || c > '9') return -1;
      idx = idx * 10 + (c - '0');
    }
    if (idx >= 0 && idx < 70) return idx;
  }
  return -1;
}

inline float& At(std::array<float, kUeCount>& arr, UeParam p) {
  return arr[static_cast<size_t>(p)];
}

inline float Get(const std::array<float, kUeCount>& arr, UeParam p) {
  return arr[static_cast<size_t>(p)];
}

bool RegionEnabled(const FaceTuningParams& t, UeRegion r) {
  switch (r) {
    case UeRegion::EyeGaze: return t.regionEyeGaze;
    case UeRegion::EyeLid: return t.regionEyeLid;
    case UeRegion::Brow: return t.regionBrow;
    case UeRegion::Cheek: return t.regionCheek;
    case UeRegion::Mouth: return t.regionMouth;
    case UeRegion::Tongue: return t.regionTongue;
  }
  return true;
}

// Writes an incoming OSC / Babble / ETVR parameter into a UE state vector and fans out
// bilateral or derived channels into their underlying primary channels so FinalizeDerivedUeParams preserves them.
void SetUeParamFromInput(std::array<float, kUeCount>& ue, UeParam p, float v) {
  At(ue, p) = v;
  switch (p) {
    case UeParam::EyeX:
      At(ue, UeParam::EyeLeftX) = v;
      At(ue, UeParam::EyeRightX) = v;
      break;
    case UeParam::EyeY:
      At(ue, UeParam::EyeLeftY) = v;
      At(ue, UeParam::EyeRightY) = v;
      break;
    case UeParam::EyeClosed:
      At(ue, UeParam::EyeOpennessLeft) = ClampF(1.0f - v, 0.0f, 1.0f);
      At(ue, UeParam::EyeOpennessRight) = ClampF(1.0f - v, 0.0f, 1.0f);
      break;
    case UeParam::EyeClosedLeft:
      At(ue, UeParam::EyeOpennessLeft) = ClampF(1.0f - v, 0.0f, 1.0f);
      break;
    case UeParam::EyeClosedRight:
      At(ue, UeParam::EyeOpennessRight) = ClampF(1.0f - v, 0.0f, 1.0f);
      break;
    case UeParam::EyeOpenness:
    case UeParam::EyeLid:
    case UeParam::EyeLidExpanded:
    case UeParam::EyeLidExpandedSqueeze:
      At(ue, UeParam::EyeOpennessLeft) = ClampF(v, 0.0f, 1.0f);
      At(ue, UeParam::EyeOpennessRight) = ClampF(v, 0.0f, 1.0f);
      break;
    case UeParam::EyeLidLeft:
    case UeParam::EyeLidExpandedLeft:
    case UeParam::EyeLidExpandedSqueezeLeft:
      At(ue, UeParam::EyeOpennessLeft) = ClampF(v, 0.0f, 1.0f);
      break;
    case UeParam::EyeLidRight:
    case UeParam::EyeLidExpandedRight:
    case UeParam::EyeLidExpandedSqueezeRight:
      At(ue, UeParam::EyeOpennessRight) = ClampF(v, 0.0f, 1.0f);
      break;
    case UeParam::EyeWide:
      At(ue, UeParam::EyeWideLeft) = v;
      At(ue, UeParam::EyeWideRight) = v;
      break;
    case UeParam::EyeSquint:
      At(ue, UeParam::EyeSquintLeft) = v;
      At(ue, UeParam::EyeSquintRight) = v;
      break;
    case UeParam::BrowDown:
      At(ue, UeParam::BrowPinchLeft) = v;
      At(ue, UeParam::BrowLowererLeft) = v;
      At(ue, UeParam::BrowPinchRight) = v;
      At(ue, UeParam::BrowLowererRight) = v;
      break;
    case UeParam::BrowDownLeft:
      At(ue, UeParam::BrowPinchLeft) = v;
      At(ue, UeParam::BrowLowererLeft) = v;
      break;
    case UeParam::BrowDownRight:
      At(ue, UeParam::BrowPinchRight) = v;
      At(ue, UeParam::BrowLowererRight) = v;
      break;
    case UeParam::BrowInnerUp:
      At(ue, UeParam::BrowInnerUpLeft) = v;
      At(ue, UeParam::BrowInnerUpRight) = v;
      break;
    case UeParam::BrowOuterUp:
      At(ue, UeParam::BrowOuterUpLeft) = v;
      At(ue, UeParam::BrowOuterUpRight) = v;
      break;
    case UeParam::NoseSneer:
      At(ue, UeParam::NoseSneerLeft) = v;
      At(ue, UeParam::NoseSneerRight) = v;
      break;
    case UeParam::CheekSquint:
      At(ue, UeParam::CheekSquintLeft) = v;
      At(ue, UeParam::CheekSquintRight) = v;
      break;
    case UeParam::CheekPuff:
      At(ue, UeParam::CheekPuffLeft) = v;
      At(ue, UeParam::CheekPuffRight) = v;
      break;
    case UeParam::CheekSuck:
      At(ue, UeParam::CheekSuckLeft) = v;
      At(ue, UeParam::CheekSuckRight) = v;
      break;
    case UeParam::JawX:
      At(ue, UeParam::JawRight) = std::max(0.0f, v);
      At(ue, UeParam::JawLeft) = std::max(0.0f, -v);
      break;
    case UeParam::JawZ:
      At(ue, UeParam::JawForward) = std::max(0.0f, v);
      break;
    case UeParam::LipSuckUpper:
      At(ue, UeParam::LipSuckUpperLeft) = v;
      At(ue, UeParam::LipSuckUpperRight) = v;
      break;
    case UeParam::LipSuckLower:
      At(ue, UeParam::LipSuckLowerLeft) = v;
      At(ue, UeParam::LipSuckLowerRight) = v;
      break;
    case UeParam::LipFunnel:
      At(ue, UeParam::LipFunnelUpperLeft) = v;
      At(ue, UeParam::LipFunnelUpperRight) = v;
      At(ue, UeParam::LipFunnelLowerLeft) = v;
      At(ue, UeParam::LipFunnelLowerRight) = v;
      break;
    case UeParam::LipFunnelUpper:
      At(ue, UeParam::LipFunnelUpperLeft) = v;
      At(ue, UeParam::LipFunnelUpperRight) = v;
      break;
    case UeParam::LipFunnelLower:
      At(ue, UeParam::LipFunnelLowerLeft) = v;
      At(ue, UeParam::LipFunnelLowerRight) = v;
      break;
    case UeParam::LipPucker:
      At(ue, UeParam::LipPuckerUpperLeft) = v;
      At(ue, UeParam::LipPuckerUpperRight) = v;
      At(ue, UeParam::LipPuckerLowerLeft) = v;
      At(ue, UeParam::LipPuckerLowerRight) = v;
      break;
    case UeParam::MouthUpperUp:
      At(ue, UeParam::MouthUpperUpLeft) = v;
      At(ue, UeParam::MouthUpperUpRight) = v;
      At(ue, UeParam::MouthUpperDeepenLeft) = v;
      At(ue, UeParam::MouthUpperDeepenRight) = v;
      break;
    case UeParam::MouthLowerDown:
      At(ue, UeParam::MouthLowerDownLeft) = v;
      At(ue, UeParam::MouthLowerDownRight) = v;
      break;
    case UeParam::MouthUpperUpLeft:
      At(ue, UeParam::MouthUpperDeepenLeft) = v;
      break;
    case UeParam::MouthUpperUpRight:
      At(ue, UeParam::MouthUpperDeepenRight) = v;
      break;
    case UeParam::MouthUpperLeft:
      At(ue, UeParam::MouthLowerLeft) = v;
      break;
    case UeParam::MouthUpperRight:
      At(ue, UeParam::MouthLowerRight) = v;
      break;
    case UeParam::MouthX:
      At(ue, UeParam::MouthUpperRight) = std::max(0.0f, v);
      At(ue, UeParam::MouthLowerRight) = std::max(0.0f, v);
      At(ue, UeParam::MouthUpperLeft) = std::max(0.0f, -v);
      At(ue, UeParam::MouthLowerLeft) = std::max(0.0f, -v);
      break;
    case UeParam::MouthCornerPullLeft:
      At(ue, UeParam::MouthCornerSlantLeft) = v;
      break;
    case UeParam::MouthCornerPullRight:
      At(ue, UeParam::MouthCornerSlantRight) = v;
      break;
    case UeParam::MouthSmile:
      At(ue, UeParam::MouthCornerPullLeft) = v;
      At(ue, UeParam::MouthCornerPullRight) = v;
      At(ue, UeParam::MouthCornerSlantLeft) = v;
      At(ue, UeParam::MouthCornerSlantRight) = v;
      break;
    case UeParam::MouthFrown:
      At(ue, UeParam::MouthFrownLeft) = v;
      At(ue, UeParam::MouthFrownRight) = v;
      break;
    case UeParam::MouthStretch:
      At(ue, UeParam::MouthStretchLeft) = v;
      At(ue, UeParam::MouthStretchRight) = v;
      break;
    case UeParam::MouthDimple:
      At(ue, UeParam::MouthDimpleLeft) = v;
      At(ue, UeParam::MouthDimpleRight) = v;
      break;
    case UeParam::MouthPress:
      At(ue, UeParam::MouthPressLeft) = v;
      At(ue, UeParam::MouthPressRight) = v;
      break;
    case UeParam::MouthTightener:
      At(ue, UeParam::MouthTightenerLeft) = v;
      At(ue, UeParam::MouthTightenerRight) = v;
      break;
    default:
      break;
  }
}

struct SourcePlan {
  std::string effEye;
  std::string effFace;
  bool wantVd = false;
  bool wantSl = false;
  bool wantPico = false;
  bool wantPicoNative = false;
  bool wantMobile = false;
  bool wantBabble = false;
  bool wantOsc = false;
};

SourcePlan ResolveSourcePlan(const FaceTrackingConfig& cfg) {
  SourcePlan p{};
  if (cfg.eyeSource != "auto") {
    p.effEye = cfg.eyeSource;
  } else if (cfg.sourceMode == "auto" || cfg.sourceMode == "diy") {
    p.effEye = "auto";
  } else {
    p.effEye = cfg.sourceMode;
  }

  if (cfg.faceSource != "auto") {
    p.effFace = cfg.faceSource;
  } else if (cfg.sourceMode == "auto" || cfg.sourceMode == "diy") {
    p.effFace = "auto";
  } else if (cfg.sourceMode == "pico_space_pro") {
    // Pico Space Pro uses native 3D SDK eye tracking + UDP 29765 face blendshapes.
    p.effFace = "pico";
  } else {
    p.effFace = cfg.sourceMode;
  }

  auto need = [&](const char* tag) {
    return p.effEye == "auto" || p.effFace == "auto" || p.effEye == tag || p.effFace == tag;
  };
  p.wantVd = need("vd");
  p.wantSl = need("steamlink");
  // Strictly explicit opt-in only: never enabled in "auto" mode.
  p.wantPicoNative = (p.effEye == "pico_space_pro");
  p.wantPico = need("pico") || p.wantPicoNative;
  p.wantMobile = need("mobile");
  p.wantBabble = (p.effFace == "auto" || p.effFace == "babble");
  p.wantOsc = need("osc") || p.effEye == "etvr";
  return p;
}

}  // namespace

// ==================== OneEuroFilter1D ====================

void OneEuroFilter1D::Reset() {
  initialized_ = false;
  xPrev_ = 0.0f;
  dxPrev_ = 0.0f;
}

float OneEuroFilter1D::Filter(float x, double dtSec, float minCutoff, float beta, float dCutoff) {
  if (!std::isfinite(x)) return xPrev_;
  if (!initialized_ || dtSec <= 1e-6) {
    initialized_ = true;
    xPrev_ = x;
    dxPrev_ = 0.0f;
    return x;
  }
  const float dt = static_cast<float>(std::clamp(dtSec, 0.001, 0.2));
  auto alpha = [&](float cutoff) -> float {
    const float tau = 1.0f / (2.0f * kPi * std::max(0.01f, cutoff));
    return 1.0f / (1.0f + tau / dt);
  };
  const float dx = (x - xPrev_) / dt;
  const float ad = alpha(dCutoff);
  const float edx = ad * dx + (1.0f - ad) * dxPrev_;
  const float cutoff = std::max(0.05f, minCutoff + beta * std::fabs(edx));
  const float a = alpha(cutoff);
  const float xHat = a * x + (1.0f - a) * xPrev_;
  xPrev_ = xHat;
  dxPrev_ = edx;
  return xHat;
}

// ==================== Math & Mappers ====================

void VdQuaternionToGaze(const VdQuaternion& q, float* outGazeX, float* outGazeY) {
  const float mag = std::sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (!std::isfinite(mag) || mag < 1e-6f) {
    if (outGazeX) *outGazeX = 0.0f;
    if (outGazeY) *outGazeY = 0.0f;
    return;
  }
  const float xm = q.x / mag;
  const float ym = q.y / mag;
  const float zm = q.z / mag;
  const float wm = q.w / mag;

  // Matches VirtualDesktop.VRCFaceTracking Quaternion.Cartesian()
  const float sinH = ClampF(2.0f * (xm * zm - wm * ym), -1.0f, 1.0f);
  const float horiz = std::asin(sinH);
  const float vert = std::atan2(
      2.0f * (ym * zm + wm * xm),
      wm * wm - xm * xm - ym * ym + zm * zm);

  // Normalize radians (~0.785 rad = 45 deg -> 1.0) into [-1, 1]
  if (outGazeX) *outGazeX = ClampF(horiz / (kPi * 0.25f), -1.0f, 1.0f);
  if (outGazeY) *outGazeY = ClampF(vert / (kPi * 0.25f), -1.0f, 1.0f);
}

void FinalizeDerivedUeParams(std::array<float, kUeCount>& out) {
  // Combined gaze
  At(out, UeParam::EyeX) = ClampF(0.5f * (Get(out, UeParam::EyeLeftX) + Get(out, UeParam::EyeRightX)), -1.0f, 1.0f);
  At(out, UeParam::EyeY) = ClampF(0.5f * (Get(out, UeParam::EyeLeftY) + Get(out, UeParam::EyeRightY)), -1.0f, 1.0f);

  // Eyelids & VRCFT v2 expanded / squeeze combos
  const float openL = ClampF(Get(out, UeParam::EyeOpennessLeft), 0.0f, 1.0f);
  const float openR = ClampF(Get(out, UeParam::EyeOpennessRight), 0.0f, 1.0f);
  const float wideL = ClampF(Get(out, UeParam::EyeWideLeft), 0.0f, 1.0f);
  const float wideR = ClampF(Get(out, UeParam::EyeWideRight), 0.0f, 1.0f);
  const float squintL = ClampF(Get(out, UeParam::EyeSquintLeft), 0.0f, 1.0f);
  const float squintR = ClampF(Get(out, UeParam::EyeSquintRight), 0.0f, 1.0f);

  At(out, UeParam::EyeClosedLeft) = 1.0f - openL;
  At(out, UeParam::EyeClosedRight) = 1.0f - openR;
  At(out, UeParam::EyeLidLeft) = openL;
  At(out, UeParam::EyeLidRight) = openR;

  auto smoothStep = [](float e0, float e1, float x) -> float {
    if (e1 <= e0) return x >= e1 ? 1.0f : 0.0f;
    const float t = ClampF((x - e0) / (e1 - e0), 0.0f, 1.0f);
    return t * t * (3.0f - 2.0f * t);
  };

  const float expL = ClampF(openL * 0.8f + smoothStep(0.45f, 0.65f, openL) * wideL * 0.2f * openL, 0.0f, 1.0f);
  const float expR = ClampF(openR * 0.8f + smoothStep(0.45f, 0.65f, openR) * wideR * 0.2f * openR, 0.0f, 1.0f);
  At(out, UeParam::EyeLidExpandedLeft) = expL;
  At(out, UeParam::EyeLidExpandedRight) = expR;

  // Smooth EyeLidExpandedSqueeze transition near full closure (eliminates discontinuous cliff at open=0.08).
  const float sqBlendL = smoothStep(0.82f, 0.96f, 1.0f - openL);
  const float sqBlendR = smoothStep(0.82f, 0.96f, 1.0f - openR);
  At(out, UeParam::EyeLidExpandedSqueezeLeft) =
      ClampF(expL + ((-squintL) - expL) * sqBlendL, -1.0f, 1.0f);
  At(out, UeParam::EyeLidExpandedSqueezeRight) =
      ClampF(expR + ((-squintR) - expR) * sqBlendR, -1.0f, 1.0f);

  // Brows
  const float browDownL = ClampF(0.5f * (Get(out, UeParam::BrowPinchLeft) + Get(out, UeParam::BrowLowererLeft)), 0.0f, 1.0f);
  const float browDownR = ClampF(0.5f * (Get(out, UeParam::BrowPinchRight) + Get(out, UeParam::BrowLowererRight)), 0.0f, 1.0f);
  At(out, UeParam::BrowDownLeft) = browDownL;
  At(out, UeParam::BrowDownRight) = browDownR;
  At(out, UeParam::BrowExpressionLeft) = ClampF(
      std::max(Get(out, UeParam::BrowInnerUpLeft), Get(out, UeParam::BrowOuterUpLeft)) - browDownL,
      -1.0f, 1.0f);
  At(out, UeParam::BrowExpressionRight) = ClampF(
      std::max(Get(out, UeParam::BrowInnerUpRight), Get(out, UeParam::BrowOuterUpRight)) - browDownR,
      -1.0f, 1.0f);

  // Cheeks
  At(out, UeParam::CheekPuffSuckLeft) = ClampF(Get(out, UeParam::CheekPuffLeft) - Get(out, UeParam::CheekSuckLeft), -1.0f, 1.0f);
  At(out, UeParam::CheekPuffSuckRight) = ClampF(Get(out, UeParam::CheekPuffRight) - Get(out, UeParam::CheekSuckRight), -1.0f, 1.0f);

  // Jaw
  At(out, UeParam::JawX) = ClampF(Get(out, UeParam::JawRight) - Get(out, UeParam::JawLeft), -1.0f, 1.0f);
  At(out, UeParam::JawZ) = ClampF(Get(out, UeParam::JawForward), -1.0f, 1.0f);
  At(out, UeParam::JawOpenApe) = ClampF(Get(out, UeParam::JawOpen) * Get(out, UeParam::MouthClosed), 0.0f, 1.0f);

  // Lips & Mouth
  At(out, UeParam::LipSuckUpper) = 0.5f * (Get(out, UeParam::LipSuckUpperLeft) + Get(out, UeParam::LipSuckUpperRight));
  At(out, UeParam::LipSuckLower) = 0.5f * (Get(out, UeParam::LipSuckLowerLeft) + Get(out, UeParam::LipSuckLowerRight));
  At(out, UeParam::LipFunnelUpper) = 0.5f * (Get(out, UeParam::LipFunnelUpperLeft) + Get(out, UeParam::LipFunnelUpperRight));
  At(out, UeParam::LipFunnelLower) = 0.5f * (Get(out, UeParam::LipFunnelLowerLeft) + Get(out, UeParam::LipFunnelLowerRight));
  At(out, UeParam::LipPucker) = 0.25f * (
      Get(out, UeParam::LipPuckerUpperLeft) + Get(out, UeParam::LipPuckerUpperRight) +
      Get(out, UeParam::LipPuckerLowerLeft) + Get(out, UeParam::LipPuckerLowerRight));

  At(out, UeParam::MouthUpperUp) = 0.5f * (Get(out, UeParam::MouthUpperUpLeft) + Get(out, UeParam::MouthUpperUpRight));
  At(out, UeParam::MouthLowerDown) = 0.5f * (Get(out, UeParam::MouthLowerDownLeft) + Get(out, UeParam::MouthLowerDownRight));

  At(out, UeParam::MouthUpperX) = ClampF(Get(out, UeParam::MouthUpperRight) - Get(out, UeParam::MouthUpperLeft), -1.0f, 1.0f);
  At(out, UeParam::MouthLowerX) = ClampF(Get(out, UeParam::MouthLowerRight) - Get(out, UeParam::MouthLowerLeft), -1.0f, 1.0f);
  At(out, UeParam::MouthX) = ClampF(0.5f * (Get(out, UeParam::MouthUpperX) + Get(out, UeParam::MouthLowerX)), -1.0f, 1.0f);

  const float smileL = Get(out, UeParam::MouthCornerPullLeft);
  const float smileR = Get(out, UeParam::MouthCornerPullRight);
  const float frownL = Get(out, UeParam::MouthFrownLeft);
  const float frownR = Get(out, UeParam::MouthFrownRight);
  At(out, UeParam::SmileFrownLeft) = ClampF(smileL - frownL, -1.0f, 1.0f);
  At(out, UeParam::SmileFrownRight) = ClampF(smileR - frownR, -1.0f, 1.0f);
  At(out, UeParam::SmileSadLeft) = ClampF(smileL - std::max(frownL, Get(out, UeParam::MouthStretchLeft)), -1.0f, 1.0f);
  At(out, UeParam::SmileSadRight) = ClampF(smileR - std::max(frownR, Get(out, UeParam::MouthStretchRight)), -1.0f, 1.0f);

  // Combined / bilateral channels (VRCFT v2/v1 & Booth/community avatars)
  At(out, UeParam::EyeClosed) = 0.5f * (Get(out, UeParam::EyeClosedLeft) + Get(out, UeParam::EyeClosedRight));
  At(out, UeParam::EyeOpenness) = 0.5f * (openL + openR);
  At(out, UeParam::EyeWide) = 0.5f * (wideL + wideR);
  At(out, UeParam::EyeSquint) = 0.5f * (squintL + squintR);
  At(out, UeParam::EyeLid) = 0.5f * (Get(out, UeParam::EyeLidLeft) + Get(out, UeParam::EyeLidRight));
  At(out, UeParam::EyeLidExpanded) = 0.5f * (expL + expR);
  At(out, UeParam::EyeLidExpandedSqueeze) =
      0.5f * (Get(out, UeParam::EyeLidExpandedSqueezeLeft) + Get(out, UeParam::EyeLidExpandedSqueezeRight));
  At(out, UeParam::BrowDown) = 0.5f * (browDownL + browDownR);
  At(out, UeParam::BrowInnerUp) = 0.5f * (Get(out, UeParam::BrowInnerUpLeft) + Get(out, UeParam::BrowInnerUpRight));
  At(out, UeParam::BrowOuterUp) = 0.5f * (Get(out, UeParam::BrowOuterUpLeft) + Get(out, UeParam::BrowOuterUpRight));
  At(out, UeParam::BrowExpression) = 0.5f * (Get(out, UeParam::BrowExpressionLeft) + Get(out, UeParam::BrowExpressionRight));
  At(out, UeParam::NoseSneer) = 0.5f * (Get(out, UeParam::NoseSneerLeft) + Get(out, UeParam::NoseSneerRight));
  At(out, UeParam::CheekSquint) = 0.5f * (Get(out, UeParam::CheekSquintLeft) + Get(out, UeParam::CheekSquintRight));
  At(out, UeParam::CheekPuff) = 0.5f * (Get(out, UeParam::CheekPuffLeft) + Get(out, UeParam::CheekPuffRight));
  At(out, UeParam::CheekSuck) = 0.5f * (Get(out, UeParam::CheekSuckLeft) + Get(out, UeParam::CheekSuckRight));
  At(out, UeParam::CheekPuffSuck) = 0.5f * (Get(out, UeParam::CheekPuffSuckLeft) + Get(out, UeParam::CheekPuffSuckRight));
  At(out, UeParam::SmileFrown) = 0.5f * (Get(out, UeParam::SmileFrownLeft) + Get(out, UeParam::SmileFrownRight));
  At(out, UeParam::SmileSad) = 0.5f * (Get(out, UeParam::SmileSadLeft) + Get(out, UeParam::SmileSadRight));
  At(out, UeParam::MouthSmile) = 0.5f * (smileL + smileR);
  At(out, UeParam::MouthFrown) = 0.5f * (frownL + frownR);
  At(out, UeParam::MouthStretch) = 0.5f * (Get(out, UeParam::MouthStretchLeft) + Get(out, UeParam::MouthStretchRight));
  At(out, UeParam::MouthDimple) = 0.5f * (Get(out, UeParam::MouthDimpleLeft) + Get(out, UeParam::MouthDimpleRight));
  At(out, UeParam::MouthPress) = 0.5f * (Get(out, UeParam::MouthPressLeft) + Get(out, UeParam::MouthPressRight));
  At(out, UeParam::MouthTightener) = 0.5f * (Get(out, UeParam::MouthTightenerLeft) + Get(out, UeParam::MouthTightenerRight));
  At(out, UeParam::LipFunnel) = 0.5f * (Get(out, UeParam::LipFunnelUpper) + Get(out, UeParam::LipFunnelLower));
}

void MapFbFace2ToUe(
    const float fb[70],
    uint8_t faceFlags,
    const EyeGazePair& eye,
    std::array<float, kUeCount>& out) {
  out.fill(0.0f);
  auto w = [&](size_t idx) -> float { return Sanitize(fb[idx], 0.0f, 1.0f); };

  // Eye gaze: prefer direct quaternion/point gaze, fallback to FB EyesLook* blendshapes
  if (eye.leftValid) {
    At(out, UeParam::EyeLeftX) = Sanitize(eye.leftX, -1.0f, 1.0f);
    At(out, UeParam::EyeLeftY) = Sanitize(eye.leftY, -1.0f, 1.0f);
  } else {
    At(out, UeParam::EyeLeftX) = ClampF(w(FB_EyesLookRightL) - w(FB_EyesLookLeftL), -1.0f, 1.0f);
    At(out, UeParam::EyeLeftY) = ClampF(w(FB_EyesLookUpL) - w(FB_EyesLookDownL), -1.0f, 1.0f);
  }
  if (eye.rightValid) {
    At(out, UeParam::EyeRightX) = Sanitize(eye.rightX, -1.0f, 1.0f);
    At(out, UeParam::EyeRightY) = Sanitize(eye.rightY, -1.0f, 1.0f);
  } else if (eye.leftValid) {
    At(out, UeParam::EyeRightX) = Get(out, UeParam::EyeLeftX);
    At(out, UeParam::EyeRightY) = Get(out, UeParam::EyeLeftY);
  } else {
    At(out, UeParam::EyeRightX) = ClampF(w(FB_EyesLookRightR) - w(FB_EyesLookLeftR), -1.0f, 1.0f);
    At(out, UeParam::EyeRightY) = ClampF(w(FB_EyesLookUpR) - w(FB_EyesLookDownR), -1.0f, 1.0f);
  }

  // Eyelid openness (matches QuestProOpenXR / VD formula: closed + closed * tightener)
  if (eye.hasOpenness) {
    At(out, UeParam::EyeOpennessLeft) = Sanitize(eye.leftOpen);
    At(out, UeParam::EyeOpennessRight) = Sanitize(eye.rightOpen);
  } else {
    const float clL = w(FB_EyesClosedL);
    const float clR = w(FB_EyesClosedR);
    At(out, UeParam::EyeOpennessLeft) = 1.0f - ClampF(clL + clL * w(FB_LidTightenerL), 0.0f, 1.0f);
    At(out, UeParam::EyeOpennessRight) = 1.0f - ClampF(clR + clR * w(FB_LidTightenerR), 0.0f, 1.0f);
  }
  At(out, UeParam::EyeWideLeft) = w(FB_UpperLidRaiserL);
  At(out, UeParam::EyeWideRight) = w(FB_UpperLidRaiserR);
  At(out, UeParam::EyeSquintLeft) = w(FB_LidTightenerL);
  At(out, UeParam::EyeSquintRight) = w(FB_LidTightenerR);
  At(out, UeParam::EyeDilation) = 0.5f;

  // Brows
  At(out, UeParam::BrowInnerUpLeft) = w(FB_InnerBrowRaiserL);
  At(out, UeParam::BrowInnerUpRight) = w(FB_InnerBrowRaiserR);
  At(out, UeParam::BrowOuterUpLeft) = w(FB_OuterBrowRaiserL);
  At(out, UeParam::BrowOuterUpRight) = w(FB_OuterBrowRaiserR);
  At(out, UeParam::BrowPinchLeft) = w(FB_BrowLowererL);
  At(out, UeParam::BrowLowererLeft) = w(FB_BrowLowererL);
  At(out, UeParam::BrowPinchRight) = w(FB_BrowLowererR);
  At(out, UeParam::BrowLowererRight) = w(FB_BrowLowererR);

  // Cheeks & Nose
  At(out, UeParam::CheekPuffLeft) = w(FB_CheekPuffL);
  At(out, UeParam::CheekPuffRight) = w(FB_CheekPuffR);
  At(out, UeParam::CheekSuckLeft) = w(FB_CheekSuckL);
  At(out, UeParam::CheekSuckRight) = w(FB_CheekSuckR);
  At(out, UeParam::CheekSquintLeft) = w(FB_CheekRaiserL);
  At(out, UeParam::CheekSquintRight) = w(FB_CheekRaiserR);
  At(out, UeParam::NoseSneerLeft) = w(FB_NoseWrinklerL);
  At(out, UeParam::NoseSneerRight) = w(FB_NoseWrinklerR);

  // Jaw
  At(out, UeParam::JawOpen) = w(FB_JawDrop);
  At(out, UeParam::JawLeft) = w(FB_JawSidewaysLeft);
  At(out, UeParam::JawRight) = w(FB_JawSidewaysRight);
  At(out, UeParam::JawForward) = w(FB_JawThrust);
  At(out, UeParam::MouthClosed) = w(FB_LipsToward);

  // Mouth & Lips (including QuestPro / VD compensation formulas)
  At(out, UeParam::MouthUpperLeft) = w(FB_MouthLeft);
  At(out, UeParam::MouthLowerLeft) = w(FB_MouthLeft);
  At(out, UeParam::MouthUpperRight) = w(FB_MouthRight);
  At(out, UeParam::MouthLowerRight) = w(FB_MouthRight);

  At(out, UeParam::MouthCornerPullLeft) = w(FB_LipCornerPullerL);
  At(out, UeParam::MouthCornerSlantLeft) = w(FB_LipCornerPullerL);
  At(out, UeParam::MouthCornerPullRight) = w(FB_LipCornerPullerR);
  At(out, UeParam::MouthCornerSlantRight) = w(FB_LipCornerPullerR);
  At(out, UeParam::MouthFrownLeft) = w(FB_LipCornerDepressorL);
  At(out, UeParam::MouthFrownRight) = w(FB_LipCornerDepressorR);

  At(out, UeParam::MouthLowerDownLeft) = w(FB_LowerLipDepressorL);
  At(out, UeParam::MouthLowerDownRight) = w(FB_LowerLipDepressorR);

  const float ulL = std::max(0.0f, w(FB_UpperLipRaiserL) - w(FB_NoseWrinklerL));
  const float ulR = std::max(0.0f, w(FB_UpperLipRaiserR) - w(FB_NoseWrinklerR));
  At(out, UeParam::MouthUpperUpLeft) = ulL;
  At(out, UeParam::MouthUpperDeepenLeft) = ulL;
  At(out, UeParam::MouthUpperUpRight) = ulR;
  At(out, UeParam::MouthUpperDeepenRight) = ulR;

  At(out, UeParam::MouthRaiserUpper) = w(FB_ChinRaiserT);
  At(out, UeParam::MouthRaiserLower) = w(FB_ChinRaiserB);
  At(out, UeParam::MouthDimpleLeft) = w(FB_DimplerL);
  At(out, UeParam::MouthDimpleRight) = w(FB_DimplerR);
  At(out, UeParam::MouthTightenerLeft) = w(FB_LipTightenerL);
  At(out, UeParam::MouthTightenerRight) = w(FB_LipTightenerR);
  At(out, UeParam::MouthPressLeft) = w(FB_LipPressorL);
  At(out, UeParam::MouthPressRight) = w(FB_LipPressorR);
  At(out, UeParam::MouthStretchLeft) = w(FB_LipStretcherL);
  At(out, UeParam::MouthStretchRight) = w(FB_LipStretcherR);

  At(out, UeParam::LipPuckerUpperLeft) = w(FB_LipPuckerL);
  At(out, UeParam::LipPuckerLowerLeft) = w(FB_LipPuckerL);
  At(out, UeParam::LipPuckerUpperRight) = w(FB_LipPuckerR);
  At(out, UeParam::LipPuckerLowerRight) = w(FB_LipPuckerR);

  At(out, UeParam::LipFunnelUpperLeft) = w(FB_LipFunnelerLt);
  At(out, UeParam::LipFunnelUpperRight) = w(FB_LipFunnelerRt);
  At(out, UeParam::LipFunnelLowerLeft) = w(FB_LipFunnelerLb);
  At(out, UeParam::LipFunnelLowerRight) = w(FB_LipFunnelerRb);

  At(out, UeParam::LipSuckUpperLeft) = std::min(1.0f - std::pow(w(FB_UpperLipRaiserL), 1.0f / 6.0f), w(FB_LipSuckLt));
  At(out, UeParam::LipSuckUpperRight) = std::min(1.0f - std::pow(w(FB_UpperLipRaiserR), 1.0f / 6.0f), w(FB_LipSuckRt));
  At(out, UeParam::LipSuckLowerLeft) = w(FB_LipSuckLb);
  At(out, UeParam::LipSuckLowerRight) = w(FB_LipSuckRb);

  // Tongue (VD extended tongue flag 0b0010 for PICO/Vive vs standard FB2 indices)
  if ((faceFlags & 0x02u) != 0) {
    At(out, UeParam::TongueOut) = w(63);
    At(out, UeParam::TongueX) = ClampF(w(65) - w(64), -1.0f, 1.0f);
    At(out, UeParam::TongueY) = ClampF(w(66) - w(67), -1.0f, 1.0f);
  } else {
    At(out, UeParam::TongueOut) = std::max(w(FB_TongueOut), w(FB_TongueTipInterdental));
    At(out, UeParam::TongueArchY) = w(FB_TongueTipAlveolar);
    At(out, UeParam::TongueY) = ClampF(w(FB_TongueTipAlveolar) - w(FB_TongueBackDorsalVelar), -1.0f, 1.0f);
  }

  FinalizeDerivedUeParams(out);
}

void MapPico52ToUe(
    const float pico[52],
    const EyeGazePair* nativeEye,
    std::array<float, kUeCount>& out) {
  out.fill(0.0f);
  auto w = [&](size_t idx) -> float { return Sanitize(pico[idx], 0.0f, 1.0f); };

  // Eye gaze & openness
  if (nativeEye && nativeEye->leftValid) {
    At(out, UeParam::EyeLeftX) = Sanitize(nativeEye->leftX, -1.0f, 1.0f);
    At(out, UeParam::EyeLeftY) = Sanitize(nativeEye->leftY, -1.0f, 1.0f);
  } else {
    // Left eye: In = right (+X), Out = left (-X)
    At(out, UeParam::EyeLeftX) = ClampF(w(PICO_EyeLookInL) - w(PICO_EyeLookOutL), -1.0f, 1.0f);
    At(out, UeParam::EyeLeftY) = ClampF(w(PICO_EyeLookUpL) - w(PICO_EyeLookDownL), -1.0f, 1.0f);
  }
  if (nativeEye && nativeEye->rightValid) {
    At(out, UeParam::EyeRightX) = Sanitize(nativeEye->rightX, -1.0f, 1.0f);
    At(out, UeParam::EyeRightY) = Sanitize(nativeEye->rightY, -1.0f, 1.0f);
  } else {
    // Right eye: Out = right (+X), In = left (-X)
    At(out, UeParam::EyeRightX) = ClampF(w(PICO_EyeLookOutR) - w(PICO_EyeLookInR), -1.0f, 1.0f);
    At(out, UeParam::EyeRightY) = ClampF(w(PICO_EyeLookUpR) - w(PICO_EyeLookDownR), -1.0f, 1.0f);
  }

  if (nativeEye && nativeEye->hasOpenness) {
    At(out, UeParam::EyeOpennessLeft) = Sanitize(nativeEye->leftOpen);
    At(out, UeParam::EyeOpennessRight) = Sanitize(nativeEye->rightOpen);
  } else {
    At(out, UeParam::EyeOpennessLeft) = 1.0f - w(PICO_EyeBlinkL);
    At(out, UeParam::EyeOpennessRight) = 1.0f - w(PICO_EyeBlinkR);
  }
  At(out, UeParam::EyeWideLeft) = w(PICO_EyeWideL);
  At(out, UeParam::EyeWideRight) = w(PICO_EyeWideR);
  At(out, UeParam::EyeSquintLeft) = w(PICO_EyeSquintL);
  At(out, UeParam::EyeSquintRight) = w(PICO_EyeSquintR);
  At(out, UeParam::EyeDilation) =
      (nativeEye && nativeEye->hasDilation) ? Sanitize(nativeEye->dilation) : 0.5f;

  // Brows
  At(out, UeParam::BrowInnerUpLeft) = w(PICO_BrowInnerUp);
  At(out, UeParam::BrowInnerUpRight) = w(PICO_BrowInnerUp);
  At(out, UeParam::BrowOuterUpLeft) = w(PICO_BrowOuterUpL);
  At(out, UeParam::BrowOuterUpRight) = w(PICO_BrowOuterUpR);
  At(out, UeParam::BrowPinchLeft) = w(PICO_BrowDownL);
  At(out, UeParam::BrowLowererLeft) = w(PICO_BrowDownL);
  At(out, UeParam::BrowPinchRight) = w(PICO_BrowDownR);
  At(out, UeParam::BrowLowererRight) = w(PICO_BrowDownR);

  // Cheeks & Nose
  At(out, UeParam::CheekSquintLeft) = w(PICO_CheekSquintL);
  At(out, UeParam::CheekSquintRight) = w(PICO_CheekSquintR);
  At(out, UeParam::CheekPuffLeft) = w(PICO_CheekPuff);
  At(out, UeParam::CheekPuffRight) = w(PICO_CheekPuff);
  At(out, UeParam::NoseSneerLeft) = w(PICO_NoseSneerL);
  At(out, UeParam::NoseSneerRight) = w(PICO_NoseSneerR);

  // Jaw
  At(out, UeParam::JawOpen) = w(PICO_JawOpen);
  At(out, UeParam::JawLeft) = w(PICO_JawLeft);
  At(out, UeParam::JawRight) = w(PICO_JawRight);
  At(out, UeParam::JawForward) = w(PICO_JawForward);
  At(out, UeParam::MouthClosed) = w(PICO_MouthClose);

  // Lips & Mouth
  At(out, UeParam::LipSuckUpperLeft) = w(PICO_MouthRollUpper);
  At(out, UeParam::LipSuckUpperRight) = w(PICO_MouthRollUpper);
  At(out, UeParam::LipSuckLowerLeft) = w(PICO_MouthRollLower);
  At(out, UeParam::LipSuckLowerRight) = w(PICO_MouthRollLower);

  const float funnel = w(PICO_MouthFunnel);
  At(out, UeParam::LipFunnelUpperLeft) = funnel;
  At(out, UeParam::LipFunnelUpperRight) = funnel;
  At(out, UeParam::LipFunnelLowerLeft) = funnel;
  At(out, UeParam::LipFunnelLowerRight) = funnel;

  const float pucker = w(PICO_MouthPucker);
  At(out, UeParam::LipPuckerUpperLeft) = pucker;
  At(out, UeParam::LipPuckerUpperRight) = pucker;
  At(out, UeParam::LipPuckerLowerLeft) = pucker;
  At(out, UeParam::LipPuckerLowerRight) = pucker;

  At(out, UeParam::MouthUpperUpLeft) = w(PICO_MouthUpperUpL);
  At(out, UeParam::MouthUpperDeepenLeft) = w(PICO_MouthUpperUpL);
  At(out, UeParam::MouthUpperUpRight) = w(PICO_MouthUpperUpR);
  At(out, UeParam::MouthUpperDeepenRight) = w(PICO_MouthUpperUpR);
  At(out, UeParam::MouthLowerDownLeft) = w(PICO_MouthLowerDownL);
  At(out, UeParam::MouthLowerDownRight) = w(PICO_MouthLowerDownR);

  At(out, UeParam::MouthUpperLeft) = w(PICO_MouthLeft);
  At(out, UeParam::MouthLowerLeft) = w(PICO_MouthLeft);
  At(out, UeParam::MouthUpperRight) = w(PICO_MouthRight);
  At(out, UeParam::MouthLowerRight) = w(PICO_MouthRight);

  At(out, UeParam::MouthCornerPullLeft) = w(PICO_MouthSmileL);
  At(out, UeParam::MouthCornerSlantLeft) = w(PICO_MouthSmileL);
  At(out, UeParam::MouthCornerPullRight) = w(PICO_MouthSmileR);
  At(out, UeParam::MouthCornerSlantRight) = w(PICO_MouthSmileR);
  At(out, UeParam::MouthFrownLeft) = w(PICO_MouthFrownL);
  At(out, UeParam::MouthFrownRight) = w(PICO_MouthFrownR);
  At(out, UeParam::MouthStretchLeft) = w(PICO_MouthStretchL);
  At(out, UeParam::MouthStretchRight) = w(PICO_MouthStretchR);
  At(out, UeParam::MouthDimpleLeft) = w(PICO_MouthDimpleL);
  At(out, UeParam::MouthDimpleRight) = w(PICO_MouthDimpleR);
  At(out, UeParam::MouthRaiserUpper) = w(PICO_MouthShrugUpper);
  At(out, UeParam::MouthRaiserLower) = w(PICO_MouthShrugLower);
  At(out, UeParam::MouthPressLeft) = w(PICO_MouthPressL);
  At(out, UeParam::MouthPressRight) = w(PICO_MouthPressR);

  // Tongue
  At(out, UeParam::TongueOut) = w(PICO_TongueOut);

  FinalizeDerivedUeParams(out);
}

bool DecodePicoUdpPacket(const uint8_t* data, size_t len, std::array<float, 52>& outShapes) {
  if (!data) return false;
  size_t shapeOffset = 0;
  // PICO Connect 10.x (Header16: 16-byte header + >=892-byte body; byte[2] == 2 is Face)
  if (len >= 908 && data[2] == 2) {
    shapeOffset = 24;  // 16-byte header + 8-byte face timestamp
  } else if (len == 892) {
    // Headerless StreamingBodyOnly packet (8-byte timestamp + 72 floats + validity)
    shapeOffset = 8;
  } else {
    return false;
  }
  if (shapeOffset + 52 * 4 > len) return false;
  for (size_t i = 0; i < 52; ++i) {
    outShapes[i] = Sanitize(ReadLEFloat(data + shapeOffset + i * 4), 0.0f, 1.0f);
  }
  return true;
}

void MapArkit52ToUe(
    const float arkit[52],
    const EyeGazePair* nativeEye,
    std::array<float, kUeCount>& out) {
  out.fill(0.0f);
  auto w = [&](size_t idx) -> float { return Sanitize(arkit[idx], 0.0f, 1.0f); };

  if (nativeEye && nativeEye->leftValid) {
    At(out, UeParam::EyeLeftX) = Sanitize(nativeEye->leftX, -1.0f, 1.0f);
    At(out, UeParam::EyeLeftY) = Sanitize(nativeEye->leftY, -1.0f, 1.0f);
  } else {
    At(out, UeParam::EyeLeftX) = ClampF(w(ARKIT_EyeLookInL) - w(ARKIT_EyeLookOutL), -1.0f, 1.0f);
    At(out, UeParam::EyeLeftY) = ClampF(w(ARKIT_EyeLookUpL) - w(ARKIT_EyeLookDownL), -1.0f, 1.0f);
  }
  if (nativeEye && nativeEye->rightValid) {
    At(out, UeParam::EyeRightX) = Sanitize(nativeEye->rightX, -1.0f, 1.0f);
    At(out, UeParam::EyeRightY) = Sanitize(nativeEye->rightY, -1.0f, 1.0f);
  } else {
    At(out, UeParam::EyeRightX) = ClampF(w(ARKIT_EyeLookOutR) - w(ARKIT_EyeLookInR), -1.0f, 1.0f);
    At(out, UeParam::EyeRightY) = ClampF(w(ARKIT_EyeLookUpR) - w(ARKIT_EyeLookDownR), -1.0f, 1.0f);
  }

  if (nativeEye && nativeEye->hasOpenness) {
    At(out, UeParam::EyeOpennessLeft) = Sanitize(nativeEye->leftOpen);
    At(out, UeParam::EyeOpennessRight) = Sanitize(nativeEye->rightOpen);
  } else {
    At(out, UeParam::EyeOpennessLeft) = 1.0f - w(ARKIT_EyeBlinkL);
    At(out, UeParam::EyeOpennessRight) = 1.0f - w(ARKIT_EyeBlinkR);
  }
  At(out, UeParam::EyeWideLeft) = w(ARKIT_EyeWideL);
  At(out, UeParam::EyeWideRight) = w(ARKIT_EyeWideR);
  At(out, UeParam::EyeSquintLeft) = w(ARKIT_EyeSquintL);
  At(out, UeParam::EyeSquintRight) = w(ARKIT_EyeSquintR);
  At(out, UeParam::EyeDilation) = 0.5f;

  // Brows
  At(out, UeParam::BrowInnerUpLeft) = w(ARKIT_BrowInnerUp);
  At(out, UeParam::BrowInnerUpRight) = w(ARKIT_BrowInnerUp);
  At(out, UeParam::BrowOuterUpLeft) = w(ARKIT_BrowOuterUpL);
  At(out, UeParam::BrowOuterUpRight) = w(ARKIT_BrowOuterUpR);
  At(out, UeParam::BrowPinchLeft) = w(ARKIT_BrowDownL);
  At(out, UeParam::BrowLowererLeft) = w(ARKIT_BrowDownL);
  At(out, UeParam::BrowPinchRight) = w(ARKIT_BrowDownR);
  At(out, UeParam::BrowLowererRight) = w(ARKIT_BrowDownR);

  // Cheeks & Nose
  At(out, UeParam::CheekSquintLeft) = w(ARKIT_CheekSquintL);
  At(out, UeParam::CheekSquintRight) = w(ARKIT_CheekSquintR);
  At(out, UeParam::CheekPuffLeft) = w(ARKIT_CheekPuff);
  At(out, UeParam::CheekPuffRight) = w(ARKIT_CheekPuff);
  At(out, UeParam::NoseSneerLeft) = w(ARKIT_NoseSneerL);
  At(out, UeParam::NoseSneerRight) = w(ARKIT_NoseSneerR);

  // Jaw
  At(out, UeParam::JawOpen) = w(ARKIT_JawOpen);
  At(out, UeParam::JawLeft) = w(ARKIT_JawLeft);
  At(out, UeParam::JawRight) = w(ARKIT_JawRight);
  At(out, UeParam::JawForward) = w(ARKIT_JawForward);
  At(out, UeParam::MouthClosed) = w(ARKIT_MouthClose);

  // Lips & Mouth
  At(out, UeParam::LipSuckUpperLeft) = w(ARKIT_MouthRollUpper);
  At(out, UeParam::LipSuckUpperRight) = w(ARKIT_MouthRollUpper);
  At(out, UeParam::LipSuckLowerLeft) = w(ARKIT_MouthRollLower);
  At(out, UeParam::LipSuckLowerRight) = w(ARKIT_MouthRollLower);

  const float funnel = w(ARKIT_MouthFunnel);
  At(out, UeParam::LipFunnelUpperLeft) = funnel;
  At(out, UeParam::LipFunnelUpperRight) = funnel;
  At(out, UeParam::LipFunnelLowerLeft) = funnel;
  At(out, UeParam::LipFunnelLowerRight) = funnel;

  const float pucker = w(ARKIT_MouthPucker);
  At(out, UeParam::LipPuckerUpperLeft) = pucker;
  At(out, UeParam::LipPuckerUpperRight) = pucker;
  At(out, UeParam::LipPuckerLowerLeft) = pucker;
  At(out, UeParam::LipPuckerLowerRight) = pucker;

  At(out, UeParam::MouthUpperUpLeft) = w(ARKIT_MouthUpperUpL);
  At(out, UeParam::MouthUpperDeepenLeft) = w(ARKIT_MouthUpperUpL);
  At(out, UeParam::MouthUpperUpRight) = w(ARKIT_MouthUpperUpR);
  At(out, UeParam::MouthUpperDeepenRight) = w(ARKIT_MouthUpperUpR);
  At(out, UeParam::MouthLowerDownLeft) = w(ARKIT_MouthLowerDownL);
  At(out, UeParam::MouthLowerDownRight) = w(ARKIT_MouthLowerDownR);

  At(out, UeParam::MouthUpperLeft) = w(ARKIT_MouthLeft);
  At(out, UeParam::MouthLowerLeft) = w(ARKIT_MouthLeft);
  At(out, UeParam::MouthUpperRight) = w(ARKIT_MouthRight);
  At(out, UeParam::MouthLowerRight) = w(ARKIT_MouthRight);

  At(out, UeParam::MouthCornerPullLeft) = w(ARKIT_MouthSmileL);
  At(out, UeParam::MouthCornerSlantLeft) = w(ARKIT_MouthSmileL);
  At(out, UeParam::MouthCornerPullRight) = w(ARKIT_MouthSmileR);
  At(out, UeParam::MouthCornerSlantRight) = w(ARKIT_MouthSmileR);
  At(out, UeParam::MouthFrownLeft) = w(ARKIT_MouthFrownL);
  At(out, UeParam::MouthFrownRight) = w(ARKIT_MouthFrownR);
  At(out, UeParam::MouthStretchLeft) = w(ARKIT_MouthStretchL);
  At(out, UeParam::MouthStretchRight) = w(ARKIT_MouthStretchR);
  At(out, UeParam::MouthDimpleLeft) = w(ARKIT_MouthDimpleL);
  At(out, UeParam::MouthDimpleRight) = w(ARKIT_MouthDimpleR);
  At(out, UeParam::MouthRaiserUpper) = w(ARKIT_MouthShrugUpper);
  At(out, UeParam::MouthRaiserLower) = w(ARKIT_MouthShrugLower);
  At(out, UeParam::MouthPressLeft) = w(ARKIT_MouthPressL);
  At(out, UeParam::MouthPressRight) = w(ARKIT_MouthPressR);

  // Tongue
  At(out, UeParam::TongueOut) = w(ARKIT_TongueOut);

  FinalizeDerivedUeParams(out);
}

bool DecodeLiveLinkUdpPacket(
    const uint8_t* data,
    size_t len,
    std::array<float, 52>& outArkit,
    EyeGazePair* outEye) {
  if (!data || len < 26) return false;
  if (outEye) *outEye = EyeGazePair{};

  // LiveLinkFace v6 binary format:
  // [0]: version == 6
  // [1..4]: be32 devIdLen, followed by devIdLen bytes
  // next 4: be32 subjectLen, followed by subjectLen bytes
  // next 16: 4 x be32 (frame, subFrame, fpsNum, fpsDenom)
  // next 1: uint8 blendShapeCount (>= 52, typically 61)
  // next count*4: big-endian floats (0..51 ARKit 52; 55..60 eye yaw/pitch/roll rad)
  if (data[0] != 6) return false;
  size_t off = 1;
  if (off + 4 > len) return false;
  const uint32_t devIdLen = ReadBE32(data + off);
  off += 4;
  if (devIdLen > 256 || off + devIdLen + 4 > len) return false;
  off += devIdLen;

  const uint32_t subjLen = ReadBE32(data + off);
  off += 4;
  if (subjLen > 256 || off + subjLen + 17 > len) return false;
  off += subjLen;

  off += 16;  // frame, subFrame, fpsNum, fpsDenom
  const uint8_t count = data[off++];
  if (count < 52 || count > 128) return false;
  if (off + static_cast<size_t>(count) * 4 > len) return false;

  for (size_t i = 0; i < 52; ++i) {
    outArkit[i] = Sanitize(ReadBEFloat(data + off + i * 4), 0.0f, 1.0f);
  }
  if (outEye && count >= 61) {
    const float lyaw = ReadBEFloat(data + off + 55 * 4);
    const float lpitch = ReadBEFloat(data + off + 56 * 4);
    const float ryaw = ReadBEFloat(data + off + 58 * 4);
    const float rpitch = ReadBEFloat(data + off + 59 * 4);
    const float energy = std::fabs(lyaw) + std::fabs(lpitch) + std::fabs(ryaw) + std::fabs(rpitch);
    if (std::isfinite(energy) && energy > 1e-4f) {
      outEye->leftValid = true;
      outEye->rightValid = true;
      outEye->leftX = ClampF(lyaw / (kPi * 0.25f), -1.0f, 1.0f);
      outEye->leftY = ClampF(lpitch / (kPi * 0.25f), -1.0f, 1.0f);
      outEye->rightX = ClampF(ryaw / (kPi * 0.25f), -1.0f, 1.0f);
      outEye->rightY = ClampF(rpitch / (kPi * 0.25f), -1.0f, 1.0f);
    }
  }
  return true;
}

bool DecodeMeowFaceUdpPacket(
    const uint8_t* data,
    size_t len,
    std::array<float, 52>& outArkit,
    EyeGazePair* outEye) {
  if (!data || len < 2 || len > 32768) return false;
  if (outEye) *outEye = EyeGazePair{};
  outArkit.fill(0.0f);

  try {
    const nlohmann::json j = nlohmann::json::parse(data, data + len, nullptr, false);
    if (j.is_discarded() || !j.is_object()) return false;

    int matched = 0;
    auto applyShapes = [&](const nlohmann::json& node) {
      if (node.is_array()) {
        for (const auto& item : node) {
          if (!item.is_object()) continue;
          std::string key = GetJsonString(item, "k");
          if (key.empty()) key = GetJsonString(item, "key");
          if (key.empty()) key = GetJsonString(item, "name");
          if (key.empty()) continue;
          const int idx = FindArkit52IndexByName(key);
          if (idx >= 0 && idx < 52) {
            float v = 0.0f;
            if (item.contains("v") && item["v"].is_number()) v = item["v"].get<float>();
            else if (item.contains("value") && item["value"].is_number()) v = item["value"].get<float>();
            outArkit[static_cast<size_t>(idx)] = Sanitize(v, 0.0f, 1.0f);
            ++matched;
          }
        }
      } else if (node.is_object()) {
        for (auto it = node.begin(); it != node.end(); ++it) {
          if (!it.value().is_number()) continue;
          const int idx = FindArkit52IndexByName(it.key());
          if (idx >= 0 && idx < 52) {
            outArkit[static_cast<size_t>(idx)] = Sanitize(it.value().get<float>(), 0.0f, 1.0f);
            ++matched;
          }
        }
      }
    };

    if (j.contains("BlendShapes")) applyShapes(j["BlendShapes"]);
    else if (j.contains("blendShapes")) applyShapes(j["blendShapes"]);
    else if (j.contains("blendshapes")) applyShapes(j["blendshapes"]);

    if (outEye) {
      auto parseEye = [&](const char* k1, const char* k2, bool& valid, float& gx, float& gy) {
        const nlohmann::json* eyeNode = nullptr;
        if (j.contains(k1) && j[k1].is_object()) eyeNode = &j[k1];
        else if (j.contains(k2) && j[k2].is_object()) eyeNode = &j[k2];
        if (!eyeNode) return;
        if (eyeNode->contains("x") && eyeNode->contains("y") &&
            (*eyeNode)["x"].is_number() && (*eyeNode)["y"].is_number()) {
          float x = (*eyeNode)["x"].get<float>();
          float y = (*eyeNode)["y"].get<float>();
          if (std::fabs(x) > 1.5f || std::fabs(y) > 1.5f) {
            x /= 45.0f;
            y /= 45.0f;
          }
          if (std::isfinite(x) && std::isfinite(y) && (std::fabs(x) + std::fabs(y) > 1e-4f)) {
            valid = true;
            gx = ClampF(x, -1.0f, 1.0f);
            gy = ClampF(y, -1.0f, 1.0f);
          }
        }
      };
      parseEye("EyeLeft", "LeftEye", outEye->leftValid, outEye->leftX, outEye->leftY);
      parseEye("EyeRight", "RightEye", outEye->rightValid, outEye->rightX, outEye->rightY);
    }

    return matched > 0;
  } catch (...) {
    return false;
  }
}

bool PicoEyeSampleToGazePair(const PicoEyeSample& sample, EyeGazePair& out) {
  out = EyeGazePair{};
  if (!sample.decoded) return false;

  constexpr float kMaxGazeRad = kPi * 0.25f;  // 45 deg -> 1.0 (matches VdQuaternionToGaze & VRC PitchYaw)
  auto dirToGaze = [](const float d[3], float& gx, float& gy) {
    const float yaw = std::atan2(d[0], -d[2]);
    const float pitch = std::asin(ClampF(d[1], -1.0f, 1.0f));
    gx = ClampF(yaw / kMaxGazeRad, -1.0f, 1.0f);
    gy = ClampF(pitch / kMaxGazeRad, -1.0f, 1.0f);
  };

  if (sample.etPicoAvailable) {
    float leftDir[3]{};
    float rightDir[3]{};
    float combDir[3]{};
    const bool hasL = TryNormalizePicoForwardDir(sample.leftVector, leftDir);
    const bool hasR = TryNormalizePicoForwardDir(sample.rightVector, rightDir);
    const bool hasC = TryNormalizePicoForwardDir(sample.combinedVector, combDir);

    if (hasL || hasC) {
      const float* d = hasL ? leftDir : combDir;
      dirToGaze(d, out.leftX, out.leftY);
      out.leftVecUnity[0] = d[0];
      out.leftVecUnity[1] = d[1];
      out.leftVecUnity[2] = -d[2];  // OpenVR -Z forward -> VRChat/Unity +Z forward
      out.leftValid = true;
    }
    if (hasR || hasC) {
      const float* d = hasR ? rightDir : combDir;
      dirToGaze(d, out.rightX, out.rightY);
      out.rightVecUnity[0] = d[0];
      out.rightVecUnity[1] = d[1];
      out.rightVecUnity[2] = -d[2];
      out.rightValid = true;
    }
    if (out.leftValid && !out.rightValid) {
      out.rightX = out.leftX;
      out.rightY = out.leftY;
      std::memcpy(out.rightVecUnity, out.leftVecUnity, sizeof(out.rightVecUnity));
      out.rightValid = true;
    } else if (out.rightValid && !out.leftValid) {
      out.leftX = out.rightX;
      out.leftY = out.rightY;
      std::memcpy(out.leftVecUnity, out.rightVecUnity, sizeof(out.leftVecUnity));
      out.leftValid = true;
    }
    out.hasRawVec = out.leftValid && out.rightValid;

    if (std::isfinite(sample.leftOpenness) && std::isfinite(sample.rightOpenness)) {
      out.hasOpenness = true;
      out.leftOpen = ClampF(sample.leftOpenness, 0.0f, 1.0f);
      out.rightOpen = ClampF(sample.rightOpenness, 0.0f, 1.0f);
    }

    const bool pL = std::isfinite(sample.leftPupil) && sample.leftPupil > 0.5f && sample.leftPupil < 12.0f;
    const bool pR = std::isfinite(sample.rightPupil) && sample.rightPupil > 0.5f && sample.rightPupil < 12.0f;
    if (pL || pR) {
      const float avgMm = (pL && pR) ? (0.5f * (sample.leftPupil + sample.rightPupil))
                                     : (pL ? sample.leftPupil : sample.rightPupil);
      out.hasDilation = true;
      out.dilation = ClampF((avgMm - 2.0f) / 6.0f, 0.0f, 1.0f);
    }
    return out.leftValid || out.rightValid || out.hasOpenness;
  }

  if (sample.hasGaze2D &&
      std::isfinite(sample.leftGazeX) && std::isfinite(sample.leftGazeY) &&
      std::isfinite(sample.rightGazeX) && std::isfinite(sample.rightGazeY)) {
    out.leftValid = true;
    out.rightValid = true;
    out.leftX = ClampF(sample.leftGazeX, -1.0f, 1.0f);
    out.leftY = ClampF(sample.leftGazeY, -1.0f, 1.0f);
    out.rightX = ClampF(sample.rightGazeX, -1.0f, 1.0f);
    out.rightY = ClampF(sample.rightGazeY, -1.0f, 1.0f);
    return true;
  }
  return false;
}

// ==================== BlinkGazeHoldFilter ====================

namespace {

constexpr float kDegToRad = kPi / 180.0f;
constexpr float kRadToDeg = 180.0f / kPi;

float LerpF(float a, float b, float t) {
  return a + (b - a) * ClampF(t, 0.0f, 1.0f);
}

float SmoothStepF(float edge0, float edge1, float x) {
  if (edge1 <= edge0) return x >= edge1 ? 1.0f : 0.0f;
  const float t = ClampF((x - edge0) / (edge1 - edge0), 0.0f, 1.0f);
  return t * t * (3.0f - 2.0f * t);
}

float ExpSmoothAlphaF(float dtSec, float tauSec) {
  if (dtSec <= 0.0f || tauSec <= 1e-5f) return 1.0f;
  return 1.0f - std::exp(-dtSec / tauSec);
}

float OneEuroAlphaF(float dtSec, float cutoffHz) {
  if (dtSec <= 0.0f || cutoffHz <= 0.0f) return 1.0f;
  const float tau = 1.0f / (2.0f * kPi * cutoffHz);
  return 1.0f / (1.0f + tau / dtSec);
}

void OpenVrDirToAnglesDeg(const float dir[3], float& outYawDeg, float& outPitchDeg) {
  outYawDeg = std::atan2(dir[0], -dir[2]) * kRadToDeg;
  outPitchDeg = std::asin(ClampF(dir[1], -1.0f, 1.0f)) * kRadToDeg;
}

void AnglesDegToUnityDir(float yawDeg, float pitchDeg, float outUnity[3]) {
  const float yaw = ClampF(yawDeg, -70.0f, 70.0f) * kDegToRad;
  const float pitch = ClampF(pitchDeg, -60.0f, 60.0f) * kDegToRad;
  const float cosPitch = std::cos(pitch);
  const float x = std::sin(yaw) * cosPitch;
  const float y = std::sin(pitch);
  const float z = std::cos(yaw) * cosPitch;  // VRChat / Unity +Z forward
  const float len = std::sqrt(x * x + y * y + z * z);
  if (!std::isfinite(len) || len < 1e-6f) {
    outUnity[0] = 0.0f;
    outUnity[1] = 0.0f;
    outUnity[2] = 1.0f;
    return;
  }
  outUnity[0] = x / len;
  outUnity[1] = y / len;
  outUnity[2] = z / len;
}

}  // namespace

void BlinkGazeHoldFilter::Reset() {
  history_.fill(Sample{});
  head_ = 0;
  count_ = 0;
  holding_ = false;
  everDeepClosed_ = false;
  holdStartMs_ = 0;
  reopenMs_ = 0;
  heldBaseline_ = 1.0f;
  blocked_ = false;
  held_ = Sample{};
  blending_ = false;
  blendStartMs_ = 0;
  blendFrom_ = Sample{};
}

void BlinkGazeHoldFilter::Push(const Sample& sample) {
  history_[head_] = sample;
  head_ = (head_ + 1) % kHistory;
  if (count_ < kHistory) {
    ++count_;
  }
}

float BlinkGazeHoldFilter::MaxOpenness(int64_t nowMs, int64_t windowMs) const {
  float best = 0.0f;
  bool seen = false;
  for (size_t i = 0; i < count_; ++i) {
    const size_t idx = (head_ + kHistory - 1 - i) % kHistory;
    const Sample& s = history_[idx];
    if (nowMs > s.tsMs + windowMs) {
      break;
    }
    best = std::max(best, s.openness);
    seen = true;
  }
  if (!seen && count_ > 0) {
    best = history_[(head_ + kHistory - 1) % kHistory].openness;
  }
  return best;
}

const BlinkGazeHoldFilter::Sample* BlinkGazeHoldFilter::LastOpen(float floorOpenness) const {
  // Walk newest -> oldest to grab the most recent clean open-eye sample BEFORE Bell's upward roll.
  for (size_t i = 0; i < count_; ++i) {
    const size_t idx = (head_ + kHistory - 1 - i) % kHistory;
    const Sample& s = history_[idx];
    if (s.openness >= floorOpenness && s.valid) {
      return &s;
    }
  }
  return nullptr;
}

BlinkGazeHoldFilter::Result BlinkGazeHoldFilter::Process(
    int64_t nowMs,
    float openness,
    bool hasOpenness,
    bool hasLiveGaze,
    float liveYawDeg,
    float livePitchDeg,
    float liveVergenceHalfDeg,
    bool enabled,
    float blinkEnterThreshold) {
  Result out{};
  if (!enabled || !hasOpenness) {
    Reset();
    out.hasOutput = hasLiveGaze;
    out.yawDeg = liveYawDeg;
    out.pitchDeg = livePitchDeg;
    out.vergenceHalfDeg = liveVergenceHalfDeg;
    return out;
  }

  constexpr float kBlinkDrop = 0.30f;
  constexpr int64_t kBaselineWindowMs = 150;
  constexpr int64_t kHalfLidReleaseMs = 170;  // > kBaselineWindowMs so half-lidded baseline settles cleanly
  constexpr int64_t kRecoverMs = 60;
  constexpr float kHandoffDeg = 2.5f;
  constexpr int64_t kTailMs = 250;
  constexpr int64_t kBlendMs = 60;
  constexpr int64_t kMaxHoldMs = 1500;

  const float blinkEnter = ClampF(blinkEnterThreshold, 0.05f, 0.85f);
  const float blinkRelease = ClampF(
      std::max(blinkEnter + 0.25f, 0.55f),
      std::min(blinkEnter + 0.05f, 0.95f),
      0.95f);
  const float open = ClampF(openness, 0.0f, 1.0f);

  // If eyes are open yet no valid gaze is arriving (e.g. headset removed), clear stale history.
  if (!hasLiveGaze && !holding_ && open >= blinkEnter) {
    Reset();
    return out;
  }

  Push(Sample{nowMs, open, hasLiveGaze, liveYawDeg, livePitchDeg, liveVergenceHalfDeg});

  const float baseline = MaxOpenness(nowMs, kBaselineWindowMs);
  const float level = holding_ ? std::max(baseline, heldBaseline_) : baseline;
  const float openFloor = std::max(blinkEnter, level - 0.05f);
  const float releaseAt = std::min(blinkRelease, std::max(blinkEnter + 0.05f, openFloor));
  const float dropped = level - open;

  const bool closed = (open < blinkEnter) || (dropped >= kBlinkDrop);
  const bool opened = (open >= releaseAt) && (dropped < kBlinkDrop * 0.5f);

  if (holding_) {
    if (open < blinkEnter) {
      everDeepClosed_ = true;
    }
    if (nowMs - holdStartMs_ > kMaxHoldMs) {
      holding_ = false;
      everDeepClosed_ = false;
      blocked_ = true;  // Require genuine reopen before holding again (sleeping eyes release cleanly)
      blending_ = false;
      reopenMs_ = 0;
    } else if (!everDeepClosed_ &&
               (nowMs - holdStartMs_) >= kHalfLidReleaseMs &&
               open >= blinkEnter + 0.08f &&
               hasLiveGaze) {
      // User intentionally lowered eyelids to half-open/squint rather than completing a blink:
      // smoothly release back to live gaze instead of staying frozen for 1.5 s.
      holding_ = false;
      everDeepClosed_ = false;
      reopenMs_ = 0;
      blending_ = true;
      blendStartMs_ = nowMs;
      blendFrom_ = held_;
    } else if (opened) {
      if (reopenMs_ == 0) {
        reopenMs_ = nowMs;
      }
      const int64_t since = nowMs - reopenMs_;
      if (since >= kRecoverMs && hasLiveGaze) {
        const float dev = std::hypot(liveYawDeg - held_.yawDeg, livePitchDeg - held_.pitchDeg);
        if (dev <= kHandoffDeg || since >= kTailMs) {
          holding_ = false;
          everDeepClosed_ = false;
          reopenMs_ = 0;
          blending_ = true;
          blendStartMs_ = nowMs;
          blendFrom_ = held_;
        }
      }
    } else {
      reopenMs_ = 0;
    }

    if (holding_) {
      out.holding = true;
      out.hasOutput = true;
      out.yawDeg = held_.yawDeg;
      out.pitchDeg = held_.pitchDeg;
      out.vergenceHalfDeg = held_.vergenceHalfDeg;
      return out;
    }
  } else {
    if (!closed) {
      blocked_ = false;
    }
    if (closed && !blocked_) {
      if (const Sample* ref = LastOpen(openFloor)) {
        held_ = *ref;
        heldBaseline_ = baseline;
        holding_ = true;
        everDeepClosed_ = (open < blinkEnter);
        holdStartMs_ = nowMs;
        reopenMs_ = 0;
        blending_ = false;
        out.holding = true;
        out.hasOutput = true;
        out.yawDeg = held_.yawDeg;
        out.pitchDeg = held_.pitchDeg;
        out.vergenceHalfDeg = held_.vergenceHalfDeg;
        return out;
      }
      // Arrived already closed before any open frame was observed: report holding without latching noise.
      out.holding = true;
      out.hasOutput = false;
      return out;
    }
  }

  if (blending_) {
    if (!hasLiveGaze) {
      out.blending = true;
      out.hasOutput = true;
      out.yawDeg = blendFrom_.yawDeg;
      out.pitchDeg = blendFrom_.pitchDeg;
      out.vergenceHalfDeg = blendFrom_.vergenceHalfDeg;
      return out;
    }
    const float t = ClampF(static_cast<float>(nowMs - blendStartMs_) / static_cast<float>(kBlendMs), 0.0f, 1.0f);
    if (t >= 1.0f) {
      blending_ = false;
    } else {
      out.blending = true;
      out.hasOutput = true;
      out.yawDeg = LerpF(blendFrom_.yawDeg, liveYawDeg, t);
      out.pitchDeg = LerpF(blendFrom_.pitchDeg, livePitchDeg, t);
      out.vergenceHalfDeg = LerpF(blendFrom_.vergenceHalfDeg, liveVergenceHalfDeg, t);
      return out;
    }
  }

  out.hasOutput = hasLiveGaze;
  out.yawDeg = liveYawDeg;
  out.pitchDeg = livePitchDeg;
  out.vergenceHalfDeg = liveVergenceHalfDeg;
  return out;
}

// ==================== PicoSpaceProEyeProcessor ====================

void PicoSpaceProEyeProcessor::Reset() {
  hasTime_ = false;
  lastNowMs_ = 0;
  ResetTemporalState();
}

void PicoSpaceProEyeProcessor::ResetTemporalState() {
  blinkInit_ = false;
  filtBlinkL_ = 0.0f;
  filtBlinkR_ = 0.0f;
  winkLatchArmed_ = false;
  latchedBlinkL_ = 0.0f;
  latchedBlinkR_ = 0.0f;
  blinkGazeHold_.Reset();
  lastGeomVergenceHalfDeg_ = 0.0f;
  vergenceFilterInit_ = false;
  filtVergenceHalfDeg_ = 0.0f;
  hasPupil_ = false;
  filtPupilMm_ = 4.0f;
}

PicoSpaceProEyeOutput PicoSpaceProEyeProcessor::Process(const PicoSpaceProEyeInput& in) {
  PicoSpaceProEyeOutput out{};

  // 0. Time step (reset temporal state cleanly after stream pauses > 600 ms).
  float dt = 1.0f / 90.0f;
  if (!hasTime_ || in.nowMs < lastNowMs_ || (in.nowMs - lastNowMs_) > 600) {
    ResetTemporalState();
  } else if (in.nowMs > lastNowMs_) {
    dt = ClampF(static_cast<float>(in.nowMs - lastNowMs_) * 0.001f, 0.002f, 0.25f);
  } else {
    dt = 0.002f;
  }
  lastNowMs_ = in.nowMs;
  hasTime_ = true;

  const bool hasNativePico =
      in.nativeFresh && in.nativeEye != nullptr && in.nativeEye->decoded && in.nativeEye->etPicoAvailable;
  const bool hasShapes = in.shapesFresh && in.picoShapes != nullptr;

  // 1. Eyelid openness fusion:
  //    PICO Space Pro native EyeTrackingDataEvent openness is near-binary (0 or 1), whereas
  //    UDP 29765 PxrFTInfo EyeBlinkL/R is smooth continuous analog [~0.065..0.953].
  //    Prefer UDP 29765 analog blink whenever fresh so partial-open / sleeping-peek states are preserved,
  //    and fall back to native openness only when UDP 29765 is offline.
  float rawBlinkL = 0.0f;
  float rawBlinkR = 0.0f;
  bool hasOpennessSignal = false;
  if (hasShapes) {
    rawBlinkL = ClampF((*in.picoShapes)[PICO_EyeBlinkL], 0.0f, 1.0f);
    rawBlinkR = ClampF((*in.picoShapes)[PICO_EyeBlinkR], 0.0f, 1.0f);
    hasOpennessSignal = true;

    // Gentle C1-smooth closure assist ONLY near full closure (>= 0.80 blink) when native agrees closed (< 0.05).
    // Leaves intermediate peeking/drowsy states (blink 0.15..0.80) completely untouched.
    if (hasNativePico) {
      if (std::isfinite(in.nativeEye->leftOpenness) && in.nativeEye->leftOpenness < 0.05f) {
        const float w = SmoothStepF(0.80f, 0.92f, rawBlinkL) * 0.30f;
        rawBlinkL = LerpF(rawBlinkL, 1.0f, w);
      }
      if (std::isfinite(in.nativeEye->rightOpenness) && in.nativeEye->rightOpenness < 0.05f) {
        const float w = SmoothStepF(0.80f, 0.92f, rawBlinkR) * 0.30f;
        rawBlinkR = LerpF(rawBlinkR, 1.0f, w);
      }
    }

    // PICO Wink Symmetric-Collapse Latch:
    // When winking while the open eye looks toward the FOV edge, PICO's blink estimator
    // collapses to symmetric ~0.4-0.6 on both eyes. Arm on clean wink; hold through collapse zone;
    // release immediately on both-open or genuine double-blink.
    constexpr float kTriggerHigh = 0.65f;
    constexpr float kTriggerLow = 0.30f;
    constexpr float kCollapseLow = 0.35f;
    constexpr float kSymmetryBand = 0.10f;

    const bool cleanWink =
        (rawBlinkL >= kTriggerHigh && rawBlinkR <= kTriggerLow) ||
        (rawBlinkR >= kTriggerHigh && rawBlinkL <= kTriggerLow);
    const bool bothOpen = (rawBlinkL <= kTriggerLow && rawBlinkR <= kTriggerLow);
    const bool bothClosed = (rawBlinkL >= kTriggerHigh && rawBlinkR >= kTriggerHigh);

    if (cleanWink) {
      winkLatchArmed_ = true;
    } else if (bothOpen || bothClosed) {
      winkLatchArmed_ = false;
    }

    const bool inCollapseZone = winkLatchArmed_ &&
        rawBlinkL >= kCollapseLow && rawBlinkL < kTriggerHigh &&
        rawBlinkR >= kCollapseLow && rawBlinkR < kTriggerHigh &&
        std::fabs(rawBlinkL - rawBlinkR) < kSymmetryBand;

    if (inCollapseZone) {
      rawBlinkL = latchedBlinkL_;
      rawBlinkR = latchedBlinkR_;
    } else {
      latchedBlinkL_ = rawBlinkL;
      latchedBlinkR_ = rawBlinkR;
    }
  } else {
    winkLatchArmed_ = false;
    if (hasNativePico) {
      if (std::isfinite(in.nativeEye->leftOpenness)) {
        rawBlinkL = ClampF(1.0f - ClampF(in.nativeEye->leftOpenness, 0.0f, 1.0f), 0.0f, 1.0f);
        hasOpennessSignal = true;
      }
      if (std::isfinite(in.nativeEye->rightOpenness)) {
        rawBlinkR = ClampF(1.0f - ClampF(in.nativeEye->rightOpenness, 0.0f, 1.0f), 0.0f, 1.0f);
        hasOpennessSignal = true;
      }
    }
    latchedBlinkL_ = rawBlinkL;
    latchedBlinkR_ = rawBlinkR;
  }

  const float preCalOpenL = ClampF(1.0f - rawBlinkL, 0.0f, 1.0f);
  const float preCalOpenR = ClampF(1.0f - rawBlinkR, 0.0f, 1.0f);

  // Subtract Space Pro closed-eye resting openness floor (~0.06) without applying gain amplification,
  // so closed eyes shut cleanly to 0.0 while preserving full continuous intermediate peeking travel.
  float calOpenL = preCalOpenL;
  float calOpenR = preCalOpenR;
  if (hasShapes) {
    constexpr float kClosedOpenFloor = 0.06f;
    calOpenL = ClampF((preCalOpenL - kClosedOpenFloor) / (1.0f - kClosedOpenFloor), 0.0f, 1.0f);
    calOpenR = ClampF((preCalOpenR - kClosedOpenFloor) / (1.0f - kClosedOpenFloor), 0.0f, 1.0f);
  }

  float blinkL = ClampF(1.0f - calOpenL, 0.0f, 1.0f);
  float blinkR = ClampF(1.0f - calOpenR, 0.0f, 1.0f);

  // Asymmetric fast-close (4 ms) / smooth-open (12 ms) filter preserves fast blinks without jitter.
  if (!blinkInit_) {
    filtBlinkL_ = blinkL;
    filtBlinkR_ = blinkR;
    blinkInit_ = true;
  } else {
    constexpr float kTauCloseSec = 0.004f;
    constexpr float kTauOpenSec = 0.012f;
    const float aL = ExpSmoothAlphaF(dt, (blinkL >= filtBlinkL_) ? kTauCloseSec : kTauOpenSec);
    const float aR = ExpSmoothAlphaF(dt, (blinkR >= filtBlinkR_) ? kTauCloseSec : kTauOpenSec);
    filtBlinkL_ += aL * (blinkL - filtBlinkL_);
    filtBlinkR_ += aR * (blinkR - filtBlinkR_);
  }
  blinkL = ClampF(filtBlinkL_, 0.0f, 1.0f);
  blinkR = ClampF(filtBlinkR_, 0.0f, 1.0f);

  if (hasOpennessSignal) {
    out.gaze.hasOpenness = true;
    out.gaze.leftOpen = ClampF(1.0f - blinkL, 0.0f, 1.0f);
    out.gaze.rightOpen = ClampF(1.0f - blinkR, 0.0f, 1.0f);
  }

  // 2. 3D Binocular Gaze Geometry:
  //    epipolar vertical alignment, divergence clamp (no wall-eye), single-eye wink / unilateral
  //    peeking gaze borrowing, and history-backed blink gaze hold (suppresses Bell's phenomenon).
  constexpr float kMaxGazeDeg = 45.0f;  // 45 deg -> 1.0 (matches PicoEyeSampleToGazePair & VdQuaternionToGaze)
  constexpr float kBlinkEnter = 0.22f;
  constexpr float kEyeClosingBlinkThresh = 0.78f;

  bool hasValidGaze = false;
  if (hasNativePico) {
    float combDir[3]{};
    float leftDir[3]{};
    float rightDir[3]{};
    const bool hasComb = TryNormalizePicoForwardDir(in.nativeEye->combinedVector, combDir);
    const bool hasLeft = TryNormalizePicoForwardDir(in.nativeEye->leftVector, leftDir);
    const bool hasRight = TryNormalizePicoForwardDir(in.nativeEye->rightVector, rightDir);

    const bool leftClosing = hasOpennessSignal && ((preCalOpenL < kBlinkEnter) || (blinkL >= kEyeClosingBlinkThresh));
    const bool rightClosing = hasOpennessSignal && ((preCalOpenR < kBlinkEnter) || (blinkR >= kEyeClosingBlinkThresh));
    const bool leftUsable = hasLeft && !leftClosing;
    const bool rightUsable = hasRight && !rightClosing;

    bool hasLiveCandidate = false;
    float liveYawDeg = 0.0f;
    float livePitchDeg = 0.0f;
    float liveVergenceHalfDeg = 0.0f;

    if (leftUsable && rightUsable) {
      float yawL = 0.0f, pitchL = 0.0f;
      float yawR = 0.0f, pitchR = 0.0f;
      OpenVrDirToAnglesDeg(leftDir, yawL, pitchL);
      OpenVrDirToAnglesDeg(rightDir, yawR, pitchR);

      float rawCenterYaw = 0.5f * (yawL + yawR);
      float rawCenterPitch = 0.5f * (pitchL + pitchR);
      if (hasComb) {
        OpenVrDirToAnglesDeg(combDir, rawCenterYaw, rawCenterPitch);
      }

      // OpenVR (+X right): inward convergence means left eye turns +yaw and right eye turns -yaw.
      // Clamp negative divergence (eliminates wall-eye glitches) while keeping true near convergence.
      liveVergenceHalfDeg = ClampF(0.5f * (yawL - yawR), 0.0f, 14.0f);
      liveYawDeg = ClampF(rawCenterYaw, -65.0f, 65.0f);
      livePitchDeg = ClampF(rawCenterPitch, -55.0f, 55.0f);
      lastGeomVergenceHalfDeg_ = liveVergenceHalfDeg;
      hasLiveCandidate = true;
    } else if (leftUsable || rightUsable) {
      // Single-eye wink or unilateral peeking: borrow open eye + smoothly decaying vergence.
      lastGeomVergenceHalfDeg_ *= std::exp(-dt / 0.25f);
      liveVergenceHalfDeg = lastGeomVergenceHalfDeg_;

      float eyeYaw = 0.0f, eyePitch = 0.0f;
      if (leftUsable) {
        OpenVrDirToAnglesDeg(leftDir, eyeYaw, eyePitch);
        liveYawDeg = ClampF(eyeYaw - liveVergenceHalfDeg, -65.0f, 65.0f);
      } else {
        OpenVrDirToAnglesDeg(rightDir, eyeYaw, eyePitch);
        liveYawDeg = ClampF(eyeYaw + liveVergenceHalfDeg, -65.0f, 65.0f);
      }
      livePitchDeg = ClampF(eyePitch, -55.0f, 55.0f);
      hasLiveCandidate = true;
    } else if (hasComb) {
      float combYaw = 0.0f, combPitch = 0.0f;
      OpenVrDirToAnglesDeg(combDir, combYaw, combPitch);
      liveYawDeg = ClampF(combYaw, -65.0f, 65.0f);
      livePitchDeg = ClampF(combPitch, -55.0f, 55.0f);
      lastGeomVergenceHalfDeg_ *= std::exp(-dt / 0.25f);
      liveVergenceHalfDeg = lastGeomVergenceHalfDeg_;
      hasLiveCandidate = true;
    }

    // Use max(preCalOpenL, preCalOpenR) so bilateral blinks hold cleanly while single-eye winks/peeks stay live.
    const float effOpenForHold = std::max(preCalOpenL, preCalOpenR);
    const BlinkGazeHoldFilter::Result hold = blinkGazeHold_.Process(
        in.nowMs,
        effOpenForHold,
        hasOpennessSignal,
        hasLiveCandidate,
        liveYawDeg,
        livePitchDeg,
        liveVergenceHalfDeg,
        true,
        kBlinkEnter);

    float centerYawDeg = 0.0f;
    float centerPitchDeg = 0.0f;
    float geomVergenceHalfDeg = 0.0f;
    if (hold.hasOutput) {
      centerYawDeg = hold.yawDeg;
      centerPitchDeg = hold.pitchDeg;
      geomVergenceHalfDeg = hold.vergenceHalfDeg;
      out.holdingBlinkGaze = hold.holding;
      hasValidGaze = true;
    } else if ((hold.holding && (hasComb || hasLeft || hasRight || hasOpennessSignal)) ||
               (hasOpennessSignal && effOpenForHold < kBlinkEnter)) {
      // Eyes are closed (initial blink/sleep or long-sleep after hold timeout with zeroed gaze vectors):
      // emit neutral forward gaze rather than dropping eyeValid and popping avatar eyelids open.
      centerYawDeg = 0.0f;
      centerPitchDeg = 0.0f;
      geomVergenceHalfDeg = 0.0f;
      out.holdingBlinkGaze = hold.holding;
      hasValidGaze = true;
    } else {
      vergenceFilterInit_ = false;
    }

    if (hasValidGaze) {
      // Physiological low-pass (~6 Hz) on vergence so near focus glides steadily without flicker.
      if (out.holdingBlinkGaze || !vergenceFilterInit_) {
        filtVergenceHalfDeg_ = geomVergenceHalfDeg;
        vergenceFilterInit_ = true;
      } else {
        const float aV = OneEuroAlphaF(dt, 6.0f);
        filtVergenceHalfDeg_ += aV * (geomVergenceHalfDeg - filtVergenceHalfDeg_);
      }

      const float leftYawDeg = ClampF(centerYawDeg + filtVergenceHalfDeg_, -60.0f, 60.0f);
      const float rightYawDeg = ClampF(centerYawDeg - filtVergenceHalfDeg_, -60.0f, 60.0f);

      out.gaze.leftX = ClampF(leftYawDeg / kMaxGazeDeg, -1.0f, 1.0f);
      out.gaze.leftY = ClampF(centerPitchDeg / kMaxGazeDeg, -1.0f, 1.0f);
      out.gaze.rightX = ClampF(rightYawDeg / kMaxGazeDeg, -1.0f, 1.0f);
      out.gaze.rightY = ClampF(centerPitchDeg / kMaxGazeDeg, -1.0f, 1.0f);
      AnglesDegToUnityDir(leftYawDeg, centerPitchDeg, out.gaze.leftVecUnity);
      AnglesDegToUnityDir(rightYawDeg, centerPitchDeg, out.gaze.rightVecUnity);
      out.gaze.leftValid = true;
      out.gaze.rightValid = true;
      out.gaze.hasRawVec = true;
    }

    // 3. Pupil diameter blink/NaN hold + gentle smoothing (prevents 0.5 snap during blinks).
    float sumMm = 0.0f;
    int validPupilCount = 0;
    if (std::isfinite(in.nativeEye->leftPupil) &&
        in.nativeEye->leftPupil > 0.5f && in.nativeEye->leftPupil < 12.0f &&
        blinkL < 0.65f) {
      sumMm += in.nativeEye->leftPupil;
      ++validPupilCount;
    }
    if (std::isfinite(in.nativeEye->rightPupil) &&
        in.nativeEye->rightPupil > 0.5f && in.nativeEye->rightPupil < 12.0f &&
        blinkR < 0.65f) {
      sumMm += in.nativeEye->rightPupil;
      ++validPupilCount;
    }
    if (validPupilCount > 0) {
      const float avgMm = sumMm / static_cast<float>(validPupilCount);
      if (!hasPupil_) {
        hasPupil_ = true;
        filtPupilMm_ = avgMm;
      } else {
        filtPupilMm_ += ExpSmoothAlphaF(dt, 0.09f) * (avgMm - filtPupilMm_);
      }
    }
    if (hasPupil_) {
      out.gaze.hasDilation = true;
      out.gaze.dilation = ClampF((filtPupilMm_ - 2.0f) / 6.0f, 0.0f, 1.0f);
    }
  } else if (in.nativeFresh && in.nativeEye != nullptr && in.nativeEye->decoded &&
             in.nativeEye->hasGaze2D &&
             std::isfinite(in.nativeEye->leftGazeX) && std::isfinite(in.nativeEye->leftGazeY) &&
             std::isfinite(in.nativeEye->rightGazeX) && std::isfinite(in.nativeEye->rightGazeY)) {
    blinkGazeHold_.Reset();
    vergenceFilterInit_ = false;
    out.gaze.leftValid = true;
    out.gaze.rightValid = true;
    out.gaze.leftX = ClampF(in.nativeEye->leftGazeX, -1.0f, 1.0f);
    out.gaze.leftY = ClampF(in.nativeEye->leftGazeY, -1.0f, 1.0f);
    out.gaze.rightX = ClampF(in.nativeEye->rightGazeX, -1.0f, 1.0f);
    out.gaze.rightY = ClampF(in.nativeEye->rightGazeY, -1.0f, 1.0f);
    hasValidGaze = true;
  } else {
    blinkGazeHold_.Reset();
    vergenceFilterInit_ = false;
  }

  out.eyeValid = hasValidGaze || out.gaze.hasOpenness;
  return out;
}

void MixDualSourceUe(
    const std::array<float, kUeCount>* eyeUe,
    const std::array<float, kUeCount>* faceUe,
    std::array<float, kUeCount>& out) {
  out.fill(0.0f);
  At(out, UeParam::EyeOpennessLeft) = 1.0f;
  At(out, UeParam::EyeOpennessRight) = 1.0f;
  At(out, UeParam::EyeDilation) = 0.5f;

  for (size_t i = 0; i < kUeCount; ++i) {
    const auto region = kUeMeta[i].region;
    const bool isEye = (region == UeRegion::EyeGaze || region == UeRegion::EyeLid);
    if (isEye && eyeUe) {
      out[i] = (*eyeUe)[i];
    } else if (!isEye && faceUe) {
      out[i] = (*faceUe)[i];
    }
  }
  FinalizeDerivedUeParams(out);
}

// ==================== FaceTrackingEngine ====================

FaceTrackingEngine::FaceTrackingEngine() {
  steamLinkUe_.fill(0.0f);
  steamLinkFb_.fill(0.0f);
  customOscUe_.fill(0.0f);
  At(customOscUe_, UeParam::EyeOpennessLeft) = 1.0f;
  At(customOscUe_, UeParam::EyeOpennessRight) = 1.0f;
  At(customOscUe_, UeParam::EyeDilation) = 0.5f;
  babbleUe_.fill(0.0f);
}

FaceTrackingEngine::~FaceTrackingEngine() {
  Stop();
}

void FaceTrackingEngine::Start(const FaceTrackingConfig& initialConfig) {
  Stop();
#ifdef _WIN32
  WSADATA wsa{};
  if (::WSAStartup(MAKEWORD(2, 2), &wsa) == 0) {
    wsaStarted_ = true;
  }
#endif
  {
    std::lock_guard<std::mutex> lk(cfgMu_);
    cfg_ = initialConfig;
    ++cfgVersion_;
  }
  {
    std::lock_guard<std::mutex> lk(telMu_);
    tel_ = FaceTrackingTelemetry{};
    tel_.enabled = initialConfig.enabled;
    tel_.paused = initialConfig.paused;
    tel_.sourceMode = initialConfig.sourceMode;
    tel_.config = initialConfig;
  }
  stop_.store(false, std::memory_order_release);
  worker_ = std::thread([this]() {
    try {
      WorkerLoop();
    } catch (...) {
      running_.store(false, std::memory_order_release);
    }
  });
}

void FaceTrackingEngine::Stop() {
  steamVrEyeForwardEnabled_.store(false, std::memory_order_release);
  stop_.store(true, std::memory_order_release);
  SignalWake();
  if (worker_.joinable()) {
    worker_.join();
  }
  // Worker thread has exited; safe to uninstall SDK hook, stop oscQuery_, and close sockets.
  PicoSdkHook::Uninstall();
  EmitSteamVrEyeGaze(PicoOpenVrGazeSample{});
  oscQuery_.Stop();
  discoveredTargets_.clear();
  syncedOscClientsGen_ = 0;
  CloseWakeSocket();
  CloseInputSockets();
  CloseOutSocket();
  CloseVirtualDesktop();
#ifdef _WIN32
  if (wsaStarted_) {
    ::WSACleanup();
    wsaStarted_ = false;
  }
#endif
  running_.store(false, std::memory_order_release);
  {
    std::lock_guard<std::mutex> lk(telMu_);
    tel_.running = false;
  }
}

void FaceTrackingEngine::UpdateConfig(const FaceTrackingConfig& cfg) {
  {
    std::lock_guard<std::mutex> lk(cfgMu_);
    cfg_ = cfg;
    ++cfgVersion_;
    forceFullSyncRequested_ = true;
  }
  SignalWake();
}

FaceTrackingConfig FaceTrackingEngine::Config() const {
  std::lock_guard<std::mutex> lk(cfgMu_);
  return cfg_;
}

void FaceTrackingEngine::SetSteamVrEyeGazeSink(
    SteamVrEyeGazeSink sink,
    SteamVrEyeGazeStatusFn statusFn) {
  std::lock_guard<std::mutex> lk(steamVrSinkMu_);
  steamVrEyeSink_ = std::move(sink);
  steamVrEyeStatusFn_ = std::move(statusFn);
}

void FaceTrackingEngine::SetLogCallback(LogCallback cb) {
  std::lock_guard<std::mutex> lk(logMu_);
  logCb_ = std::move(cb);
}

void FaceTrackingEngine::EmitLog(int level, const std::string& text) const {
  LogCallback cb;
  {
    std::lock_guard<std::mutex> lk(logMu_);
    cb = logCb_;
  }
  if (cb) {
    try {
      cb(level, text);
    } catch (...) {
      // Never propagate logger exceptions into worker thread.
    }
  }
}

void FaceTrackingEngine::EmitSteamVrEyeGaze(const PicoOpenVrGazeSample& sample) {
  SteamVrEyeGazeSink sink;
  {
    std::lock_guard<std::mutex> lk(steamVrSinkMu_);
    sink = steamVrEyeSink_;
  }
  if (sink) {
    try {
      sink(sample);
    } catch (...) {
      // Never propagate sink exceptions into PICO RPC or worker threads.
    }
  }
}

void FaceTrackingEngine::OnPicoNativeEyeSampleStatic(
    const PicoEyeSample& sample,
    const PicoOpenVrGazeSample& openVrSample,
    bool hasValidGaze,
    void* userData) {
  auto* self = static_cast<FaceTrackingEngine*>(userData);
  if (self != nullptr) {
    self->OnPicoNativeEyeSample(sample, openVrSample, hasValidGaze);
  }
}

void FaceTrackingEngine::OnPicoNativeEyeSample(
    const PicoEyeSample& sample,
    const PicoOpenVrGazeSample& openVrSample,
    bool hasValidGaze) {
  const int64_t nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
  {
    std::lock_guard<std::mutex> lk(picoNativeMu_);
    latestPicoNative_ = sample;
    latestPicoNativeValid_ = hasValidGaze || sample.decoded;
    latestPicoNativeMs_ = nowMs;
    ++picoNativeSeq_;
  }
  SignalWake();
  // Pure native 1:1 passthrough to SteamVR `/eyetracking` when enabled.
  if (steamVrEyeForwardEnabled_.load(std::memory_order_acquire)) {
    EmitSteamVrEyeGaze(openVrSample);
  }
}

void FaceTrackingEngine::SyncDiscoveredOscTargets() {
  const uint64_t gen = oscQuery_.ClientsGeneration();
  if (gen == syncedOscClientsGen_) return;
  syncedOscClientsGen_ = gen;

  const auto clients = oscQuery_.DiscoveredClients();
  std::vector<DiscoveredTarget> next;
  next.reserve(clients.size());
  for (const auto& c : clients) {
    if (c.oscPort == 0) continue;
    DiscoveredTarget dt;
    dt.serviceName = c.serviceName;
    dt.oscPort = c.oscPort;
    if (c.hasAvatarJson && dt.table.LoadFromOscQueryJson(c.avatarJson, c.serviceName) &&
        dt.table.MatchedParams() > 0) {
      // Compiled from client's OSCQuery `/avatar` schema (e.g. XJBMocap or VRChat).
    } else {
      dt.table.LoadCanonicalV2Fallback(c.serviceName);
    }
    next.push_back(std::move(dt));
  }
  discoveredTargets_ = std::move(next);
  hasSentNativeEye_ = false;
}

void FaceTrackingEngine::SetHmdContext(
    const std::string& model,
    const std::string& trackingSystem,
    const std::string& activity) {
  std::lock_guard<std::mutex> lk(hmdMu_);
  hmdModel_ = model;
  hmdTrackingSystem_ = trackingSystem;
  hmdActivity_ = activity;
}

FaceTrackingTelemetry FaceTrackingEngine::SnapshotTelemetry() const {
  std::lock_guard<std::mutex> lk(telMu_);
  return tel_;
}

bool FaceTrackingEngine::HandleCommand(
    const nlohmann::json& j,
    std::string* errorOut,
    bool* configDirtyOut) {
  if (configDirtyOut) *configDirtyOut = false;
  if (!j.is_object()) {
    if (errorOut) *errorOut = "invalid command payload";
    return false;
  }
  const std::string action = GetJsonString(j, "action");
  if (action.empty()) {
    if (errorOut) *errorOut = "missing action";
    return false;
  }

  std::string currentAvatarId;
  {
    std::lock_guard<std::mutex> lk(telMu_);
    currentAvatarId = tel_.avatarId;
  }

  bool handled = false;
  {
    std::lock_guard<std::mutex> lk(cfgMu_);
    if (action == "set_config") {
      const nlohmann::json& src = j.contains("config") && j["config"].is_object() ? j["config"] : j;
      if (!ApplyConfigPatch(src, cfg_, errorOut)) return false;
      ++cfgVersion_;
      forceFullSyncRequested_ = true;
      if (configDirtyOut) *configDirtyOut = true;
      handled = true;
    } else if (action == "set_tuning") {
      const std::string scope = GetJsonString(j, "scope", "global");
      const nlohmann::json& patch = j.contains("tuning") && j["tuning"].is_object() ? j["tuning"] : j;
      if (scope == "avatar") {
        const std::string avId = GetJsonString(j, "avatarId", currentAvatarId);
        if (avId.empty()) {
          if (errorOut) *errorOut = "no active avatar for avatar-scoped tuning";
          return false;
        }
        auto it = cfg_.avatarOverrides.find(avId);
        if (it == cfg_.avatarOverrides.end()) {
          FaceTuningParams copy = cfg_.globalTuning;
          TuningFromJson(patch, copy);
          cfg_.avatarOverrides[avId] = copy;
        } else {
          TuningFromJson(patch, it->second);
        }
      } else {
        TuningFromJson(patch, cfg_.globalTuning);
      }
      ++cfgVersion_;
      forceFullSyncRequested_ = true;
      if (configDirtyOut) *configDirtyOut = true;
      handled = true;
    } else if (action == "clear_avatar_override") {
      const std::string avId = GetJsonString(j, "avatarId", currentAvatarId);
      if (!avId.empty()) {
        cfg_.avatarOverrides.erase(avId);
        ++cfgVersion_;
        forceFullSyncRequested_ = true;
        if (configDirtyOut) *configDirtyOut = true;
      }
      handled = true;
    } else if (action == "reset_tuning") {
      const std::string scope = GetJsonString(j, "scope", "global");
      if (scope == "avatar" && !currentAvatarId.empty()) {
        cfg_.avatarOverrides[currentAvatarId] = FaceTuningParams{};
      } else {
        cfg_.globalTuning = FaceTuningParams{};
      }
      ++cfgVersion_;
      forceFullSyncRequested_ = true;
      if (configDirtyOut) *configDirtyOut = true;
      handled = true;
    } else if (action == "set_paused") {
      cfg_.paused = GetJsonBool(j, "paused", !cfg_.paused);
      ++cfgVersion_;
      if (configDirtyOut) *configDirtyOut = true;
      handled = true;
    } else if (action == "set_custom_rules") {
      if (!j.contains("customRules") || !j["customRules"].is_array()) {
        if (errorOut) *errorOut = "customRules array required";
        return false;
      }
      cfg_.customRules.clear();
      for (const auto& item : j["customRules"]) {
        FaceCustomRule r;
        if (CustomRuleFromJson(item, r)) {
          cfg_.customRules.push_back(std::move(r));
        }
      }
      ++cfgVersion_;
      forceFullSyncRequested_ = true;
      if (configDirtyOut) *configDirtyOut = true;
      handled = true;
    } else if (action == "reload_avatar") {
      reloadAvatarRequested_ = true;
      forceFullSyncRequested_ = true;
      handled = true;
    } else if (action == "sync_now") {
      forceFullSyncRequested_ = true;
      handled = true;
    }
  }

  if (handled) {
    SignalWake();
    return true;
  }

  if (errorOut) *errorOut = "unknown faceTracking action: " + action;
  return false;
}

void FaceTrackingEngine::HandleAvatarChange(const std::string& avatarId) {
  {
    std::lock_guard<std::mutex> lk(pendingAvatarMu_);
    pendingAvatarId_ = avatarId;
    hasPendingAvatar_ = true;
  }
  SignalWake();
}

void FaceTrackingEngine::CloseInputSockets() {
  CloseNativeSock(sockSteamLink_);
  boundSteamLinkPort_ = 0;
  retrySteamLink_ = UdpRetryState{};
  CloseNativeSock(sockPico_);
  boundPicoPort_ = 0;
  retryPico_ = UdpRetryState{};
  CloseNativeSock(sockCustomOsc_);
  boundCustomOscPort_ = 0;
  boundCustomOscLan_ = false;
  retryCustomOsc_ = UdpRetryState{};
  CloseNativeSock(sockLiveLink_);
  boundLiveLinkPort_ = 0;
  retryLiveLink_ = UdpRetryState{};
  CloseNativeSock(sockMeowFace_);
  boundMeowFacePort_ = 0;
  retryMeowFace_ = UdpRetryState{};
  CloseNativeSock(sockBabble_);
  boundBabblePort_ = 0;
  retryBabble_ = UdpRetryState{};
  lastBindError_.clear();
}

void FaceTrackingEngine::CloseOutSocket() {
  CloseNativeSock(sockOut_);
}

void FaceTrackingEngine::OpenWakeSocket() {
  std::lock_guard<std::mutex> lk(wakeMu_);
  if (sockWake_ != -1) return;
  NativeSocket s = CreateNoInheritSocket(SOCK_DGRAM, IPPROTO_UDP);
  if (s == kInvalidSock) return;
  SetSocketNonBlocking(s);
  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (::bind(s, reinterpret_cast<const sockaddr*>(&addr), sizeof(addr)) != 0) {
    intptr_t tmp = static_cast<intptr_t>(s);
    CloseNativeSock(tmp);
    return;
  }
  sockaddr_in bound{};
#ifdef _WIN32
  int len = sizeof(bound);
#else
  socklen_t len = sizeof(bound);
#endif
  if (::getsockname(s, reinterpret_cast<sockaddr*>(&bound), &len) != 0) {
    intptr_t tmp = static_cast<intptr_t>(s);
    CloseNativeSock(tmp);
    return;
  }
  sockWake_ = static_cast<intptr_t>(s);
  wakePort_ = ntohs(bound.sin_port);
  wakeSignaled_.store(false, std::memory_order_release);
}

void FaceTrackingEngine::CloseWakeSocket() {
  std::lock_guard<std::mutex> lk(wakeMu_);
  CloseNativeSock(sockWake_);
  wakePort_ = 0;
  wakeSignaled_.store(false, std::memory_order_release);
}

void FaceTrackingEngine::SignalWake() {
  if (wakeSignaled_.exchange(true, std::memory_order_acq_rel)) return;
  std::lock_guard<std::mutex> lk(wakeMu_);
  if (sockWake_ == -1 || wakePort_ == 0) {
    wakeSignaled_.store(false, std::memory_order_release);
    return;
  }
  sockaddr_in dst{};
  dst.sin_family = AF_INET;
  dst.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  dst.sin_port = htons(wakePort_);
  const uint8_t b = 1;
  ::sendto(
      static_cast<NativeSocket>(sockWake_),
      reinterpret_cast<const char*>(&b),
      1,
      0,
      reinterpret_cast<const sockaddr*>(&dst),
      sizeof(dst));
}

void FaceTrackingEngine::DrainWakeSocket() {
  // Reset coalescing flag BEFORE polling latest state so concurrent SignalWake()
  // calls either trigger a new wake byte or have their data picked up right below.
  wakeSignaled_.store(false, std::memory_order_release);
  if (sockWake_ == -1) return;
  uint8_t buf[64];
  for (int i = 0; i < 16; ++i) {
    const int n = ::recv(
        static_cast<NativeSocket>(sockWake_),
        reinterpret_cast<char*>(buf),
        static_cast<int>(sizeof(buf)),
        0);
    if (n <= 0) break;
  }
}

void FaceTrackingEngine::EnsureSockets(const FaceTrackingConfig& cfg) {
  if (sockOut_ == -1) {
    NativeSocket s = CreateNoInheritSocket(SOCK_DGRAM, IPPROTO_UDP);
    if (s != kInvalidSock) {
      SetSocketNonBlocking(s);
      sockOut_ = static_cast<intptr_t>(s);
    }
  }

  const SourcePlan plan = ResolveSourcePlan(cfg);
  const int64_t nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
  constexpr int64_t kBindRetryBackoffMs = 3000;

  std::string bindErr;
  auto recordBindErr = [&](const char* label, int port) {
    if (!bindErr.empty()) bindErr += "; ";
    bindErr += std::string(label) + " UDP " + std::to_string(port) + " 端口被占用";
  };

  auto manageUdp = [&](bool want, intptr_t& sock, int& boundPort, UdpRetryState& retry,
                       int targetPort, bool loopback, const char* label, bool forceRebind = false) {
    if (!want) {
      CloseNativeSock(sock);
      boundPort = 0;
      retry = UdpRetryState{};
      return;
    }
    if (sock != -1) {
      if (boundPort == targetPort && !forceRebind) {
        return;
      }
      CloseNativeSock(sock);
      boundPort = 0;
      retry = UdpRetryState{};
    } else {
      const bool sameFailedTarget =
          (retry.lastFailedPort == targetPort && retry.lastFailedLoopback == loopback);
      if (sameFailedTarget && nowMs < retry.nextRetryMs) {
        recordBindErr(label, targetPort);
        return;
      }
    }
    sock = BindUdpPort(targetPort, loopback);
    if (sock != -1) {
      boundPort = targetPort;
      retry = UdpRetryState{};
    } else {
      boundPort = 0;
      retry.lastFailedPort = targetPort;
      retry.lastFailedLoopback = loopback;
      retry.nextRetryMs = nowMs + kBindRetryBackoffMs;
      recordBindErr(label, targetPort);
    }
  };

  manageUdp(plan.wantSl, sockSteamLink_, boundSteamLinkPort_, retrySteamLink_, cfg.steamLinkPort, false, "Steam Link");
  manageUdp(plan.wantPico, sockPico_, boundPicoPort_, retryPico_, cfg.picoPort, false, "PICO");
  const bool oscLanChanged = (sockCustomOsc_ != -1) && (boundCustomOscLan_ != cfg.customOscAllowLan);
  manageUdp(plan.wantOsc, sockCustomOsc_, boundCustomOscPort_, retryCustomOsc_, cfg.customOscInPort,
            !cfg.customOscAllowLan, "OSC/ETVR", oscLanChanged);
  boundCustomOscLan_ = (sockCustomOsc_ != -1) ? cfg.customOscAllowLan : false;
  manageUdp(plan.wantMobile, sockLiveLink_, boundLiveLinkPort_, retryLiveLink_, cfg.liveLinkPort, false, "LiveLinkFace");
  manageUdp(plan.wantMobile, sockMeowFace_, boundMeowFacePort_, retryMeowFace_, cfg.meowFacePort, false, "MeowFace");
  manageUdp(plan.wantBabble, sockBabble_, boundBabblePort_, retryBabble_, cfg.babblePort, false, "Babble");

  lastBindError_ = std::move(bindErr);
}

void FaceTrackingEngine::TryOpenVirtualDesktop() {
#ifdef _WIN32
  if (vdView_) return;
  HANDLE hMap = ::OpenFileMappingW(FILE_MAP_READ, FALSE, L"VirtualDesktop.BodyState");
  if (!hMap) return;
  void* view = ::MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, sizeof(VdFaceState));
  if (!view) {
    ::CloseHandle(hMap);
    return;
  }
  vdMapHandle_ = hMap;
  vdView_ = static_cast<const VdFaceState*>(view);
  vdEventHandle_ = ::OpenEventW(SYNCHRONIZE, FALSE, L"VirtualDesktop.BodyStateEvent");
  vdLastHash_ = 0;
  vdEventStuckSignaled_ = false;
#endif
}

void FaceTrackingEngine::CloseVirtualDesktop() {
#ifdef _WIN32
  if (vdView_) {
    ::UnmapViewOfFile(vdView_);
    vdView_ = nullptr;
  }
  if (vdMapHandle_) {
    ::CloseHandle(static_cast<HANDLE>(vdMapHandle_));
    vdMapHandle_ = nullptr;
  }
  if (vdEventHandle_) {
    ::CloseHandle(static_cast<HANDLE>(vdEventHandle_));
    vdEventHandle_ = nullptr;
  }
  vdLastHash_ = 0;
  vdEventStuckSignaled_ = false;
#endif
}

bool FaceTrackingEngine::PollVirtualDesktop(
    bool& outEyeValid,
    bool& outFaceValid,
    std::array<float, kUeCount>& outUe) {
#ifdef _WIN32
  if (!vdView_) return false;

  // Snapshot the 360-byte shared struct in one fast memcpy to avoid torn reads
  VdFaceState snap{};
  std::memcpy(&snap, vdView_, sizeof(snap));

  const bool eyePoseValid = (snap.leftEyeIsValid != 0 || snap.rightEyeIsValid != 0);
  const bool eyeFollowValid = (snap.isEyeFollowingBlendshapesValid != 0);
  const bool faceValid = ((snap.faceFlags & 0x01u) != 0);
  if (!eyePoseValid && !eyeFollowValid && !faceValid) return false;

  const uint64_t h = HashBytes(reinterpret_cast<const uint8_t*>(&snap), sizeof(snap));
  if (h == vdLastHash_) return false;
  vdLastHash_ = h;

  EyeGazePair eye{};
  if (snap.leftEyeIsValid) {
    VdQuaternionToGaze(snap.leftEyePose.orientation, &eye.leftX, &eye.leftY);
    eye.leftValid = true;
  }
  if (snap.rightEyeIsValid) {
    VdQuaternionToGaze(snap.rightEyePose.orientation, &eye.rightX, &eye.rightY);
    eye.rightValid = true;
  }
  MapFbFace2ToUe(snap.expressionWeights, snap.faceFlags, eye, outUe);
  outEyeValid = eyePoseValid || eyeFollowValid;
  outFaceValid = faceValid;
  return true;
#else
  (void)outEyeValid;
  (void)outFaceValid;
  (void)outUe;
  return false;
#endif
}

bool FaceTrackingEngine::DrainSteamLinkUdp(
    bool& outEyeValid,
    bool& outFaceValid,
    std::array<float, kUeCount>& outUe) {
  if (sockSteamLink_ == -1) return false;
  bool gotAny = false;
  uint8_t buf[4096];

  for (int i = 0; i < 32; ++i) {
    const int n = ::recv(
        static_cast<NativeSocket>(sockSteamLink_),
        reinterpret_cast<char*>(buf),
        static_cast<int>(sizeof(buf)),
        0);
    if (n <= 0) break;

    try {
      ParseOscPacket(buf, static_cast<size_t>(n), [&](const OscMessageView& msg) {
        if (msg.address == "/sl/eyeTrackedGazePoint" && msg.argCount >= 3) {
          const float x = msg.args[0].f;
          const float y = msg.args[1].f;
          const float rawZ = msg.args[2].f;
          if (std::isfinite(x) && std::isfinite(y) && std::isfinite(rawZ)) {
            const float z = std::max(0.05f, std::fabs(rawZ));
            const float gx = ClampF(std::atan2(x, z) / (kPi * 0.25f), -1.0f, 1.0f);
            const float gy = ClampF(std::atan2(y, z) / (kPi * 0.25f), -1.0f, 1.0f);
            steamLinkEye_.leftValid = true;
            steamLinkEye_.rightValid = true;
            steamLinkEye_.leftX = gx;
            steamLinkEye_.leftY = gy;
            steamLinkEye_.rightX = gx;
            steamLinkEye_.rightY = gy;
            steamLinkHasEye_ = true;
            gotAny = true;
          }
        } else if (msg.address == "/sl/xrfb/facew" && msg.argCount >= 63) {
          const size_t cnt = std::min<size_t>(msg.argCount, 70);
          for (size_t k = 0; k < cnt; ++k) {
            steamLinkFb_[k] = Sanitize(msg.args[k].f, 0.0f, 1.0f);
          }
          steamLinkHasFb_ = true;
          gotAny = true;
        } else if (msg.address.rfind("/sl/xrfb/facew/", 0) == 0 && msg.argCount >= 1) {
          const std::string_view suffix = msg.address.substr(15);
          const int idx = FindFb2IndexByName(suffix);
          if (idx >= 0 && idx < 70) {
            steamLinkFb_[static_cast<size_t>(idx)] = Sanitize(msg.args[0].f, 0.0f, 1.0f);
            steamLinkHasFb_ = true;
            gotAny = true;
          }
        }
      });
    } catch (...) {
      // Malformed packet ignored safely
    }
  }

  if (!gotAny) return false;
  MapFbFace2ToUe(steamLinkFb_.data(), 0, steamLinkEye_, steamLinkUe_);
  outUe = steamLinkUe_;
  outEyeValid = steamLinkHasEye_ || steamLinkHasFb_;
  outFaceValid = steamLinkHasFb_;
  return true;
}

bool FaceTrackingEngine::DrainPicoUdp(
    bool& outEyeValid,
    bool& outFaceValid,
    std::array<float, kUeCount>& outUe) {
  if (sockPico_ == -1) return false;
  bool gotAny = false;
  std::array<float, 52> shapes{};
  uint8_t buf[2048];

  for (int i = 0; i < 16; ++i) {
    const int n = ::recv(
        static_cast<NativeSocket>(sockPico_),
        reinterpret_cast<char*>(buf),
        static_cast<int>(sizeof(buf)),
        0);
    if (n <= 0) break;
    try {
      if (DecodePicoUdpPacket(buf, static_cast<size_t>(n), shapes)) {
        gotAny = true;
      }
    } catch (...) {
      // Malformed packet ignored safely
    }
  }
  if (!gotAny) return false;
  lastPicoShapes_ = shapes;
  hasLastPicoShapes_ = true;
  lastPicoShapesMs_ = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
  MapPico52ToUe(shapes.data(), nullptr, outUe);
  outEyeValid = true;
  outFaceValid = true;
  return true;
}

bool FaceTrackingEngine::DrainCustomOscUdp(
    bool& outEyeValid,
    bool& outFaceValid,
    std::array<float, kUeCount>& outUe) {
  if (sockCustomOsc_ == -1) return false;
  bool gotAny = false;
  uint8_t buf[4096];

  for (int i = 0; i < 32; ++i) {
    const int n = ::recv(
        static_cast<NativeSocket>(sockCustomOsc_),
        reinterpret_cast<char*>(buf),
        static_cast<int>(sizeof(buf)),
        0);
    if (n <= 0) break;

    try {
      ParseOscPacket(buf, static_cast<size_t>(n), [&](const OscMessageView& msg) {
        if (msg.address == "/xjb/plugin/hello" && msg.argCount >= 1 && msg.args[0].tag == 's') {
          customPluginName_ = std::string(msg.args[0].s.substr(0, 64));
          return;
        }
        if (msg.address == "/xjb/fb70" && msg.argCount >= 63) {
          float fb[70]{};
          const size_t cnt = std::min<size_t>(msg.argCount, 70);
          for (size_t k = 0; k < cnt; ++k) fb[k] = Sanitize(msg.args[k].f);
          EyeGazePair eye{};
          MapFbFace2ToUe(fb, 0, eye, customOscUe_);
          customHasEye_ = true;
          customHasFace_ = true;
          gotAny = true;
          return;
        }
        if (msg.address == "/xjb/pico52" && msg.argCount >= 52) {
          float pico[52]{};
          for (size_t k = 0; k < 52; ++k) pico[k] = Sanitize(msg.args[k].f);
          MapPico52ToUe(pico, nullptr, customOscUe_);
          customHasEye_ = true;
          customHasFace_ = true;
          gotAny = true;
          return;
        }
        if (msg.address == "/xjb/arkit52" && msg.argCount >= 52) {
          float arkit[52]{};
          for (size_t k = 0; k < 52; ++k) arkit[k] = Sanitize(msg.args[k].f);
          MapArkit52ToUe(arkit, nullptr, customOscUe_);
          customHasEye_ = true;
          customHasFace_ = true;
          gotAny = true;
          return;
        }
        if (msg.address == "/xjb/eye" && msg.argCount >= 4) {
          At(customOscUe_, UeParam::EyeLeftX) = Sanitize(msg.args[0].f, -1.0f, 1.0f);
          At(customOscUe_, UeParam::EyeLeftY) = Sanitize(msg.args[1].f, -1.0f, 1.0f);
          At(customOscUe_, UeParam::EyeRightX) = Sanitize(msg.args[2].f, -1.0f, 1.0f);
          At(customOscUe_, UeParam::EyeRightY) = Sanitize(msg.args[3].f, -1.0f, 1.0f);
          if (msg.argCount >= 6) {
            At(customOscUe_, UeParam::EyeOpennessLeft) = Sanitize(msg.args[4].f);
            At(customOscUe_, UeParam::EyeOpennessRight) = Sanitize(msg.args[5].f);
          }
          customHasEye_ = true;
          gotAny = true;
          return;
        }
        // EyeTrackVR / VRChat native OSC eye tracking intake
        if (msg.address == "/tracking/eye/LeftRightPitchYaw" && msg.argCount >= 4) {
          if (std::isfinite(msg.args[0].f) && std::isfinite(msg.args[1].f) &&
              std::isfinite(msg.args[2].f) && std::isfinite(msg.args[3].f)) {
            At(customOscUe_, UeParam::EyeLeftY) = ClampF(-msg.args[0].f / 45.0f, -1.0f, 1.0f);
            At(customOscUe_, UeParam::EyeLeftX) = ClampF(msg.args[1].f / 45.0f, -1.0f, 1.0f);
            At(customOscUe_, UeParam::EyeRightY) = ClampF(-msg.args[2].f / 45.0f, -1.0f, 1.0f);
            At(customOscUe_, UeParam::EyeRightX) = ClampF(msg.args[3].f / 45.0f, -1.0f, 1.0f);
            customHasEye_ = true;
            gotAny = true;
          }
          return;
        }
        if (msg.address == "/tracking/eye/CenterPitchYaw" && msg.argCount >= 2) {
          if (std::isfinite(msg.args[0].f) && std::isfinite(msg.args[1].f)) {
            const float gy = ClampF(-msg.args[0].f / 45.0f, -1.0f, 1.0f);
            const float gx = ClampF(msg.args[1].f / 45.0f, -1.0f, 1.0f);
            At(customOscUe_, UeParam::EyeLeftX) = gx;
            At(customOscUe_, UeParam::EyeRightX) = gx;
            At(customOscUe_, UeParam::EyeLeftY) = gy;
            At(customOscUe_, UeParam::EyeRightY) = gy;
            customHasEye_ = true;
            gotAny = true;
          }
          return;
        }
        if (msg.address == "/tracking/eye/EyesClosedAmount" && msg.argCount >= 1) {
          if (std::isfinite(msg.args[0].f)) {
            const float open = 1.0f - Sanitize(msg.args[0].f);
            At(customOscUe_, UeParam::EyeOpennessLeft) = open;
            At(customOscUe_, UeParam::EyeOpennessRight) = open;
            customHasEye_ = true;
            gotAny = true;
          }
          return;
        }
        if (msg.argCount < 1) return;

        std::string_view stem;
        if (msg.address.rfind("/xjb/face/", 0) == 0) {
          stem = msg.address.substr(10);
        } else if (msg.address.rfind("/avatar/parameters/FT/v2/", 0) == 0) {
          stem = msg.address.substr(25);
        } else if (msg.address.rfind("/avatar/parameters/v2/", 0) == 0) {
          stem = msg.address.substr(22);
        } else if (msg.address.rfind("/avatar/parameters/", 0) == 0) {
          stem = msg.address.substr(19);
        } else if (msg.address.size() > 1 && msg.address[0] == '/') {
          const size_t slash = msg.address.rfind('/');
          stem = msg.address.substr(slash + 1);
        } else {
          return;
        }

        UeParam param{};
        if (FindUeParamByName(std::string(stem), &param)) {
          const auto& meta = kUeMeta[static_cast<size_t>(param)];
          const float v = Sanitize(msg.args[0].f, meta.isSigned ? -1.0f : 0.0f, 1.0f);
          SetUeParamFromInput(customOscUe_, param, v);
          if (meta.region == UeRegion::EyeGaze || meta.region == UeRegion::EyeLid) {
            customHasEye_ = true;
          } else {
            customHasFace_ = true;
          }
          gotAny = true;
        }
      });
    } catch (...) {
      // Malformed packet ignored safely
    }
  }

  if (!gotAny) return false;
  FinalizeDerivedUeParams(customOscUe_);
  outUe = customOscUe_;
  outEyeValid = customHasEye_;
  outFaceValid = customHasFace_;
  return true;
}

bool FaceTrackingEngine::DrainLiveLinkUdp(
    bool& outEyeValid,
    bool& outFaceValid,
    std::array<float, kUeCount>& outUe) {
  if (sockLiveLink_ == -1) return false;
  bool gotAny = false;
  std::array<float, 52> arkit{};
  EyeGazePair eye{};
  uint8_t buf[2048];

  for (int i = 0; i < 16; ++i) {
    const int n = ::recv(
        static_cast<NativeSocket>(sockLiveLink_),
        reinterpret_cast<char*>(buf),
        static_cast<int>(sizeof(buf)),
        0);
    if (n <= 0) break;
    try {
      if (DecodeLiveLinkUdpPacket(buf, static_cast<size_t>(n), arkit, &eye)) {
        gotAny = true;
      }
    } catch (...) {
      // Malformed packet ignored safely
    }
  }
  if (!gotAny) return false;
  MapArkit52ToUe(arkit.data(), (eye.leftValid || eye.rightValid) ? &eye : nullptr, outUe);
  outEyeValid = true;
  outFaceValid = true;
  return true;
}

bool FaceTrackingEngine::DrainMeowFaceUdp(
    bool& outEyeValid,
    bool& outFaceValid,
    std::array<float, kUeCount>& outUe) {
  if (sockMeowFace_ == -1) return false;
  bool gotAny = false;
  std::array<float, 52> arkit{};
  EyeGazePair eye{};
  uint8_t buf[16384];

  for (int i = 0; i < 16; ++i) {
    const int n = ::recv(
        static_cast<NativeSocket>(sockMeowFace_),
        reinterpret_cast<char*>(buf),
        static_cast<int>(sizeof(buf)),
        0);
    if (n <= 0) break;
    try {
      if (DecodeMeowFaceUdpPacket(buf, static_cast<size_t>(n), arkit, &eye)) {
        gotAny = true;
      }
    } catch (...) {
      // Malformed packet ignored safely
    }
  }
  if (!gotAny) return false;
  MapArkit52ToUe(arkit.data(), (eye.leftValid || eye.rightValid) ? &eye : nullptr, outUe);
  outEyeValid = true;
  outFaceValid = true;
  return true;
}

bool FaceTrackingEngine::DrainBabbleUdp(
    bool& outEyeValid,
    bool& outFaceValid,
    std::array<float, kUeCount>& outUe) {
  if (sockBabble_ == -1) return false;
  bool gotAny = false;
  uint8_t buf[4096];

  for (int i = 0; i < 32; ++i) {
    const int n = ::recv(
        static_cast<NativeSocket>(sockBabble_),
        reinterpret_cast<char*>(buf),
        static_cast<int>(sizeof(buf)),
        0);
    if (n <= 0) break;

    try {
      ParseOscPacket(buf, static_cast<size_t>(n), [&](const OscMessageView& msg) {
        if (msg.argCount < 1 || msg.address.size() <= 1 || msg.address[0] != '/') return;
        const size_t slash = msg.address.rfind('/');
        const std::string_view leaf = msg.address.substr(slash + 1);
        const std::string norm = NormalizeParamKey(leaf);

        // Handle Project Babble directional tongue & mouth helpers
        if (norm == "tongueleft") {
          babbleTongueLeft_ = Sanitize(msg.args[0].f);
          At(babbleUe_, UeParam::TongueX) = ClampF(babbleTongueRight_ - babbleTongueLeft_, -1.0f, 1.0f);
          gotAny = true;
          return;
        }
        if (norm == "tongueright") {
          babbleTongueRight_ = Sanitize(msg.args[0].f);
          At(babbleUe_, UeParam::TongueX) = ClampF(babbleTongueRight_ - babbleTongueLeft_, -1.0f, 1.0f);
          gotAny = true;
          return;
        }
        if (norm == "tongueup") {
          babbleTongueUp_ = Sanitize(msg.args[0].f);
          At(babbleUe_, UeParam::TongueY) = ClampF(babbleTongueUp_ - babbleTongueDown_, -1.0f, 1.0f);
          gotAny = true;
          return;
        }
        if (norm == "tonguedown") {
          babbleTongueDown_ = Sanitize(msg.args[0].f);
          At(babbleUe_, UeParam::TongueY) = ClampF(babbleTongueUp_ - babbleTongueDown_, -1.0f, 1.0f);
          gotAny = true;
          return;
        }
        if (norm == "mouthleft") {
          const float v = Sanitize(msg.args[0].f);
          At(babbleUe_, UeParam::MouthUpperLeft) = v;
          At(babbleUe_, UeParam::MouthLowerLeft) = v;
          gotAny = true;
          return;
        }
        if (norm == "mouthright") {
          const float v = Sanitize(msg.args[0].f);
          At(babbleUe_, UeParam::MouthUpperRight) = v;
          At(babbleUe_, UeParam::MouthLowerRight) = v;
          gotAny = true;
          return;
        }

        UeParam param{};
        if (FindUeParamByName(std::string(leaf), &param)) {
          const auto& meta = kUeMeta[static_cast<size_t>(param)];
          if (meta.region == UeRegion::EyeGaze || meta.region == UeRegion::EyeLid) return;
          const float v = Sanitize(msg.args[0].f, meta.isSigned ? -1.0f : 0.0f, 1.0f);
          SetUeParamFromInput(babbleUe_, param, v);
          gotAny = true;
        }
      });
    } catch (...) {
      // Malformed packet ignored safely
    }
  }

  if (!gotAny) return false;
  FinalizeDerivedUeParams(babbleUe_);
  outUe = babbleUe_;
  outEyeValid = false;
  outFaceValid = true;
  return true;
}

void FaceTrackingEngine::SendOscUdp(
    const std::string& host,
    int port,
    const uint8_t* data,
    size_t len) {
  if (sockOut_ == -1 || !data || len == 0 || port < 1024 || port > 65535) return;
  sockaddr_in dst{};
  dst.sin_family = AF_INET;
  dst.sin_port = htons(static_cast<uint16_t>(port));
  if (::inet_pton(AF_INET, host.c_str(), &dst.sin_addr) != 1) {
    dst.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  }
  ::sendto(
      static_cast<NativeSocket>(sockOut_),
      reinterpret_cast<const char*>(data),
      static_cast<int>(len),
      0,
      reinterpret_cast<const sockaddr*>(&dst),
      sizeof(dst));
}

bool FaceTrackingEngine::CheckVrcftConflict() {
#ifdef _WIN32
  HANDLE snap = ::CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return false;
  PROCESSENTRY32W pe{};
  pe.dwSize = sizeof(pe);
  bool found = false;
  if (::Process32FirstW(snap, &pe)) {
    do {
      if (_wcsicmp(pe.szExeFile, L"VRCFaceTracking.exe") == 0) {
        found = true;
        break;
      }
    } while (::Process32NextW(snap, &pe));
  }
  ::CloseHandle(snap);
  return found;
#else
  return false;
#endif
}

void FaceTrackingEngine::ProcessAndSendFrame(
    const FaceTrackingConfig& cfg,
    const std::string& sourceTag,
    const std::string& eyeSourceTag,
    const std::string& faceSourceTag,
    bool eyeValid,
    bool faceValid,
    const std::array<float, kUeCount>& rawUe,
    const EyeGazePair* nativeEyeVec,
    double dtSec,
    double processStartUs) {
  // Resolve tuning: per-avatar override if present and enabled, otherwise global
  bool usingAvatarOverride = false;
  FaceTuningParams tuning = cfg.globalTuning;
  if (cfg.usePerAvatarConfig && !avatarTable_.AvatarId().empty()) {
    if (auto it = cfg.avatarOverrides.find(avatarTable_.AvatarId()); it != cfg.avatarOverrides.end()) {
      tuning = it->second;
      usingAvatarOverride = true;
    }
  }

  // Check HMD off-head state
  bool offHeadMuted = false;
  if (cfg.autoCloseOnOffHead) {
    std::lock_guard<std::mutex> lk(hmdMu_);
    if (hmdActivity_ == "idle" || hmdActivity_ == "standby") {
      offHeadMuted = true;
    }
  }

  std::array<float, kUeCount> cooked = rawUe;

  if (offHeadMuted) {
    cooked.fill(0.0f);
    At(cooked, UeParam::EyeOpennessLeft) = 0.0f;
    At(cooked, UeParam::EyeOpennessRight) = 0.0f;
    FinalizeDerivedUeParams(cooked);
  } else {
    // Apply gaze scale & vertical offset
    At(cooked, UeParam::EyeLeftX) = ClampF(Get(cooked, UeParam::EyeLeftX) * tuning.gazeScaleX, -1.0f, 1.0f);
    At(cooked, UeParam::EyeRightX) = ClampF(Get(cooked, UeParam::EyeRightX) * tuning.gazeScaleX, -1.0f, 1.0f);
    At(cooked, UeParam::EyeLeftY) = ClampF(Get(cooked, UeParam::EyeLeftY) * tuning.gazeScaleY + tuning.gazeOffsetY, -1.0f, 1.0f);
    At(cooked, UeParam::EyeRightY) = ClampF(Get(cooked, UeParam::EyeRightY) * tuning.gazeScaleY + tuning.gazeOffsetY, -1.0f, 1.0f);

    // Apply blink sensitivity
    const float closedL = ClampF((1.0f - Get(cooked, UeParam::EyeOpennessLeft)) * tuning.blinkSensitivity, 0.0f, 1.0f);
    const float closedR = ClampF((1.0f - Get(cooked, UeParam::EyeOpennessRight)) * tuning.blinkSensitivity, 0.0f, 1.0f);
    At(cooked, UeParam::EyeOpennessLeft) = 1.0f - closedL;
    At(cooked, UeParam::EyeOpennessRight) = 1.0f - closedR;

    // Apply per-region gains to primary channels before deriving combined channels
    for (size_t i = 0; i < kUeCount; ++i) {
      const auto& meta = kUeMeta[i];
      if (!RegionEnabled(tuning, meta.region) ||
          (!cfg.eyeEnabled && (meta.region == UeRegion::EyeGaze || meta.region == UeRegion::EyeLid)) ||
          (!cfg.faceEnabled && meta.region != UeRegion::EyeGaze && meta.region != UeRegion::EyeLid)) {
        cooked[i] = (meta.id == UeParam::EyeOpennessLeft || meta.id == UeParam::EyeOpennessRight) ? 1.0f : 0.0f;
        continue;
      }
      float gain = 1.0f;
      if (meta.id == UeParam::JawOpen || meta.id == UeParam::JawLeft ||
          meta.id == UeParam::JawRight || meta.id == UeParam::JawForward) {
        gain = tuning.jawGain;
      } else if (meta.region == UeRegion::Mouth) {
        gain = tuning.mouthGain;
      } else if (meta.region == UeRegion::Brow) {
        gain = tuning.browGain;
      } else if (meta.region == UeRegion::Cheek) {
        gain = tuning.cheekGain;
      } else if (meta.region == UeRegion::Tongue) {
        gain = tuning.tongueGain;
      }
      if (gain != 1.0f) {
        cooked[i] = ClampF(cooked[i] * gain, meta.isSigned ? -1.0f : 0.0f, 1.0f);
      }
    }

    // Apply per-shape [min, max] output travel clamps before deriving combined & native channels
    ApplyShapeRanges(tuning, cooked, cfg.eyeEnabled, cfg.faceEnabled);

    FinalizeDerivedUeParams(cooked);

    // Apply 1€ adaptive filter per channel
    auto smoothToParams = [](float s, float& minCut, float& beta) {
      minCut = 12.0f * std::pow(0.08f, ClampF(s, 0.0f, 1.0f));
      beta = 0.02f + (1.0f - ClampF(s, 0.0f, 1.0f)) * 0.45f;
    };
    float eyeCut = 12.0f, eyeBeta = 0.45f;
    float faceCut = 12.0f, faceBeta = 0.45f;
    smoothToParams(tuning.eyeSmoothing, eyeCut, eyeBeta);
    smoothToParams(tuning.faceSmoothing, faceCut, faceBeta);

    for (size_t i = 0; i < kUeCount; ++i) {
      const auto& meta = kUeMeta[i];
      const bool isGaze = (meta.region == UeRegion::EyeGaze);
      const float sm = isGaze ? tuning.eyeSmoothing : tuning.faceSmoothing;
      if (sm > 0.001f) {
        cooked[i] = filters_[i].Filter(
            cooked[i], dtSec, isGaze ? eyeCut : faceCut, isGaze ? eyeBeta : faceBeta);
        cooked[i] = ClampF(cooked[i], meta.isSigned ? -1.0f : 0.0f, 1.0f);
      }
    }
  }

  // Emit OSC bundle unless paused
  bool sentPacket = false;
  if (!cfg.paused) {
    // 1) Decide VRChat native eye tracking OSC delta once for all output targets this frame.
    bool sendNativeVec = false;
    bool sendNativePitchYaw = false;
    bool sendNativeClosed = false;
    float lrVec[6]{0.0f, 0.0f, 1.0f, 0.0f, 0.0f, 1.0f};
    float lrpy[4]{0.0f, 0.0f, 0.0f, 0.0f};
    float closedAmt = 0.0f;

    if (cfg.sendVrcNativeEye && (cfg.eyeEnabled || offHeadMuted) && tuning.regionEyeGaze) {
      closedAmt = ClampF(
          1.0f - 0.5f * (Get(cooked, UeParam::EyeOpennessLeft) + Get(cooked, UeParam::EyeOpennessRight)),
          0.0f, 1.0f);

      const bool useVec = (nativeEyeVec != nullptr && nativeEyeVec->hasRawVec);
      if (useVec) {
        if (!offHeadMuted) {
          // Derive Unity +Z gaze rays from cooked/filtered EyeLeft/Right so /tracking/eye/LeftRightVec
          // honors eyeSmoothing, gazeScale, gazeOffsetY, shapeRanges, and BlinkGazeHold consistently.
          const float yawL = ClampF(Get(cooked, UeParam::EyeLeftX), -1.0f, 1.0f) * 45.0f;
          const float pitchL = ClampF(Get(cooked, UeParam::EyeLeftY), -1.0f, 1.0f) * 45.0f;
          const float yawR = ClampF(Get(cooked, UeParam::EyeRightX), -1.0f, 1.0f) * 45.0f;
          const float pitchR = ClampF(Get(cooked, UeParam::EyeRightY), -1.0f, 1.0f) * 45.0f;
          AnglesDegToUnityDir(yawL, pitchL, lrVec);
          AnglesDegToUnityDir(yawR, pitchR, lrVec + 3);
        }
        const float vecEps = std::max(0.002f, tuning.deadband);
        bool changed = !hasSentNativeEye_ || !lastNativeWasVec_;
        for (int i = 0; !changed && i < 6; ++i) {
          if (std::fabs(lrVec[i] - lastNativeVec_[i]) >= vecEps) changed = true;
        }
        if (changed) {
          sendNativeVec = true;
          std::memcpy(lastNativeVec_, lrVec, sizeof(lrVec));
          lastNativeWasVec_ = true;
        }
      } else {
        lrpy[0] = ClampF(-Get(cooked, UeParam::EyeLeftY) * 45.0f, -45.0f, 45.0f);
        lrpy[1] = ClampF(Get(cooked, UeParam::EyeLeftX) * 45.0f, -45.0f, 45.0f);
        lrpy[2] = ClampF(-Get(cooked, UeParam::EyeRightY) * 45.0f, -45.0f, 45.0f);
        lrpy[3] = ClampF(Get(cooked, UeParam::EyeRightX) * 45.0f, -45.0f, 45.0f);
        const float angEps = std::max(0.15f, tuning.deadband * 45.0f);
        if (!hasSentNativeEye_ || lastNativeWasVec_ ||
            std::fabs(lrpy[0] - lastNativePitchL_) >= angEps ||
            std::fabs(lrpy[1] - lastNativeYawL_) >= angEps ||
            std::fabs(lrpy[2] - lastNativePitchR_) >= angEps ||
            std::fabs(lrpy[3] - lastNativeYawR_) >= angEps) {
          sendNativePitchYaw = true;
          lastNativePitchL_ = lrpy[0];
          lastNativeYawL_ = lrpy[1];
          lastNativePitchR_ = lrpy[2];
          lastNativeYawR_ = lrpy[3];
          lastNativeWasVec_ = false;
        }
      }

      if (!hasSentNativeEye_ || std::fabs(closedAmt - lastNativeClosed_) >= std::max(0.004f, tuning.deadband)) {
        sendNativeClosed = true;
        lastNativeClosed_ = closedAmt;
      }
      hasSentNativeEye_ = true;
    }

    auto emitToTarget = [&](const std::string& host, int port, AvatarOscTable& table) {
      bundleWriter_.Reset();
      if (sendNativeVec) {
        bundleWriter_.WriteFloatArray("/tracking/eye/LeftRightVec", lrVec, 6);
      } else if (sendNativePitchYaw) {
        bundleWriter_.WriteFloatArray("/tracking/eye/LeftRightPitchYaw", lrpy, 4);
      }
      if (sendNativeClosed) {
        bundleWriter_.WriteFloat("/tracking/eye/EyesClosedAmount", closedAmt);
      }
      auto flushBundle = [&](OscBundleWriter& w) {
        if (!w.Empty()) {
          SendOscUdp(host, port, w.Data(), w.Size());
          sentPacket = true;
          w.Reset();
        }
      };
      table.EmitFrame(
          cooked, tuning.deadband, cfg.binaryEncoding, cfg.customRules, bundleWriter_, flushBundle,
          eyeValid && !offHeadMuted, faceValid && !offHeadMuted);
      flushBundle(bundleWriter_);
    };

    // 2) Send to all discovered loopback OSCQuery peers (e.g. VRChat-Client-XJBMocap-*, VRChat-Client-*).
    bool configuredTargetCovered = false;
    const bool cfgIsLoopback = (cfg.oscOutHost == "127.0.0.1" || cfg.oscOutHost == "localhost");
    for (auto& target : discoveredTargets_) {
      if (cfgIsLoopback && static_cast<int>(target.oscPort) == cfg.oscOutPort) {
        configuredTargetCovered = true;
      }
      emitToTarget("127.0.0.1", static_cast<int>(target.oscPort), target.table);
    }

    // 3) Keep configured manual oscOutHost:oscOutPort active when not already covered by OSCQuery discovery.
    if (!configuredTargetCovered) {
      emitToTarget(cfg.oscOutHost, cfg.oscOutPort, avatarTable_);
    }
  }

  const auto nowUs = std::chrono::duration<double, std::micro>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
  const double latencyMs = std::max(0.0, (nowUs - processStartUs) / 1000.0);

  // Publish live telemetry snapshot
  std::lock_guard<std::mutex> lk(telMu_);
  tel_.eyeValid = eyeValid;
  tel_.faceValid = faceValid;
  tel_.offHeadMuted = offHeadMuted;
  tel_.activeSource = sourceTag;
  tel_.activeEyeSource = eyeSourceTag;
  tel_.activeFaceSource = faceSourceTag;
  tel_.activePluginName =
      (eyeSourceTag == "osc" || faceSourceTag == "osc") ? customPluginName_ : std::string{};
  tel_.lastError = lastBindError_;
  tel_.usingAvatarOverride = usingAvatarOverride;
  tel_.processLatencyMs = tel_.processLatencyMs * 0.8 + latencyMs * 0.2;
  if (sentPacket) ++tel_.packetsSent;

  tel_.leftEyeX = Get(cooked, UeParam::EyeLeftX);
  tel_.leftEyeY = Get(cooked, UeParam::EyeLeftY);
  tel_.rightEyeX = Get(cooked, UeParam::EyeRightX);
  tel_.rightEyeY = Get(cooked, UeParam::EyeRightY);
  tel_.leftEyeOpen = Get(cooked, UeParam::EyeOpennessLeft);
  tel_.rightEyeOpen = Get(cooked, UeParam::EyeOpennessRight);
  tel_.leftEyeWide = Get(cooked, UeParam::EyeWideLeft);
  tel_.rightEyeWide = Get(cooked, UeParam::EyeWideRight);
  tel_.jawOpen = Get(cooked, UeParam::JawOpen);
  tel_.mouthSmile = 0.5f * (Get(cooked, UeParam::MouthCornerPullLeft) + Get(cooked, UeParam::MouthCornerPullRight));
  tel_.mouthFrown = 0.5f * (Get(cooked, UeParam::MouthFrownLeft) + Get(cooked, UeParam::MouthFrownRight));
  tel_.mouthPucker = Get(cooked, UeParam::LipPucker);
  tel_.cheekPuff = 0.5f * (Get(cooked, UeParam::CheekPuffLeft) + Get(cooked, UeParam::CheekPuffRight));
  tel_.browUp = 0.25f * (
      Get(cooked, UeParam::BrowInnerUpLeft) + Get(cooked, UeParam::BrowInnerUpRight) +
      Get(cooked, UeParam::BrowOuterUpLeft) + Get(cooked, UeParam::BrowOuterUpRight));
  tel_.browDown = 0.5f * (Get(cooked, UeParam::BrowDownLeft) + Get(cooked, UeParam::BrowDownRight));
  tel_.tongueOut = Get(cooked, UeParam::TongueOut);
}

void FaceTrackingEngine::WorkerLoop() {
  using Clock = std::chrono::steady_clock;
  running_.store(true, std::memory_order_release);

  ScopedHighResTimer highResTimer;
  FrameSendPacer pacer;
  bool oscQueryRunning = false;
  uint64_t appliedCfgVersion = 0;
  FaceTrackingConfig cfg{};

  auto lastVdTry = Clock::now() - std::chrono::seconds(5);
  auto lastVdFrame = Clock::now();
  auto lastPicoHookTry = Clock::now() - std::chrono::seconds(5);
  bool hadPicoHookAttempt = false;
  bool lastLoggedPicoHooked = false;
  std::string lastLoggedPicoDiag;
  uint64_t consumedPicoNativeSeq = 0;
  bool steamVrGazeWasLive = false;
  std::string requestedAvatar;
  auto lastAvatarScan = Clock::now() - std::chrono::seconds(5);
  auto lastVrcftCheck = Clock::now() - std::chrono::seconds(10);
  auto lastFrameTime = Clock::now();
  auto lastSourceActiveTime = Clock::now() - std::chrono::seconds(10);
  auto hzWindowStart = Clock::now();
  uint32_t inFramesWindow = 0;
  uint32_t outFramesWindow = 0;
  bool lastVrcftConflict = false;

  enum SrcId : size_t {
    SRC_OSC = 0,
    SRC_VD,
    SRC_SL,
    SRC_PICO,
    SRC_PICO_NATIVE,
    SRC_LIVELINK,
    SRC_MEOWFACE,
    SRC_BABBLE,
    SRC_COUNT
  };
  static constexpr const char* kSrcTags[SRC_COUNT] = {
      "osc", "vd", "steamlink", "pico", "pico_space_pro", "livelink", "meowface", "babble"
  };
  struct SourceSlot {
    std::array<float, kUeCount> ue{};
    bool eyeValid = false;
    bool faceValid = false;
    bool everReceived = false;
    Clock::time_point lastUpdate = Clock::now() - std::chrono::seconds(10);
  };
  std::array<SourceSlot, SRC_COUNT> slots{};

  while (!stop_.load(std::memory_order_acquire)) {
    bool reloadAvatar = false;
    bool forceSync = false;
    {
      std::lock_guard<std::mutex> lk(cfgMu_);
      if (cfgVersion_ != appliedCfgVersion) {
        cfg = cfg_;
        appliedCfgVersion = cfgVersion_;
      }
      reloadAvatar = reloadAvatarRequested_;
      reloadAvatarRequested_ = false;
      forceSync = forceFullSyncRequested_;
      forceFullSyncRequested_ = false;
    }

    const auto now = Clock::now();

    // Sync config header fields to telemetry even when disabled
    if (!cfg.enabled) {
      highResTimer.SetActive(false);
      pacer.Reset();
      if (steamVrEyeForwardEnabled_.exchange(false, std::memory_order_acq_rel) || steamVrGazeWasLive) {
        EmitSteamVrEyeGaze(PicoOpenVrGazeSample{});
        steamVrGazeWasLive = false;
      }
      if (hadPicoHookAttempt || PicoSdkHook::IsInstalled()) {
        PicoSdkHook::Uninstall();
        hadPicoHookAttempt = false;
      }
      lastPicoHookTry = now - std::chrono::seconds(5);
      lastLoggedPicoHooked = false;
      lastLoggedPicoDiag.clear();
      hasConsumedPicoNative_ = false;
      picoEyeProcessor_.Reset();
      workerHasPicoNativeEye_ = false;
      if (oscQueryRunning) {
        oscQuery_.Stop();
        oscQueryRunning = false;
      }
      discoveredTargets_.clear();
      syncedOscClientsGen_ = 0;
      CloseWakeSocket();
      CloseInputSockets();
      CloseVirtualDesktop();
      for (auto& sl : slots) sl.everReceived = false;
      {
        std::lock_guard<std::mutex> lk(telMu_);
        tel_.enabled = false;
        tel_.paused = cfg.paused;
        tel_.running = true;
        tel_.sourceMode = cfg.sourceMode;
        tel_.activeSource = "none";
        tel_.activeEyeSource = "none";
        tel_.activeFaceSource = "none";
        tel_.eyeValid = false;
        tel_.faceValid = false;
        tel_.inputHz = 0.0;
        tel_.oscOutHz = 0.0;
        tel_.oscQueryHttpPort = 0;
        tel_.oscQueryUdpPort = 0;
        tel_.oscQueryClients = 0;
        tel_.picoNativeEyeHooked = false;
        tel_.picoNativeEyeStreaming = false;
        tel_.picoSteamVrEyeInjected = false;
        tel_.picoHookModule.clear();
        tel_.picoHookDiag.clear();
        tel_.lastError.clear();
        tel_.config = cfg;
      }
      for (int k = 0; k < 4 && !stop_.load(std::memory_order_acquire); ++k) {
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
      }
      continue;
    }

    highResTimer.SetActive(true);
    OpenWakeSocket();

    // Start OSCQuery discovery server when enabled (worker thread exclusively owns oscQuery_)
    if (!oscQueryRunning && !stop_.load(std::memory_order_acquire)) {
      oscQueryRunning = oscQuery_.Start([this](const std::string& avId) {
        HandleAvatarChange(avId);
      });
    }
    SyncDiscoveredOscTargets();

    // Ensure UDP input & output sockets match current config
    EnsureSockets(cfg);
    const SourcePlan plan = ResolveSourcePlan(cfg);

    // Strictly explicit opt-in PICO Space Pro native 3D SDK hook lifecycle
    if (!plan.wantPicoNative) {
      if (steamVrEyeForwardEnabled_.exchange(false, std::memory_order_acq_rel) || steamVrGazeWasLive) {
        EmitSteamVrEyeGaze(PicoOpenVrGazeSample{});
        steamVrGazeWasLive = false;
      }
      if (hadPicoHookAttempt || PicoSdkHook::IsInstalled()) {
        PicoSdkHook::Uninstall();
        hadPicoHookAttempt = false;
      }
      lastPicoHookTry = now - std::chrono::seconds(5);
      lastLoggedPicoHooked = false;
      lastLoggedPicoDiag.clear();
      hasConsumedPicoNative_ = false;
      picoEyeProcessor_.Reset();
      workerHasPicoNativeEye_ = false;
    } else {
      if (!PicoSdkHook::IsInstalled() && (now - lastPicoHookTry) >= std::chrono::milliseconds(1500)) {
        lastPicoHookTry = now;
        hadPicoHookAttempt = true;
        PicoSdkHook::SetCallback(&FaceTrackingEngine::OnPicoNativeEyeSampleStatic, this);
        const PicoSdkHookStatus hookStatus = PicoSdkHook::TryInstall();
        const bool hookedNow = (hookStatus == PicoSdkHookStatus::Installed);
        const std::string diagNow = PicoSdkHook::LastDiagnostic();
        if (hookedNow != lastLoggedPicoHooked || diagNow != lastLoggedPicoDiag) {
          lastLoggedPicoHooked = hookedNow;
          lastLoggedPicoDiag = diagNow;
          if (!diagNow.empty()) {
            EmitLog(hookedNow ? 0 : 1, "pico_space_pro: " + diagNow);
          }
        }
      }
      const bool wantSteamVr = cfg.picoSteamVrEyeGaze && PicoSdkHook::IsInstalled();
      const bool prevForward = steamVrEyeForwardEnabled_.exchange(wantSteamVr, std::memory_order_acq_rel);
      if (prevForward && !wantSteamVr) {
        EmitSteamVrEyeGaze(PicoOpenVrGazeSample{});
        steamVrGazeWasLive = false;
      }
    }

    // Handle pending /avatar/change from OSCQuery
    std::string newAvatarId;
    bool avatarChanged = false;
    {
      std::lock_guard<std::mutex> lk(pendingAvatarMu_);
      if (hasPendingAvatar_) {
        newAvatarId = pendingAvatarId_;
        hasPendingAvatar_ = false;
        avatarChanged = true;
      }
    }
    if (avatarChanged) requestedAvatar = newAvatarId;
    if (reloadAvatar) {
      requestedAvatar.clear();
      oscQuery_.RequestRefreshClients();
    }
    if (avatarChanged || reloadAvatar || (!avatarTable_.Loaded() && now - lastAvatarScan >= std::chrono::seconds(2))) {
      lastAvatarScan = now;
      avatarTable_.Clear();
      avatarTable_.LoadFromVrchatDir(requestedAvatar);
      if (avatarTable_.Loaded()) requestedAvatar = avatarTable_.AvatarId();
      hasSentNativeEye_ = false;
      for (auto& f : filters_) f.Reset();
    }

    if (forceSync) {
      avatarTable_.InvalidateDelta();
      for (auto& dt : discoveredTargets_) dt.table.InvalidateDelta();
      hasSentNativeEye_ = false;
    }

    // Periodically check for VRCFaceTracking.exe conflict
    if ((now - lastVrcftCheck) >= std::chrono::seconds(5)) {
      lastVrcftCheck = now;
      lastVrcftConflict = CheckVrcftConflict();
    }

    // Try opening Virtual Desktop MMF if selected/auto; reopen if stale > 5s (e.g. VD Streamer restarted)
    if (!plan.wantVd) {
      CloseVirtualDesktop();
    } else if (vdView_ && (now - lastVdFrame) >= std::chrono::seconds(5)) {
      CloseVirtualDesktop();
      lastVdTry = now;
    } else if (!vdView_ && (now - lastVdTry) >= std::chrono::milliseconds(1500)) {
      lastVdTry = now;
      TryOpenVirtualDesktop();
      if (vdView_) lastVdFrame = now;
    }

    // Wait briefly for Virtual Desktop kernel event, UDP socket readability, self-wake, or pacer deadline
    const int64_t pendingWaitUs = pacer.PendingWaitUs(now, cfg.maxSendHz);
    int waitUs = (vdView_ != nullptr || plan.wantPicoNative) ? 4000 : 8000;
    if (pendingWaitUs == 0 || forceSync) {
      waitUs = 0;
    } else if (pendingWaitUs > 0) {
      waitUs = static_cast<int>(std::clamp<int64_t>(pendingWaitUs, 500, waitUs));
    }

    bool waited = (waitUs == 0);
    bool vdImmediateSignaled = false;
#ifdef _WIN32
    if (!waited && vdEventHandle_) {
      if (vdEventStuckSignaled_) {
        // Re-enable kernel event waiting only once the event actually becomes unsignaled.
        if (::WaitForSingleObject(static_cast<HANDLE>(vdEventHandle_), 0) == WAIT_TIMEOUT) {
          vdEventStuckSignaled_ = false;
        }
      }
      if (!vdEventStuckSignaled_) {
        const DWORD vdWaitMs = static_cast<DWORD>(std::clamp(waitUs / 1000, 1, 4));
        const auto waitStart = Clock::now();
        const DWORD wr = ::WaitForSingleObject(static_cast<HANDLE>(vdEventHandle_), vdWaitMs);
        const auto waitElapsedUs =
            std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - waitStart).count();
        if (wr == WAIT_OBJECT_0 && waitElapsedUs < 500) {
          vdImmediateSignaled = true;
        }
        waited = true;
      }
    }
#endif
    if (!waited) {
      fd_set rfds;
      FD_ZERO(&rfds);
#ifndef _WIN32
      intptr_t maxFd = -1;
#endif
      bool hasSock = false;
      auto addSock = [&](intptr_t s) {
        if (s != -1) {
#ifndef _WIN32
          if (s < 0 || s >= FD_SETSIZE) return;
          if (s > maxFd) maxFd = s;
#endif
          FD_SET(static_cast<NativeSocket>(s), &rfds);
          hasSock = true;
        }
      };
      addSock(sockWake_);
      addSock(sockSteamLink_);
      addSock(sockPico_);
      addSock(sockCustomOsc_);
      addSock(sockLiveLink_);
      addSock(sockMeowFace_);
      addSock(sockBabble_);
      if (hasSock) {
        timeval tv{};
        tv.tv_sec = 0;
        tv.tv_usec = waitUs;
#ifdef _WIN32
        ::select(0, &rfds, nullptr, nullptr, &tv);
#else
        ::select(static_cast<int>(maxFd + 1), &rfds, nullptr, nullptr, &tv);
#endif
      } else {
        std::this_thread::sleep_for(std::chrono::microseconds(waitUs));
      }
    }
    DrainWakeSocket();

    if (stop_.load(std::memory_order_acquire)) break;

    // Measure start of frame processing
    const auto frameNow = Clock::now();
    const double startUs = std::chrono::duration<double, std::micro>(frameNow.time_since_epoch()).count();

    bool anyNewFrame = false;
    bool vdGotFrame = false;
    bool picoUdpGotFrame = false;
    auto pollInto = [&](SrcId id, bool enabled, auto&& fn) {
      if (!enabled) return;
      bool ev = false;
      bool fv = false;
      std::array<float, kUeCount> tmp{};
      if (fn(ev, fv, tmp)) {
        slots[id].ue = tmp;
        slots[id].eyeValid = ev;
        slots[id].faceValid = fv;
        slots[id].everReceived = true;
        slots[id].lastUpdate = frameNow;
        anyNewFrame = true;
        if (id == SRC_VD) {
          lastVdFrame = frameNow;
          vdGotFrame = true;
        } else if (id == SRC_PICO) {
          picoUdpGotFrame = true;
        }
      }
    };

    pollInto(SRC_OSC, plan.wantOsc, [&](bool& e, bool& f, auto& u) { return DrainCustomOscUdp(e, f, u); });
    pollInto(SRC_VD, plan.wantVd, [&](bool& e, bool& f, auto& u) { return PollVirtualDesktop(e, f, u); });
    pollInto(SRC_SL, plan.wantSl, [&](bool& e, bool& f, auto& u) { return DrainSteamLinkUdp(e, f, u); });
    pollInto(SRC_PICO, plan.wantPico, [&](bool& e, bool& f, auto& u) { return DrainPicoUdp(e, f, u); });
    pollInto(SRC_LIVELINK, plan.wantMobile, [&](bool& e, bool& f, auto& u) { return DrainLiveLinkUdp(e, f, u); });
    pollInto(SRC_MEOWFACE, plan.wantMobile, [&](bool& e, bool& f, auto& u) { return DrainMeowFaceUdp(e, f, u); });
    pollInto(SRC_BABBLE, plan.wantBabble, [&](bool& e, bool& f, auto& u) { return DrainBabbleUdp(e, f, u); });

    // Consume latest PICO Space Pro native 3D eye sample if explicitly selected.
    bool picoNativeStreamAlive = false;
    if (plan.wantPicoNative) {
      PicoEyeSample nativeSample{};
      uint64_t seq = 0;
      int64_t sampleMs = 0;
      bool sampleValid = false;
      bool hasNewNative = false;
      {
        std::lock_guard<std::mutex> lk(picoNativeMu_);
        seq = picoNativeSeq_;
        sampleMs = latestPicoNativeMs_;
        sampleValid = latestPicoNativeValid_;
        if (seq != consumedPicoNativeSeq) {
          nativeSample = latestPicoNative_;
          hasNewNative = true;
        }
      }
      const int64_t nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
          frameNow.time_since_epoch()).count();
      picoNativeStreamAlive = sampleValid && sampleMs > 0 && (nowMs - sampleMs) <= 500;
      if (picoNativeStreamAlive) {
        steamVrGazeWasLive = true;
      } else {
        if (steamVrGazeWasLive && steamVrEyeForwardEnabled_.load(std::memory_order_acquire)) {
          EmitSteamVrEyeGaze(PicoOpenVrGazeSample{});
          steamVrGazeWasLive = false;
        }
        hasConsumedPicoNative_ = false;
        picoEyeProcessor_.Reset();
        workerHasPicoNativeEye_ = false;
      }
      if (hasNewNative) {
        consumedPicoNativeSeq = seq;
        lastConsumedPicoNative_ = nativeSample;
        hasConsumedPicoNative_ = true;
      }
      if (hasNewNative || (picoUdpGotFrame && picoNativeStreamAlive && hasConsumedPicoNative_)) {
        const bool shapesFresh = hasLastPicoShapes_ && (nowMs - lastPicoShapesMs_) <= 500;
        PicoSpaceProEyeInput eyeIn{};
        eyeIn.nativeEye = &lastConsumedPicoNative_;
        eyeIn.nativeFresh = picoNativeStreamAlive || hasNewNative;
        eyeIn.picoShapes = shapesFresh ? &lastPicoShapes_ : nullptr;
        eyeIn.shapesFresh = shapesFresh;
        eyeIn.nowMs = nowMs;

        const PicoSpaceProEyeOutput eyeOut = picoEyeProcessor_.Process(eyeIn);
        if (eyeOut.eyeValid) {
          std::array<float, 52> baseShapes{};
          if (shapesFresh) {
            baseShapes = lastPicoShapes_;
          }
          std::array<float, kUeCount> nativeUe{};
          MapPico52ToUe(baseShapes.data(), &eyeOut.gaze, nativeUe);
          slots[SRC_PICO_NATIVE].ue = nativeUe;
          slots[SRC_PICO_NATIVE].eyeValid = true;
          slots[SRC_PICO_NATIVE].faceValid = false;
          slots[SRC_PICO_NATIVE].everReceived = true;
          slots[SRC_PICO_NATIVE].lastUpdate = frameNow;
          workerPicoNativeEye_ = eyeOut.gaze;
          workerHasPicoNativeEye_ = eyeOut.gaze.hasRawVec;
          anyNewFrame = true;
        } else {
          slots[SRC_PICO_NATIVE].eyeValid = false;
          workerHasPicoNativeEye_ = false;
        }
      }
    } else {
      hasConsumedPicoNative_ = false;
      workerHasPicoNativeEye_ = false;
    }
    if (vdImmediateSignaled && !vdGotFrame) {
      // Kernel event stayed signaled with unchanged MMF contents (e.g. manual-reset event):
      // switch to bounded 4ms UDP select()/sleep pacing so CPU never spins at 0ms.
      vdEventStuckSignaled_ = true;
    }

    auto isFreshEye = [&](SrcId id) -> bool {
      return slots[id].everReceived && slots[id].eyeValid &&
             (frameNow - slots[id].lastUpdate) <= std::chrono::seconds(2);
    };
    auto isFreshFace = [&](SrcId id) -> bool {
      return slots[id].everReceived && slots[id].faceValid &&
             (frameNow - slots[id].lastUpdate) <= std::chrono::seconds(2);
    };

    auto pickFirst = [](const std::initializer_list<SrcId>& list, auto&& pred) -> int {
      for (SrcId id : list) {
        if (pred(id)) return static_cast<int>(id);
      }
      return -1;
    };

    auto isFreshPicoNativeEye = [&]() -> bool {
      return slots[SRC_PICO_NATIVE].everReceived && slots[SRC_PICO_NATIVE].eyeValid &&
             (frameNow - slots[SRC_PICO_NATIVE].lastUpdate) <= std::chrono::milliseconds(500);
    };

    int chosenEye = -1;
    if (plan.effEye == "vd") chosenEye = isFreshEye(SRC_VD) ? SRC_VD : -1;
    else if (plan.effEye == "steamlink") chosenEye = isFreshEye(SRC_SL) ? SRC_SL : -1;
    else if (plan.effEye == "pico") chosenEye = isFreshEye(SRC_PICO) ? SRC_PICO : -1;
    else if (plan.effEye == "pico_space_pro") {
      const bool nativeOwnsEye =
          picoNativeStreamAlive && hasConsumedPicoNative_ && lastConsumedPicoNative_.etPicoAvailable;
      if (isFreshPicoNativeEye()) chosenEye = SRC_PICO_NATIVE;
      else if (!nativeOwnsEye && isFreshEye(SRC_PICO)) chosenEye = SRC_PICO;  // Fallback to UDP 29765 when SDK hook unavailable/stale
    }
    else if (plan.effEye == "mobile") chosenEye = pickFirst({SRC_LIVELINK, SRC_MEOWFACE}, isFreshEye);
    else if (plan.effEye == "etvr" || plan.effEye == "osc") chosenEye = isFreshEye(SRC_OSC) ? SRC_OSC : -1;
    else if (plan.effEye == "auto") {
      chosenEye = pickFirst({SRC_OSC, SRC_VD, SRC_SL, SRC_PICO, SRC_LIVELINK, SRC_MEOWFACE}, isFreshEye);
    }

    int chosenFace = -1;
    if (plan.effFace == "vd") chosenFace = isFreshFace(SRC_VD) ? SRC_VD : -1;
    else if (plan.effFace == "steamlink") chosenFace = isFreshFace(SRC_SL) ? SRC_SL : -1;
    else if (plan.effFace == "pico") chosenFace = isFreshFace(SRC_PICO) ? SRC_PICO : -1;
    else if (plan.effFace == "mobile") chosenFace = pickFirst({SRC_LIVELINK, SRC_MEOWFACE}, isFreshFace);
    else if (plan.effFace == "babble") chosenFace = isFreshFace(SRC_BABBLE) ? SRC_BABBLE : -1;
    else if (plan.effFace == "osc") chosenFace = isFreshFace(SRC_OSC) ? SRC_OSC : -1;
    else if (plan.effFace == "auto") {
      if (cfg.sourceMode == "diy") {
        chosenFace = pickFirst({SRC_BABBLE, SRC_OSC, SRC_LIVELINK, SRC_MEOWFACE, SRC_VD, SRC_SL, SRC_PICO}, isFreshFace);
      } else {
        chosenFace = pickFirst({SRC_OSC, SRC_BABBLE, SRC_VD, SRC_SL, SRC_PICO, SRC_LIVELINK, SRC_MEOWFACE}, isFreshFace);
      }
    }

    const bool hasActiveSource = (chosenEye >= 0 || chosenFace >= 0);
    const bool gotFrame = anyNewFrame && hasActiveSource;

    if (gotFrame) {
      ++inFramesWindow;
      lastSourceActiveTime = frameNow;
      pacer.MarkPending();
      {
        std::lock_guard<std::mutex> lk(telMu_);
        ++tel_.packetsIn;
      }
    }

    if (hasActiveSource && pacer.TryConsume(frameNow, cfg.maxSendHz, forceSync)) {
      std::array<float, kUeCount> rawUe{};
      MixDualSourceUe(
          chosenEye >= 0 ? &slots[static_cast<size_t>(chosenEye)].ue : nullptr,
          chosenFace >= 0 ? &slots[static_cast<size_t>(chosenFace)].ue : nullptr,
          rawUe);
      const std::string eyeTag = (chosenEye >= 0) ? kSrcTags[chosenEye] : "none";
      const std::string faceTag = (chosenFace >= 0) ? kSrcTags[chosenFace] : "none";
      std::string sourceTag = "none";
      if (chosenEye >= 0 && chosenFace >= 0) {
        sourceTag = (chosenEye == chosenFace) ? eyeTag : (eyeTag + "+" + faceTag);
      } else if (chosenEye >= 0) {
        sourceTag = eyeTag;
      } else if (chosenFace >= 0) {
        sourceTag = faceTag;
      }

      const double dtSec = std::chrono::duration<double>(frameNow - lastFrameTime).count();
      lastFrameTime = frameNow;
      const EyeGazePair* nativeEyeVec =
          (chosenEye == SRC_PICO_NATIVE && workerHasPicoNativeEye_) ? &workerPicoNativeEye_ : nullptr;
      ProcessAndSendFrame(
          cfg, sourceTag, eyeTag, faceTag,
          chosenEye >= 0, chosenFace >= 0,
          rawUe, nativeEyeVec, dtSec, startUs);
      ++outFramesWindow;
    } else if (!hasActiveSource) {
      pacer.pending = false;
      if (forceSync) {
        // Push updated config snapshot immediately even if idle
        std::lock_guard<std::mutex> lk(telMu_);
        tel_.lastError = lastBindError_;
        tel_.config = cfg;
      }
    }

    const bool steamVrInjectedNow = [&]() {
      SteamVrEyeGazeStatusFn fn;
      {
        std::lock_guard<std::mutex> lk(steamVrSinkMu_);
        fn = steamVrEyeStatusFn_;
      }
      return fn ? fn() : false;
    }();
    const bool picoHookedNow = PicoSdkHook::IsInstalled();
    const std::string picoHookModNow = PicoSdkHook::HookedModuleName();
    const std::string picoHookDiagNow = plan.wantPicoNative ? PicoSdkHook::LastDiagnostic() : std::string{};
    const AvatarOscTable& displayTable =
        (avatarTable_.Loaded() || discoveredTargets_.empty())
            ? avatarTable_
            : discoveredTargets_.front().table;

    // Update 1-second rate counters and stale-source timeout
    const double winSec = std::chrono::duration<double>(frameNow - hzWindowStart).count();
    if (winSec >= 1.0) {
      const double inHz = static_cast<double>(inFramesWindow) / winSec;
      const double outHz = static_cast<double>(outFramesWindow) / winSec;
      inFramesWindow = 0;
      outFramesWindow = 0;
      hzWindowStart = frameNow;

      const bool sourceStale = (frameNow - lastSourceActiveTime) > std::chrono::seconds(2);
      std::lock_guard<std::mutex> lk(telMu_);
      tel_.enabled = cfg.enabled;
      tel_.paused = cfg.paused;
      tel_.running = true;
      tel_.sourceMode = cfg.sourceMode;
      tel_.vrcftConflict = lastVrcftConflict;
      tel_.oscQueryHttpPort = oscQuery_.HttpPort();
      tel_.oscQueryUdpPort = oscQuery_.UdpPort();
      tel_.oscQueryClients = static_cast<int>(discoveredTargets_.size());
      tel_.picoNativeEyeHooked = picoHookedNow;
      tel_.picoNativeEyeStreaming = picoNativeStreamAlive;
      tel_.picoSteamVrEyeInjected = steamVrInjectedNow;
      tel_.picoHookModule = picoHookModNow;
      tel_.picoHookDiag = picoHookDiagNow;
      tel_.avatarId = displayTable.AvatarId();
      tel_.avatarName = displayTable.AvatarName();
      tel_.matchedParams = displayTable.MatchedParams();
      tel_.totalAvatarParams = displayTable.TotalParams();
      tel_.binaryParams = displayTable.BinaryParamCount();
      tel_.inputHz = inHz;
      tel_.oscOutHz = outHz;
      tel_.lastError = lastBindError_;
      tel_.config = cfg;
      if (sourceStale) {
        tel_.activeSource = "none";
        tel_.activeEyeSource = "none";
        tel_.activeFaceSource = "none";
        tel_.eyeValid = false;
        tel_.faceValid = false;
        tel_.processLatencyMs = 0.0;
      }
    } else {
      // Keep fast-changing status fields fresh for UI toggles
      std::lock_guard<std::mutex> lk(telMu_);
      tel_.enabled = cfg.enabled;
      tel_.paused = cfg.paused;
      tel_.running = true;
      tel_.sourceMode = cfg.sourceMode;
      tel_.vrcftConflict = lastVrcftConflict;
      tel_.oscQueryHttpPort = oscQuery_.HttpPort();
      tel_.oscQueryUdpPort = oscQuery_.UdpPort();
      tel_.oscQueryClients = static_cast<int>(discoveredTargets_.size());
      tel_.picoNativeEyeHooked = picoHookedNow;
      tel_.picoNativeEyeStreaming = picoNativeStreamAlive;
      tel_.picoSteamVrEyeInjected = steamVrInjectedNow;
      tel_.picoHookModule = picoHookModNow;
      tel_.picoHookDiag = picoHookDiagNow;
      tel_.avatarId = displayTable.AvatarId();
      tel_.avatarName = displayTable.AvatarName();
      tel_.matchedParams = displayTable.MatchedParams();
      tel_.totalAvatarParams = displayTable.TotalParams();
      tel_.binaryParams = displayTable.BinaryParamCount();
      tel_.lastError = lastBindError_;
      tel_.config = cfg;
    }
  }

  highResTimer.SetActive(false);
  steamVrEyeForwardEnabled_.store(false, std::memory_order_release);
  PicoSdkHook::Uninstall();
  EmitSteamVrEyeGaze(PicoOpenVrGazeSample{});
  oscQuery_.Stop();
  CloseWakeSocket();
  CloseInputSockets();
  CloseOutSocket();
  CloseVirtualDesktop();
  running_.store(false, std::memory_order_release);
  {
    std::lock_guard<std::mutex> lk(telMu_);
    tel_.running = false;
  }
}

}  // namespace lh::face
