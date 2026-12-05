#include "openvr/face_tracking_engine.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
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

struct WinsockEnsure {
  WinsockEnsure() {
    WSADATA wsa{};
    ::WSAStartup(MAKEWORD(2, 2), &wsa);
  }
  ~WinsockEnsure() { ::WSACleanup(); }
};

void EnsureWinsockInit() {
  static WinsockEnsure sInit;
}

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
#else
using NativeSocket = int;
constexpr NativeSocket kInvalidSock = -1;

void EnsureWinsockInit() {}

void CloseNativeSock(intptr_t& s) {
  if (s >= 0) {
    ::close(static_cast<int>(s));
  }
  s = -1;
}

void SetSocketNonBlocking(NativeSocket s) {
  const int flags = ::fcntl(s, F_GETFL, 0);
  if (flags >= 0) ::fcntl(s, F_SETFL, flags | O_NONBLOCK);
}
#endif

float Sanitize(float v, float lo = 0.0f, float hi = 1.0f) {
  if (!std::isfinite(v)) return 0.0f;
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
  EnsureWinsockInit();
  NativeSocket s = ::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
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

  const float expL = ClampF(openL * 0.8f + (openL > 0.5f ? wideL * 0.2f * openL : 0.0f), 0.0f, 1.0f);
  const float expR = ClampF(openR * 0.8f + (openR > 0.5f ? wideR * 0.2f * openR : 0.0f), 0.0f, 1.0f);
  At(out, UeParam::EyeLidExpandedLeft) = expL;
  At(out, UeParam::EyeLidExpandedRight) = expR;

  At(out, UeParam::EyeLidExpandedSqueezeLeft) =
      (openL <= 0.08f && squintL > 0.01f) ? -squintL : expL;
  At(out, UeParam::EyeLidExpandedSqueezeRight) =
      (openR <= 0.08f && squintR > 0.01f) ? -squintR : expR;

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
  At(out, UeParam::EyeDilation) = 0.5f;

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

// ==================== FaceTrackingEngine ====================

FaceTrackingEngine::FaceTrackingEngine() {
  steamLinkUe_.fill(0.0f);
  steamLinkFb_.fill(0.0f);
  customOscUe_.fill(0.0f);
}

FaceTrackingEngine::~FaceTrackingEngine() {
  Stop();
}

void FaceTrackingEngine::Start(const FaceTrackingConfig& initialConfig) {
  Stop();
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
  stop_.store(true, std::memory_order_release);
  oscQuery_.Stop();
  if (worker_.joinable()) {
    worker_.join();
  }
  CloseInputSockets();
  CloseOutSocket();
  CloseVirtualDesktop();
  running_.store(false, std::memory_order_release);
}

void FaceTrackingEngine::UpdateConfig(const FaceTrackingConfig& cfg) {
  std::lock_guard<std::mutex> lk(cfgMu_);
  cfg_ = cfg;
  ++cfgVersion_;
  forceFullSyncRequested_ = true;
}

FaceTrackingConfig FaceTrackingEngine::Config() const {
  std::lock_guard<std::mutex> lk(cfgMu_);
  return cfg_;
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
  const std::string action = j.value("action", "");
  if (action.empty()) {
    if (errorOut) *errorOut = "missing action";
    return false;
  }

  std::string currentAvatarId;
  {
    std::lock_guard<std::mutex> lk(telMu_);
    currentAvatarId = tel_.avatarId;
  }

  std::lock_guard<std::mutex> lk(cfgMu_);
  if (action == "set_config") {
    const nlohmann::json& src = j.contains("config") && j["config"].is_object() ? j["config"] : j;
    if (!ApplyConfigPatch(src, cfg_, errorOut)) return false;
    ++cfgVersion_;
    forceFullSyncRequested_ = true;
    if (configDirtyOut) *configDirtyOut = true;
    return true;
  }
  if (action == "set_tuning") {
    const std::string scope = j.value("scope", "global");
    const nlohmann::json& patch = j.contains("tuning") && j["tuning"].is_object() ? j["tuning"] : j;
    if (scope == "avatar") {
      const std::string avId = j.value("avatarId", currentAvatarId);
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
    return true;
  }
  if (action == "clear_avatar_override") {
    const std::string avId = j.value("avatarId", currentAvatarId);
    if (!avId.empty()) {
      cfg_.avatarOverrides.erase(avId);
      ++cfgVersion_;
      forceFullSyncRequested_ = true;
      if (configDirtyOut) *configDirtyOut = true;
    }
    return true;
  }
  if (action == "reset_tuning") {
    const std::string scope = j.value("scope", "global");
    if (scope == "avatar" && !currentAvatarId.empty()) {
      cfg_.avatarOverrides[currentAvatarId] = FaceTuningParams{};
    } else {
      cfg_.globalTuning = FaceTuningParams{};
    }
    ++cfgVersion_;
    forceFullSyncRequested_ = true;
    if (configDirtyOut) *configDirtyOut = true;
    return true;
  }
  if (action == "set_paused") {
    cfg_.paused = j.value("paused", !cfg_.paused);
    ++cfgVersion_;
    if (configDirtyOut) *configDirtyOut = true;
    return true;
  }
  if (action == "set_custom_rules") {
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
    return true;
  }
  if (action == "reload_avatar") {
    reloadAvatarRequested_ = true;
    forceFullSyncRequested_ = true;
    return true;
  }
  if (action == "sync_now") {
    forceFullSyncRequested_ = true;
    return true;
  }

  if (errorOut) *errorOut = "unknown faceTracking action: " + action;
  return false;
}

void FaceTrackingEngine::HandleAvatarChange(const std::string& avatarId) {
  std::lock_guard<std::mutex> lk(pendingAvatarMu_);
  pendingAvatarId_ = avatarId;
  hasPendingAvatar_ = true;
}

void FaceTrackingEngine::CloseInputSockets() {
  CloseNativeSock(sockSteamLink_);
  boundSteamLinkPort_ = 0;
  CloseNativeSock(sockPico_);
  boundPicoPort_ = 0;
  CloseNativeSock(sockCustomOsc_);
  boundCustomOscPort_ = 0;
}

void FaceTrackingEngine::CloseOutSocket() {
  CloseNativeSock(sockOut_);
}

void FaceTrackingEngine::EnsureSockets(const FaceTrackingConfig& cfg) {
  EnsureWinsockInit();
  if (sockOut_ == -1) {
    NativeSocket s = ::socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (s != kInvalidSock) {
      SetSocketNonBlocking(s);
      sockOut_ = static_cast<intptr_t>(s);
    }
  }

  const bool wantSl = (cfg.sourceMode == "auto" || cfg.sourceMode == "steamlink");
  const bool wantPico = (cfg.sourceMode == "auto" || cfg.sourceMode == "pico");
  const bool wantOsc = (cfg.sourceMode == "auto" || cfg.sourceMode == "osc");

  if (!wantSl) {
    CloseNativeSock(sockSteamLink_);
    boundSteamLinkPort_ = 0;
  } else if (sockSteamLink_ == -1 || boundSteamLinkPort_ != cfg.steamLinkPort) {
    CloseNativeSock(sockSteamLink_);
    sockSteamLink_ = BindUdpPort(cfg.steamLinkPort);
    boundSteamLinkPort_ = (sockSteamLink_ != -1) ? cfg.steamLinkPort : 0;
  }

  if (!wantPico) {
    CloseNativeSock(sockPico_);
    boundPicoPort_ = 0;
  } else if (sockPico_ == -1 || boundPicoPort_ != cfg.picoPort) {
    CloseNativeSock(sockPico_);
    sockPico_ = BindUdpPort(cfg.picoPort);
    boundPicoPort_ = (sockPico_ != -1) ? cfg.picoPort : 0;
  }

  if (!wantOsc) {
    CloseNativeSock(sockCustomOsc_);
    boundCustomOscPort_ = 0;
  } else if (sockCustomOsc_ == -1 || boundCustomOscPort_ != cfg.customOscInPort) {
    CloseNativeSock(sockCustomOsc_);
    sockCustomOsc_ = BindUdpPort(cfg.customOscInPort, true);
    boundCustomOscPort_ = (sockCustomOsc_ != -1) ? cfg.customOscInPort : 0;
  }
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

    ParseOscPacket(buf, static_cast<size_t>(n), [&](const OscMessageView& msg) {
      if (msg.address == "/sl/eyeTrackedGazePoint" && msg.argCount >= 3) {
        const float x = msg.args[0].f;
        const float y = msg.args[1].f;
        const float z = std::max(0.05f, std::fabs(msg.args[2].f));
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
    if (DecodePicoUdpPacket(buf, static_cast<size_t>(n), shapes)) {
      gotAny = true;
    }
  }
  if (!gotAny) return false;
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
      } else {
        return;
      }

      UeParam param{};
      if (FindUeParamByName(std::string(stem), &param)) {
        const auto& meta = kUeMeta[static_cast<size_t>(param)];
        const float v = Sanitize(msg.args[0].f, meta.isSigned ? -1.0f : 0.0f, 1.0f);
        At(customOscUe_, param) = v;
        if (meta.region == UeRegion::EyeGaze || meta.region == UeRegion::EyeLid) {
          customHasEye_ = true;
        } else {
          customHasFace_ = true;
        }
        gotAny = true;
      }
    });
  }

  if (!gotAny) return false;
  FinalizeDerivedUeParams(customOscUe_);
  outUe = customOscUe_;
  outEyeValid = customHasEye_;
  outFaceValid = customHasFace_;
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
    bool eyeValid,
    bool faceValid,
    const std::array<float, kUeCount>& rawUe,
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
    bundleWriter_.Reset();

    // 1) VRChat native eye tracking OSC (works on ALL standard VRChat avatars without VRCFT prefab!)
    if (cfg.sendVrcNativeEye && (cfg.eyeEnabled || offHeadMuted) && tuning.regionEyeGaze) {
      const float lp = ClampF(-Get(cooked, UeParam::EyeLeftY) * 45.0f, -45.0f, 45.0f);
      const float ly = ClampF(Get(cooked, UeParam::EyeLeftX) * 45.0f, -45.0f, 45.0f);
      const float rp = ClampF(-Get(cooked, UeParam::EyeRightY) * 45.0f, -45.0f, 45.0f);
      const float ry = ClampF(Get(cooked, UeParam::EyeRightX) * 45.0f, -45.0f, 45.0f);
      const float closedAmt = ClampF(
          1.0f - 0.5f * (Get(cooked, UeParam::EyeOpennessLeft) + Get(cooked, UeParam::EyeOpennessRight)),
          0.0f, 1.0f);

      const float angEps = std::max(0.15f, tuning.deadband * 45.0f);
      if (!hasSentNativeEye_ ||
          std::fabs(lp - lastNativePitchL_) >= angEps ||
          std::fabs(ly - lastNativeYawL_) >= angEps ||
          std::fabs(rp - lastNativePitchR_) >= angEps ||
          std::fabs(ry - lastNativeYawR_) >= angEps) {
        const float lrpy[4] = {lp, ly, rp, ry};
        bundleWriter_.WriteFloatArray("/tracking/eye/LeftRightPitchYaw", lrpy, 4);
        lastNativePitchL_ = lp;
        lastNativeYawL_ = ly;
        lastNativePitchR_ = rp;
        lastNativeYawR_ = ry;
      }
      if (!hasSentNativeEye_ || std::fabs(closedAmt - lastNativeClosed_) >= std::max(0.004f, tuning.deadband)) {
        bundleWriter_.WriteFloat("/tracking/eye/EyesClosedAmount", closedAmt);
        lastNativeClosed_ = closedAmt;
      }
      hasSentNativeEye_ = true;
    }

    // 2) Full Unified Expressions v2 (binary 1/2/4/8/16/Negative + float + custom rules)
    avatarTable_.EmitFrame(cooked, tuning.deadband, cfg.binaryEncoding, cfg.customRules, bundleWriter_);

    if (!bundleWriter_.Empty()) {
      SendOscUdp(cfg.oscOutHost, cfg.oscOutPort, bundleWriter_.Data(), bundleWriter_.Size());
      sentPacket = true;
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
  tel_.activePluginName = (sourceTag == "osc") ? customPluginName_ : std::string{};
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

  bool oscQueryRunning = false;
  uint64_t appliedCfgVersion = 0;
  FaceTrackingConfig cfg{};

  auto lastVdTry = Clock::now() - std::chrono::seconds(5);
  auto lastVdFrame = Clock::now();
  std::string requestedAvatar;
  auto lastAvatarScan = Clock::now() - std::chrono::seconds(5);
  auto lastVrcftCheck = Clock::now() - std::chrono::seconds(10);
  auto lastSendTime = Clock::now() - std::chrono::seconds(1);
  auto lastFrameTime = Clock::now();
  auto lastSourceActiveTime = Clock::now() - std::chrono::seconds(10);
  auto hzWindowStart = Clock::now();
  uint32_t inFramesWindow = 0;
  uint32_t outFramesWindow = 0;
  bool lastVrcftConflict = false;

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
      if (oscQueryRunning) {
        oscQuery_.Stop();
        oscQueryRunning = false;
      }
      CloseInputSockets();
      CloseVirtualDesktop();
      {
        std::lock_guard<std::mutex> lk(telMu_);
        tel_.enabled = false;
        tel_.paused = cfg.paused;
        tel_.running = true;
        tel_.sourceMode = cfg.sourceMode;
        tel_.activeSource = "none";
        tel_.eyeValid = false;
        tel_.faceValid = false;
        tel_.inputHz = 0.0;
        tel_.oscOutHz = 0.0;
        tel_.oscQueryHttpPort = 0;
        tel_.oscQueryUdpPort = 0;
        tel_.config = cfg;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(80));
      continue;
    }

    // Start OSCQuery discovery server when enabled
    if (!oscQueryRunning) {
      oscQueryRunning = oscQuery_.Start([this](const std::string& avId) {
        HandleAvatarChange(avId);
      });
    }

    // Ensure UDP input & output sockets match current config
    EnsureSockets(cfg);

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
      hasSentNativeEye_ = false;
    }

    // Periodically check for VRCFaceTracking.exe conflict
    if ((now - lastVrcftCheck) >= std::chrono::seconds(5)) {
      lastVrcftCheck = now;
      lastVrcftConflict = CheckVrcftConflict();
    }

    // Try opening Virtual Desktop MMF if selected/auto; reopen if stale > 5s (e.g. VD Streamer restarted)
    const bool wantVd = (cfg.sourceMode == "auto" || cfg.sourceMode == "vd");
    if (!wantVd) {
      CloseVirtualDesktop();
    } else if (vdView_ && (now - lastVdFrame) >= std::chrono::seconds(5)) {
      CloseVirtualDesktop();
      lastVdTry = now;
    } else if (!vdView_ && (now - lastVdTry) >= std::chrono::milliseconds(1500)) {
      lastVdTry = now;
      TryOpenVirtualDesktop();
      if (vdView_) lastVdFrame = now;
    }

    // Wait briefly for either Virtual Desktop kernel event or UDP socket readability
    bool waited = false;
#ifdef _WIN32
    if (vdEventHandle_) {
      ::WaitForSingleObject(static_cast<HANDLE>(vdEventHandle_), 4);
      waited = true;
    }
#endif
    if (!waited) {
      fd_set rfds;
      FD_ZERO(&rfds);
      intptr_t maxFd = -1;
      auto addSock = [&](intptr_t s) {
        if (s != -1) {
          FD_SET(static_cast<NativeSocket>(s), &rfds);
          if (s > maxFd) maxFd = s;
        }
      };
      addSock(sockSteamLink_);
      addSock(sockPico_);
      addSock(sockCustomOsc_);
      if (maxFd != -1) {
        timeval tv{};
        tv.tv_sec = 0;
        tv.tv_usec = 8000;  // 8 ms max wait
        ::select(static_cast<int>(maxFd + 1), &rfds, nullptr, nullptr, &tv);
      } else {
        std::this_thread::sleep_for(std::chrono::milliseconds(8));
      }
    }

    if (stop_.load(std::memory_order_acquire)) break;

    // Measure start of frame processing
    const auto frameNow = Clock::now();
    const double startUs = std::chrono::duration<double, std::micro>(frameNow.time_since_epoch()).count();

    std::array<float, kUeCount> rawUe{};
    bool gotFrame = false;
    bool eyeValid = false;
    bool faceValid = false;
    std::string sourceTag = "none";

    // Priority order in "auto": Custom Plugin OSC -> Virtual Desktop -> Steam Link -> PICO Connect
    if ((cfg.sourceMode == "osc" || cfg.sourceMode == "auto") &&
        DrainCustomOscUdp(eyeValid, faceValid, rawUe)) {
      gotFrame = true;
      sourceTag = "osc";
    }
    if (!gotFrame && wantVd && PollVirtualDesktop(eyeValid, faceValid, rawUe)) {
      gotFrame = true;
      sourceTag = "vd";
      lastVdFrame = frameNow;
    }
    if (!gotFrame && (cfg.sourceMode == "steamlink" || cfg.sourceMode == "auto") &&
        DrainSteamLinkUdp(eyeValid, faceValid, rawUe)) {
      gotFrame = true;
      sourceTag = "steamlink";
    }
    if (!gotFrame && (cfg.sourceMode == "pico" || cfg.sourceMode == "auto") &&
        DrainPicoUdp(eyeValid, faceValid, rawUe)) {
      gotFrame = true;
      sourceTag = "pico";
    }

    if (gotFrame) {
      ++inFramesWindow;
      lastSourceActiveTime = frameNow;
      {
        std::lock_guard<std::mutex> lk(telMu_);
        ++tel_.packetsIn;
      }

      const double minIntervalSec = 1.0 / static_cast<double>(std::clamp(cfg.maxSendHz, 30, 120));
      const double sinceLastSend = std::chrono::duration<double>(frameNow - lastSendTime).count();
      if (sinceLastSend >= minIntervalSec || forceSync) {
        const double dtSec = std::chrono::duration<double>(frameNow - lastFrameTime).count();
        lastFrameTime = frameNow;
        lastSendTime = frameNow;
        ProcessAndSendFrame(cfg, sourceTag, eyeValid, faceValid, rawUe, dtSec, startUs);
        ++outFramesWindow;
      }
    } else if (forceSync) {
      // Push updated config snapshot immediately even if idle
      std::lock_guard<std::mutex> lk(telMu_);
      tel_.config = cfg;
    }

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
      tel_.avatarId = avatarTable_.AvatarId();
      tel_.avatarName = avatarTable_.AvatarName();
      tel_.matchedParams = avatarTable_.MatchedParams();
      tel_.totalAvatarParams = avatarTable_.TotalParams();
      tel_.binaryParams = avatarTable_.BinaryParamCount();
      tel_.inputHz = inHz;
      tel_.oscOutHz = outHz;
      tel_.config = cfg;
      if (sourceStale) {
        tel_.activeSource = "none";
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
      tel_.avatarId = avatarTable_.AvatarId();
      tel_.avatarName = avatarTable_.AvatarName();
      tel_.matchedParams = avatarTable_.MatchedParams();
      tel_.totalAvatarParams = avatarTable_.TotalParams();
      tel_.binaryParams = avatarTable_.BinaryParamCount();
      tel_.config = cfg;
    }
  }

  oscQuery_.Stop();
  CloseInputSockets();
  CloseOutSocket();
  CloseVirtualDesktop();
  running_.store(false, std::memory_order_release);
}

}  // namespace lh::face
