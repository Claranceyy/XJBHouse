#pragma once

#include <array>
#include <cmath>
#include <cstdint>
#include <initializer_list>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

namespace lh::face {

// Anatomical group for per-region mute/enable toggles in UI.
enum class UeRegion : uint8_t {
  EyeGaze = 0,
  EyeLid = 1,
  Brow = 2,
  Cheek = 3,
  Mouth = 4,
  Tongue = 5,
};

// VRCFT Unified Expressions v2 canonical parameter table.
// Covers standard VRChat FT v2 avatars (FT/v2/* and v2/*) as well as combined signed axes.
enum class UeParam : uint16_t {
  // Eye gaze (-1..1)
  EyeX = 0,
  EyeY,
  EyeLeftX,
  EyeLeftY,
  EyeRightX,
  EyeRightY,

  // Eye lids & squint
  EyeClosedLeft,
  EyeClosedRight,
  EyeOpennessLeft,
  EyeOpennessRight,
  EyeWideLeft,
  EyeWideRight,
  EyeSquintLeft,
  EyeSquintRight,
  EyeLidLeft,
  EyeLidRight,
  EyeLidExpandedLeft,
  EyeLidExpandedRight,
  EyeLidExpandedSqueezeLeft,
  EyeLidExpandedSqueezeRight,
  EyeDilation,

  // Brows
  BrowPinchLeft,
  BrowPinchRight,
  BrowLowererLeft,
  BrowLowererRight,
  BrowInnerUpLeft,
  BrowInnerUpRight,
  BrowOuterUpLeft,
  BrowOuterUpRight,
  BrowDownLeft,
  BrowDownRight,
  BrowExpressionLeft,
  BrowExpressionRight,

  // Nose & Cheeks
  NoseSneerLeft,
  NoseSneerRight,
  CheekSquintLeft,
  CheekSquintRight,
  CheekPuffLeft,
  CheekPuffRight,
  CheekSuckLeft,
  CheekSuckRight,
  CheekPuffSuckLeft,
  CheekPuffSuckRight,

  // Jaw
  JawOpen,
  JawLeft,
  JawRight,
  JawX,
  JawForward,
  JawZ,
  MouthClosed,
  JawOpenApe,

  // Lips & Mouth
  LipSuckUpperLeft,
  LipSuckUpperRight,
  LipSuckLowerLeft,
  LipSuckLowerRight,
  LipSuckUpper,
  LipSuckLower,
  LipFunnelUpperLeft,
  LipFunnelUpperRight,
  LipFunnelLowerLeft,
  LipFunnelLowerRight,
  LipFunnelUpper,
  LipFunnelLower,
  LipPuckerUpperLeft,
  LipPuckerUpperRight,
  LipPuckerLowerLeft,
  LipPuckerLowerRight,
  LipPucker,
  MouthUpperUpLeft,
  MouthUpperUpRight,
  MouthLowerDownLeft,
  MouthLowerDownRight,
  MouthUpperUp,
  MouthLowerDown,
  MouthUpperDeepenLeft,
  MouthUpperDeepenRight,
  MouthUpperLeft,
  MouthUpperRight,
  MouthLowerLeft,
  MouthLowerRight,
  MouthUpperX,
  MouthLowerX,
  MouthX,
  MouthCornerPullLeft,
  MouthCornerPullRight,
  MouthCornerSlantLeft,
  MouthCornerSlantRight,
  MouthFrownLeft,
  MouthFrownRight,
  MouthStretchLeft,
  MouthStretchRight,
  MouthDimpleLeft,
  MouthDimpleRight,
  MouthRaiserUpper,
  MouthRaiserLower,
  MouthPressLeft,
  MouthPressRight,
  MouthTightenerLeft,
  MouthTightenerRight,
  SmileFrownLeft,
  SmileFrownRight,
  SmileSadLeft,
  SmileSadRight,

  // Tongue
  TongueOut,
  TongueX,
  TongueY,
  TongueRoll,
  TongueArchY,
  TongueShape,
  TongueTwistLeft,
  TongueTwistRight,

  // Combined / bilateral convenience channels (widely used by VRCFT v2/v1 & Booth avatars)
  EyeClosed,
  EyeOpenness,
  EyeWide,
  EyeSquint,
  EyeLid,
  EyeLidExpanded,
  EyeLidExpandedSqueeze,
  BrowDown,
  BrowInnerUp,
  BrowOuterUp,
  BrowExpression,
  NoseSneer,
  CheekSquint,
  CheekPuff,
  CheekSuck,
  CheekPuffSuck,
  SmileFrown,
  SmileSad,
  MouthSmile,
  MouthFrown,
  MouthStretch,
  MouthDimple,
  MouthPress,
  MouthTightener,
  LipFunnel,

  Count
};

inline constexpr size_t kUeCount = static_cast<size_t>(UeParam::Count);

struct UeParamMeta {
  UeParam id;
  const char* name;      // Canonical VRCFT v2 suffix (e.g. "EyeLidExpandedSqueezeLeft")
  const char* alias1;    // Optional secondary alias (e.g. legacy v1 or alternate spelling)
  const char* alias2;    // Optional third alias
  UeRegion region;
  bool isSigned;         // true -> [-1, 1], false -> [0, 1]
};

inline constexpr std::array<UeParamMeta, kUeCount> kUeMeta = {{
  {UeParam::EyeX, "EyeX", "EyesX", nullptr, UeRegion::EyeGaze, true},
  {UeParam::EyeY, "EyeY", "EyesY", nullptr, UeRegion::EyeGaze, true},
  {UeParam::EyeLeftX, "EyeLeftX", "LeftEyeX", nullptr, UeRegion::EyeGaze, true},
  {UeParam::EyeLeftY, "EyeLeftY", "LeftEyeY", nullptr, UeRegion::EyeGaze, true},
  {UeParam::EyeRightX, "EyeRightX", "RightEyeX", nullptr, UeRegion::EyeGaze, true},
  {UeParam::EyeRightY, "EyeRightY", "RightEyeY", nullptr, UeRegion::EyeGaze, true},

  {UeParam::EyeClosedLeft, "EyeClosedLeft", "LeftEyeClosed", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeClosedRight, "EyeClosedRight", "RightEyeClosed", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeOpennessLeft, "EyeOpennessLeft", "LeftEyeOpenness", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeOpennessRight, "EyeOpennessRight", "RightEyeOpenness", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeWideLeft, "EyeWideLeft", "LeftEyeWiden", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeWideRight, "EyeWideRight", "RightEyeWiden", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeSquintLeft, "EyeSquintLeft", "LeftEyeSqueeze", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeSquintRight, "EyeSquintRight", "RightEyeSqueeze", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeLidLeft, "EyeLidLeft", "LeftEyeLid", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeLidRight, "EyeLidRight", "RightEyeLid", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeLidExpandedLeft, "EyeLidExpandedLeft", "LeftEyeLidExpanded", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeLidExpandedRight, "EyeLidExpandedRight", "RightEyeLidExpanded", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeLidExpandedSqueezeLeft, "EyeLidExpandedSqueezeLeft", "LeftEyeLidExpandedSqueeze", nullptr, UeRegion::EyeLid, true},
  {UeParam::EyeLidExpandedSqueezeRight, "EyeLidExpandedSqueezeRight", "RightEyeLidExpandedSqueeze", nullptr, UeRegion::EyeLid, true},
  {UeParam::EyeDilation, "EyeDilation", "EyesDilation", "PupilDilation", UeRegion::EyeGaze, false},

  {UeParam::BrowPinchLeft, "BrowPinchLeft", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowPinchRight, "BrowPinchRight", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowLowererLeft, "BrowLowererLeft", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowLowererRight, "BrowLowererRight", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowInnerUpLeft, "BrowInnerUpLeft", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowInnerUpRight, "BrowInnerUpRight", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowOuterUpLeft, "BrowOuterUpLeft", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowOuterUpRight, "BrowOuterUpRight", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowDownLeft, "BrowDownLeft", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowDownRight, "BrowDownRight", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowExpressionLeft, "BrowExpressionLeft", nullptr, nullptr, UeRegion::Brow, true},
  {UeParam::BrowExpressionRight, "BrowExpressionRight", nullptr, nullptr, UeRegion::Brow, true},

  {UeParam::NoseSneerLeft, "NoseSneerLeft", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::NoseSneerRight, "NoseSneerRight", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekSquintLeft, "CheekSquintLeft", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekSquintRight, "CheekSquintRight", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekPuffLeft, "CheekPuffLeft", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekPuffRight, "CheekPuffRight", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekSuckLeft, "CheekSuckLeft", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekSuckRight, "CheekSuckRight", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekPuffSuckLeft, "CheekPuffSuckLeft", nullptr, nullptr, UeRegion::Cheek, true},
  {UeParam::CheekPuffSuckRight, "CheekPuffSuckRight", nullptr, nullptr, UeRegion::Cheek, true},

  {UeParam::JawOpen, "JawOpen", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::JawLeft, "JawLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::JawRight, "JawRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::JawX, "JawX", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::JawForward, "JawForward", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::JawZ, "JawZ", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::MouthClosed, "MouthClosed", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::JawOpenApe, "JawOpenApe", "MouthApeShape", nullptr, UeRegion::Mouth, false},

  {UeParam::LipSuckUpperLeft, "LipSuckUpperLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipSuckUpperRight, "LipSuckUpperRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipSuckLowerLeft, "LipSuckLowerLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipSuckLowerRight, "LipSuckLowerRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipSuckUpper, "LipSuckUpper", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipSuckLower, "LipSuckLower", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipFunnelUpperLeft, "LipFunnelUpperLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipFunnelUpperRight, "LipFunnelUpperRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipFunnelLowerLeft, "LipFunnelLowerLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipFunnelLowerRight, "LipFunnelLowerRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipFunnelUpper, "LipFunnelUpper", "MouthFunnel", nullptr, UeRegion::Mouth, false},
  {UeParam::LipFunnelLower, "LipFunnelLower", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipPuckerUpperLeft, "LipPuckerUpperLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipPuckerUpperRight, "LipPuckerUpperRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipPuckerLowerLeft, "LipPuckerLowerLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipPuckerLowerRight, "LipPuckerLowerRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipPucker, "LipPucker", "MouthPucker", nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperUpLeft, "MouthUpperUpLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperUpRight, "MouthUpperUpRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthLowerDownLeft, "MouthLowerDownLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthLowerDownRight, "MouthLowerDownRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperUp, "MouthUpperUp", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthLowerDown, "MouthLowerDown", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperDeepenLeft, "MouthUpperDeepenLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperDeepenRight, "MouthUpperDeepenRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperLeft, "MouthUpperLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperRight, "MouthUpperRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthLowerLeft, "MouthLowerLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthLowerRight, "MouthLowerRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthUpperX, "MouthUpperX", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::MouthLowerX, "MouthLowerX", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::MouthX, "MouthX", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::MouthCornerPullLeft, "MouthCornerPullLeft", "MouthSmileLeft", nullptr, UeRegion::Mouth, false},
  {UeParam::MouthCornerPullRight, "MouthCornerPullRight", "MouthSmileRight", nullptr, UeRegion::Mouth, false},
  {UeParam::MouthCornerSlantLeft, "MouthCornerSlantLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthCornerSlantRight, "MouthCornerSlantRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthFrownLeft, "MouthFrownLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthFrownRight, "MouthFrownRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthStretchLeft, "MouthStretchLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthStretchRight, "MouthStretchRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthDimpleLeft, "MouthDimpleLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthDimpleRight, "MouthDimpleRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthRaiserUpper, "MouthRaiserUpper", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthRaiserLower, "MouthRaiserLower", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthPressLeft, "MouthPressLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthPressRight, "MouthPressRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthTightenerLeft, "MouthTightenerLeft", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthTightenerRight, "MouthTightenerRight", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::SmileFrownLeft, "SmileFrownLeft", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::SmileFrownRight, "SmileFrownRight", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::SmileSadLeft, "SmileSadLeft", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::SmileSadRight, "SmileSadRight", nullptr, nullptr, UeRegion::Mouth, true},

  {UeParam::TongueOut, "TongueOut", "TongueLongStep1", nullptr, UeRegion::Tongue, false},
  {UeParam::TongueX, "TongueX", nullptr, nullptr, UeRegion::Tongue, true},
  {UeParam::TongueY, "TongueY", nullptr, nullptr, UeRegion::Tongue, true},
  {UeParam::TongueRoll, "TongueRoll", nullptr, nullptr, UeRegion::Tongue, false},
  {UeParam::TongueArchY, "TongueArchY", nullptr, nullptr, UeRegion::Tongue, true},
  {UeParam::TongueShape, "TongueShape", nullptr, nullptr, UeRegion::Tongue, false},
  {UeParam::TongueTwistLeft, "TongueTwistLeft", nullptr, nullptr, UeRegion::Tongue, false},
  {UeParam::TongueTwistRight, "TongueTwistRight", nullptr, nullptr, UeRegion::Tongue, false},

  {UeParam::EyeClosed, "EyeClosed", "EyesClosed", "EyesClosedAmount", UeRegion::EyeLid, false},
  {UeParam::EyeOpenness, "EyeOpenness", "EyesOpenness", "EyeOpen", UeRegion::EyeLid, false},
  {UeParam::EyeWide, "EyeWide", "EyesWiden", "EyeWiden", UeRegion::EyeLid, false},
  {UeParam::EyeSquint, "EyeSquint", "EyesSqueeze", "EyeSqueeze", UeRegion::EyeLid, false},
  {UeParam::EyeLid, "EyeLid", "EyesLid", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeLidExpanded, "EyeLidExpanded", "EyesLidExpanded", nullptr, UeRegion::EyeLid, false},
  {UeParam::EyeLidExpandedSqueeze, "EyeLidExpandedSqueeze", "EyesLidExpandedSqueeze", nullptr, UeRegion::EyeLid, true},
  {UeParam::BrowDown, "BrowDown", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowInnerUp, "BrowInnerUp", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowOuterUp, "BrowOuterUp", nullptr, nullptr, UeRegion::Brow, false},
  {UeParam::BrowExpression, "BrowExpression", nullptr, nullptr, UeRegion::Brow, true},
  {UeParam::NoseSneer, "NoseSneer", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekSquint, "CheekSquint", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekPuff, "CheekPuff", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekSuck, "CheekSuck", nullptr, nullptr, UeRegion::Cheek, false},
  {UeParam::CheekPuffSuck, "CheekPuffSuck", nullptr, nullptr, UeRegion::Cheek, true},
  {UeParam::SmileFrown, "SmileFrown", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::SmileSad, "SmileSad", nullptr, nullptr, UeRegion::Mouth, true},
  {UeParam::MouthSmile, "MouthSmile", "MouthCornerPull", nullptr, UeRegion::Mouth, false},
  {UeParam::MouthFrown, "MouthFrown", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthStretch, "MouthStretch", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthDimple, "MouthDimple", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthPress, "MouthPress", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::MouthTightener, "MouthTightener", nullptr, nullptr, UeRegion::Mouth, false},
  {UeParam::LipFunnel, "LipFunnel", "MouthFunnel", nullptr, UeRegion::Mouth, false},
}};

inline std::string NormalizeParamKey(std::string_view raw) {
  std::string out;
  out.reserve(raw.size());
  for (unsigned char ch : raw) {
    if (ch == '_' || ch == '-' || ch == ' ') continue;
    if (ch >= 'A' && ch <= 'Z') out.push_back(static_cast<char>(ch - 'A' + 'a'));
    else out.push_back(static_cast<char>(ch));
  }
  return out;
}

inline bool FindUeParamByName(const std::string& name, UeParam* outParam) {
  // 1) Fast exact canonical / primary alias lookup
  for (const auto& m : kUeMeta) {
    if (name == m.name ||
        (m.alias1 && name == m.alias1) ||
        (m.alias2 && name == m.alias2)) {
      if (outParam) *outParam = m.id;
      return true;
    }
  }
  // 2) Case- & separator-insensitive community lookup (ARKit 52, SRanipal, VRCFT v1, Babble)
  const std::string norm = NormalizeParamKey(name);
  if (norm.empty()) return false;
  for (const auto& m : kUeMeta) {
    if (norm == NormalizeParamKey(m.name) ||
        (m.alias1 && norm == NormalizeParamKey(m.alias1)) ||
        (m.alias2 && norm == NormalizeParamKey(m.alias2))) {
      if (outParam) *outParam = m.id;
      return true;
    }
  }
  struct CommunityAlias {
    const char* key;
    UeParam id;
  };
  static constexpr CommunityAlias kCommunityAliases[] = {
    // Eye gaze / lids (SRanipal, ARKit, VRCFT v1)
    {"eyeblinkleft", UeParam::EyeClosedLeft},
    {"eyeblinkright", UeParam::EyeClosedRight},
    {"eyeleftblink", UeParam::EyeClosedLeft},
    {"eyerightblink", UeParam::EyeClosedRight},
    {"eyeopenleft", UeParam::EyeOpennessLeft},
    {"eyeopenright", UeParam::EyeOpennessRight},
    {"eyelookoutleft", UeParam::EyeLeftX},
    {"eyelookoutright", UeParam::EyeRightX},
    {"eyewideleft", UeParam::EyeWideLeft},
    {"eyewideright", UeParam::EyeWideRight},
    {"eyeleftwide", UeParam::EyeWideLeft},
    {"eyerightwide", UeParam::EyeWideRight},
    {"eyeleftsqueeze", UeParam::EyeSquintLeft},
    {"eyerightsqueeze", UeParam::EyeSquintRight},
    {"eyesquintleft", UeParam::EyeSquintLeft},
    {"eyesquintright", UeParam::EyeSquintRight},
    {"eyelidsleft", UeParam::EyeLidLeft},
    {"eyelidsright", UeParam::EyeLidRight},
    // Brows (ARKit / Babble / SRanipal)
    {"browdownleft", UeParam::BrowDownLeft},
    {"browdownright", UeParam::BrowDownRight},
    {"browinnerup", UeParam::BrowInnerUp},
    {"browouterupleft", UeParam::BrowOuterUpLeft},
    {"browouterupright", UeParam::BrowOuterUpRight},
    // Cheeks & Nose (ARKit / SRanipal)
    {"cheekpuff", UeParam::CheekPuff},
    {"cheeksuck", UeParam::CheekSuck},
    {"cheeksquintleft", UeParam::CheekSquintLeft},
    {"cheeksquintright", UeParam::CheekSquintRight},
    {"nosesneerleft", UeParam::NoseSneerLeft},
    {"nosesneerright", UeParam::NoseSneerRight},
    // Jaw & Mouth (ARKit / SRanipal / VRCFT v1 / Babble)
    {"mouthclose", UeParam::MouthClosed},
    {"mouthclosed", UeParam::MouthClosed},
    {"mouthapeshape", UeParam::JawOpenApe},
    {"mouthfunnel", UeParam::LipFunnel},
    {"mouthpucker", UeParam::LipPucker},
    {"mouthpout", UeParam::LipPucker},
    {"mouthleft", UeParam::MouthUpperLeft},
    {"mouthright", UeParam::MouthUpperRight},
    {"mouthsmileleft", UeParam::MouthCornerPullLeft},
    {"mouthsmileright", UeParam::MouthCornerPullRight},
    {"mouthfrownleft", UeParam::MouthFrownLeft},
    {"mouthfrownright", UeParam::MouthFrownRight},
    {"mouthdimpleleft", UeParam::MouthDimpleLeft},
    {"mouthdimpleright", UeParam::MouthDimpleRight},
    {"mouthstretchleft", UeParam::MouthStretchLeft},
    {"mouthstretchright", UeParam::MouthStretchRight},
    {"mouthrollupper", UeParam::LipSuckUpper},
    {"mouthrolllower", UeParam::LipSuckLower},
    {"mouthshrugupper", UeParam::MouthRaiserUpper},
    {"mouthshruglower", UeParam::MouthRaiserLower},
    {"mouthupperoverturn", UeParam::LipFunnelUpper},
    {"mouthloweroverturn", UeParam::LipFunnelLower},
    {"mouthupperinside", UeParam::LipSuckUpper},
    {"mouthlowerinside", UeParam::LipSuckLower},
    {"mouthupperupleft", UeParam::MouthUpperUpLeft},
    {"mouthupperupright", UeParam::MouthUpperUpRight},
    {"mouthlowerdownleft", UeParam::MouthLowerDownLeft},
    {"mouthlowerdownright", UeParam::MouthLowerDownRight},
    {"mouthpressleft", UeParam::MouthPressLeft},
    {"mouthpressright", UeParam::MouthPressRight},
    // Tongue (SRanipal / ARKit / VRCFT v1)
    {"tonguelongstep1", UeParam::TongueOut},
    {"tonguelongstep2", UeParam::TongueOut},
    {"tongueup", UeParam::TongueY},
    {"tongueright", UeParam::TongueX},
  };
  for (const auto& a : kCommunityAliases) {
    if (norm == a.key) {
      if (outParam) *outParam = a.id;
      return true;
    }
  }
  return false;
}

// Per-shape output travel clamp [min, max] (in [-1, 1] for signed gaze axes, [0, 1] for weights).
struct FaceShapeRange {
  float min = 0.0f;
  float max = 1.0f;
};

inline bool IsSignedShapeRangeKey(std::string_view key) {
  return key == "eyeGazeX" || key == "eyeGazeY";
}

inline bool IsValidShapeRangeKey(std::string_view key) {
  return key == "eyeGazeX" || key == "eyeGazeY" ||
         key == "eyeOpenness" || key == "eyeWide" || key == "eyeSquint" ||
         key == "browUp" || key == "browDown" ||
         key == "jawOpen" || key == "mouthSmile" || key == "mouthFrown" ||
         key == "lipPucker" || key == "cheekPuff" || key == "tongueOut";
}

// Per-tuning profile (used both for global defaults and per-avatar overrides).
struct FaceTuningParams {
  float eyeSmoothing = 0.25f;         // 0..1 One-Euro smoothing for gaze
  float faceSmoothing = 0.12f;        // 0..1 One-Euro smoothing for face weights
  float blinkSensitivity = 1.0f;      // 0.5..2.0
  float gazeScaleX = 1.0f;            // 0.5..2.0
  float gazeScaleY = 1.0f;            // 0.5..2.0
  float gazeOffsetY = 0.0f;           // -0.4..0.4
  float jawGain = 1.0f;               // 0.5..2.0
  float mouthGain = 1.0f;             // 0.5..2.0
  float browGain = 1.0f;              // 0.5..2.0
  float cheekGain = 1.0f;             // 0.5..2.0
  float tongueGain = 1.0f;            // 0.5..2.0
  float deadband = 0.005f;            // 0..0.05 delta quantization threshold
  bool regionEyeGaze = true;
  bool regionEyeLid = true;
  bool regionBrow = true;
  bool regionCheek = true;
  bool regionMouth = true;
  bool regionTongue = true;
  std::unordered_map<std::string, FaceShapeRange> shapeRanges;
};

// Declarative zero-crash custom mapping rule (loaded from imported JSON rule packs).
struct FaceCustomRule {
  std::string id;
  std::string packName;
  std::string sourceParam;     // UE v2 name (e.g. "JawOpen", "EyeClosedLeft")
  std::string targetAddress;   // Full OSC path (e.g. "/avatar/parameters/MyMouth")
  float scale = 1.0f;
  float offset = 0.0f;
  float clampMin = -1.0f;
  float clampMax = 1.0f;
  bool invert = false;
  bool asBool = false;
  float boolThreshold = 0.5f;
  bool enabled = true;
};

// Persistent face tracking configuration stored in %APPDATA%/lh/settings.json["faceTracking"].
struct FaceTrackingConfig {
  bool enabled = false;
  bool eyeEnabled = true;
  bool faceEnabled = true;
  std::string sourceMode = "auto";    // "auto" | "vd" | "steamlink" | "pico" | "pico_space_pro" | "mobile" | "diy" | "osc"
  std::string eyeSource = "auto";     // "auto" | "vd" | "steamlink" | "pico" | "pico_space_pro" | "mobile" | "etvr" | "osc" | "none"
  std::string faceSource = "auto";    // "auto" | "vd" | "steamlink" | "pico" | "mobile" | "babble" | "osc" | "none"
  std::string oscOutHost = "127.0.0.1";
  int oscOutPort = 9000;
  int steamLinkPort = 9015;
  int picoPort = 29765;
  int customOscInPort = 9025;
  int liveLinkPort = 11111;
  int meowFacePort = 21412;
  int babblePort = 8888;
  bool customOscAllowLan = false;
  bool sendVrcNativeEye = true;
  bool picoSteamVrEyeGaze = true;
  bool autoCloseOnOffHead = true;
  bool binaryEncoding = true;
  bool usePerAvatarConfig = true;
  bool paused = false;
  int maxSendHz = 90;
  FaceTuningParams globalTuning{};
  std::unordered_map<std::string, FaceTuningParams> avatarOverrides;
  std::vector<FaceCustomRule> customRules;
};

// Live telemetry snapshot pushed to xjbhouse-ui at ~20 Hz (zero re-render canvas feed).
struct FaceTrackingTelemetry {
  bool enabled = false;
  bool paused = false;
  bool running = false;
  bool eyeValid = false;
  bool faceValid = false;
  bool offHeadMuted = false;
  bool vrcftConflict = false;
  std::string sourceMode = "auto";
  std::string activeSource = "none";       // summary tag: "none"|"vd"|"steamlink"|"pico"|"livelink"|"meowface"|"babble"|"osc"|"vd+babble"...
  std::string activeEyeSource = "none";    // active eye input source
  std::string activeFaceSource = "none";   // active mouth/face input source
  std::string activePluginName;
  std::string avatarId;
  std::string avatarName;
  int matchedParams = 0;
  int totalAvatarParams = 0;
  int binaryParams = 0;
  int oscQueryHttpPort = 0;
  int oscQueryUdpPort = 0;
  int oscQueryClients = 0;
  bool picoNativeEyeHooked = false;
  bool picoNativeEyeStreaming = false;
  bool picoSteamVrEyeInjected = false;
  std::string picoHookModule;
  std::string picoHookDiag;
  double inputHz = 0.0;
  double oscOutHz = 0.0;
  double processLatencyMs = 0.0;
  uint64_t packetsSent = 0;
  uint64_t packetsIn = 0;
  std::string lastError;

  // Compact live preview values for the FaceView 2D canvas
  float leftEyeX = 0.0f;
  float leftEyeY = 0.0f;
  float rightEyeX = 0.0f;
  float rightEyeY = 0.0f;
  float leftEyeOpen = 1.0f;
  float rightEyeOpen = 1.0f;
  float leftEyeWide = 0.0f;
  float rightEyeWide = 0.0f;
  float jawOpen = 0.0f;
  float mouthSmile = 0.0f;
  float mouthFrown = 0.0f;
  float mouthPucker = 0.0f;
  float cheekPuff = 0.0f;
  float browUp = 0.0f;
  float browDown = 0.0f;
  float tongueOut = 0.0f;

  // Active config snapshot (resolved tuning for current avatar or global)
  bool usingAvatarOverride = false;
  FaceTrackingConfig config{};
};

inline float ClampF(float v, float lo, float hi) {
  if (lo > hi) {
    const float tmp = lo;
    lo = hi;
    hi = tmp;
  }
  if (!std::isfinite(v)) {
    return 0.0f < lo ? lo : (0.0f > hi ? hi : 0.0f);
  }
  return v < lo ? lo : (v > hi ? hi : v);
}

inline nlohmann::json TuningToJson(const FaceTuningParams& t) {
  nlohmann::json rangesObj = nlohmann::json::object();
  for (const auto& [key, r] : t.shapeRanges) {
    if (!IsValidShapeRangeKey(key)) continue;
    const float loBound = IsSignedShapeRangeKey(key) ? -1.0f : 0.0f;
    float mn = ClampF(r.min, loBound, 1.0f);
    float mx = ClampF(r.max, loBound, 1.0f);
    if (mn > mx) std::swap(mn, mx);
    if (std::fabs(mn - loBound) < 1e-4f && std::fabs(mx - 1.0f) < 1e-4f) continue;
    rangesObj[key] = nlohmann::json{{"min", mn}, {"max", mx}};
  }
  return nlohmann::json{
    {"eyeSmoothing", t.eyeSmoothing},
    {"faceSmoothing", t.faceSmoothing},
    {"blinkSensitivity", t.blinkSensitivity},
    {"gazeScaleX", t.gazeScaleX},
    {"gazeScaleY", t.gazeScaleY},
    {"gazeOffsetY", t.gazeOffsetY},
    {"jawGain", t.jawGain},
    {"mouthGain", t.mouthGain},
    {"browGain", t.browGain},
    {"cheekGain", t.cheekGain},
    {"tongueGain", t.tongueGain},
    {"deadband", t.deadband},
    {"regionEyeGaze", t.regionEyeGaze},
    {"regionEyeLid", t.regionEyeLid},
    {"regionBrow", t.regionBrow},
    {"regionCheek", t.regionCheek},
    {"regionMouth", t.regionMouth},
    {"regionTongue", t.regionTongue},
    {"shapeRanges", std::move(rangesObj)},
  };
}

inline void TuningFromJson(const nlohmann::json& j, FaceTuningParams& t) {
  if (!j.is_object()) return;
  auto num = [&](const char* k, float& dst, float lo, float hi) {
    if (auto it = j.find(k); it != j.end() && it->is_number()) {
      dst = ClampF(it->get<float>(), lo, hi);
    }
  };
  auto flag = [&](const char* k, bool& dst) {
    if (auto it = j.find(k); it != j.end() && it->is_boolean()) {
      dst = it->get<bool>();
    }
  };
  num("eyeSmoothing", t.eyeSmoothing, 0.0f, 1.0f);
  num("faceSmoothing", t.faceSmoothing, 0.0f, 1.0f);
  num("blinkSensitivity", t.blinkSensitivity, 0.5f, 2.0f);
  num("gazeScaleX", t.gazeScaleX, 0.5f, 2.0f);
  num("gazeScaleY", t.gazeScaleY, 0.5f, 2.0f);
  num("gazeOffsetY", t.gazeOffsetY, -0.4f, 0.4f);
  num("jawGain", t.jawGain, 0.5f, 2.0f);
  num("mouthGain", t.mouthGain, 0.5f, 2.0f);
  num("browGain", t.browGain, 0.5f, 2.0f);
  num("cheekGain", t.cheekGain, 0.5f, 2.0f);
  num("tongueGain", t.tongueGain, 0.5f, 2.0f);
  num("deadband", t.deadband, 0.0f, 0.05f);
  flag("regionEyeGaze", t.regionEyeGaze);
  flag("regionEyeLid", t.regionEyeLid);
  flag("regionBrow", t.regionBrow);
  flag("regionCheek", t.regionCheek);
  flag("regionMouth", t.regionMouth);
  flag("regionTongue", t.regionTongue);
  if (auto it = j.find("shapeRanges"); it != j.end() && it->is_object()) {
    t.shapeRanges.clear();
    for (auto rit = it->begin(); rit != it->end(); ++rit) {
      if (t.shapeRanges.size() >= 32) break;
      const std::string& key = rit.key();
      if (!IsValidShapeRangeKey(key) || !rit.value().is_object()) continue;
      const float loBound = IsSignedShapeRangeKey(key) ? -1.0f : 0.0f;
      float mn = loBound;
      float mx = 1.0f;
      if (auto mit = rit.value().find("min"); mit != rit.value().end() && mit->is_number()) {
        mn = ClampF(mit->get<float>(), loBound, 1.0f);
      }
      if (auto xit = rit.value().find("max"); xit != rit.value().end() && xit->is_number()) {
        mx = ClampF(xit->get<float>(), loBound, 1.0f);
      }
      if (mn > mx) std::swap(mn, mx);
      if (std::fabs(mn - loBound) < 1e-4f && std::fabs(mx - 1.0f) < 1e-4f) continue;
      t.shapeRanges[key] = FaceShapeRange{mn, mx};
    }
  }
}

// Applies per-shape [min, max] output travel clamps to enabled primary UE channels.
// Call after gains and before FinalizeDerivedUeParams so all derived & native channels inherit limits.
inline void ApplyShapeRanges(
    const FaceTuningParams& tuning,
    std::array<float, kUeCount>& ue,
    bool eyeEnabled = true,
    bool faceEnabled = true) {
  if (tuning.shapeRanges.empty()) return;

  auto clampList = [&](const char* key, bool active, float loBound, std::initializer_list<UeParam> params) {
    if (!active) return;
    const auto it = tuning.shapeRanges.find(key);
    if (it == tuning.shapeRanges.end()) return;
    float mn = ClampF(it->second.min, loBound, 1.0f);
    float mx = ClampF(it->second.max, loBound, 1.0f);
    if (mn > mx) std::swap(mn, mx);
    for (UeParam p : params) {
      auto& v = ue[static_cast<size_t>(p)];
      v = ClampF(v, mn, mx);
    }
  };

  clampList("eyeGazeX", eyeEnabled && tuning.regionEyeGaze, -1.0f, {
      UeParam::EyeLeftX, UeParam::EyeRightX});
  clampList("eyeGazeY", eyeEnabled && tuning.regionEyeGaze, -1.0f, {
      UeParam::EyeLeftY, UeParam::EyeRightY});
  clampList("eyeOpenness", eyeEnabled && tuning.regionEyeLid, 0.0f, {
      UeParam::EyeOpennessLeft, UeParam::EyeOpennessRight});
  clampList("eyeWide", eyeEnabled && tuning.regionEyeLid, 0.0f, {
      UeParam::EyeWideLeft, UeParam::EyeWideRight});
  clampList("eyeSquint", eyeEnabled && tuning.regionEyeLid, 0.0f, {
      UeParam::EyeSquintLeft, UeParam::EyeSquintRight});
  clampList("browUp", faceEnabled && tuning.regionBrow, 0.0f, {
      UeParam::BrowInnerUpLeft, UeParam::BrowInnerUpRight,
      UeParam::BrowOuterUpLeft, UeParam::BrowOuterUpRight});
  clampList("browDown", faceEnabled && tuning.regionBrow, 0.0f, {
      UeParam::BrowLowererLeft, UeParam::BrowLowererRight,
      UeParam::BrowPinchLeft, UeParam::BrowPinchRight});
  clampList("jawOpen", faceEnabled && tuning.regionMouth, 0.0f, {
      UeParam::JawOpen});
  clampList("mouthSmile", faceEnabled && tuning.regionMouth, 0.0f, {
      UeParam::MouthCornerPullLeft, UeParam::MouthCornerPullRight,
      UeParam::MouthCornerSlantLeft, UeParam::MouthCornerSlantRight});
  clampList("mouthFrown", faceEnabled && tuning.regionMouth, 0.0f, {
      UeParam::MouthFrownLeft, UeParam::MouthFrownRight});
  clampList("lipPucker", faceEnabled && tuning.regionMouth, 0.0f, {
      UeParam::LipPuckerUpperLeft, UeParam::LipPuckerUpperRight,
      UeParam::LipPuckerLowerLeft, UeParam::LipPuckerLowerRight,
      UeParam::LipFunnelUpperLeft, UeParam::LipFunnelUpperRight,
      UeParam::LipFunnelLowerLeft, UeParam::LipFunnelLowerRight});
  clampList("cheekPuff", faceEnabled && tuning.regionCheek, 0.0f, {
      UeParam::CheekPuffLeft, UeParam::CheekPuffRight,
      UeParam::CheekSuckLeft, UeParam::CheekSuckRight});
  clampList("tongueOut", faceEnabled && tuning.regionTongue, 0.0f, {
      UeParam::TongueOut});
}

inline nlohmann::json CustomRuleToJson(const FaceCustomRule& r) {
  return nlohmann::json{
    {"id", r.id},
    {"packName", r.packName},
    {"sourceParam", r.sourceParam},
    {"targetAddress", r.targetAddress},
    {"scale", r.scale},
    {"offset", r.offset},
    {"clampMin", r.clampMin},
    {"clampMax", r.clampMax},
    {"invert", r.invert},
    {"asBool", r.asBool},
    {"boolThreshold", r.boolThreshold},
    {"enabled", r.enabled},
  };
}

inline bool CustomRuleFromJson(const nlohmann::json& j, FaceCustomRule& r) {
  if (!j.is_object()) return false;
  for (const auto key : {"id", "packName", "sourceParam", "targetAddress"})
    if (j.contains(key) && !j[key].is_string()) return false;
  for (const auto key : {"scale", "offset", "clampMin", "clampMax", "boolThreshold"})
    if (j.contains(key) && !j[key].is_number()) return false;
  for (const auto key : {"invert", "asBool", "enabled"})
    if (j.contains(key) && !j[key].is_boolean()) return false;
  r.id = j.value("id", "");
  r.packName = j.value("packName", "");
  r.sourceParam = j.value("sourceParam", "");
  r.targetAddress = j.value("targetAddress", "");
  if (r.sourceParam.empty() || r.targetAddress.empty() || r.targetAddress[0] != '/') {
    return false;
  }
  r.scale = ClampF(j.value("scale", 1.0f), -10.0f, 10.0f);
  r.offset = ClampF(j.value("offset", 0.0f), -5.0f, 5.0f);
  r.clampMin = ClampF(j.value("clampMin", -1.0f), -10.0f, 10.0f);
  r.clampMax = ClampF(j.value("clampMax", 1.0f), -10.0f, 10.0f);
  if (r.clampMin > r.clampMax) std::swap(r.clampMin, r.clampMax);
  r.invert = j.value("invert", false);
  r.asBool = j.value("asBool", false);
  r.boolThreshold = ClampF(j.value("boolThreshold", 0.5f), -1.0f, 1.0f);
  r.enabled = j.value("enabled", true);
  return true;
}

inline nlohmann::json ConfigToJson(const FaceTrackingConfig& c) {
  nlohmann::json overrides = nlohmann::json::object();
  for (const auto& [k, v] : c.avatarOverrides) {
    if (!k.empty()) overrides[k] = TuningToJson(v);
  }
  nlohmann::json rules = nlohmann::json::array();
  for (const auto& r : c.customRules) {
    rules.push_back(CustomRuleToJson(r));
  }
  return nlohmann::json{
    {"enabled", c.enabled},
    {"eyeEnabled", c.eyeEnabled},
    {"faceEnabled", c.faceEnabled},
    {"sourceMode", c.sourceMode},
    {"eyeSource", c.eyeSource},
    {"faceSource", c.faceSource},
    {"oscOutHost", c.oscOutHost},
    {"oscOutPort", c.oscOutPort},
    {"steamLinkPort", c.steamLinkPort},
    {"picoPort", c.picoPort},
    {"customOscInPort", c.customOscInPort},
    {"liveLinkPort", c.liveLinkPort},
    {"meowFacePort", c.meowFacePort},
    {"babblePort", c.babblePort},
    {"customOscAllowLan", c.customOscAllowLan},
    {"sendVrcNativeEye", c.sendVrcNativeEye},
    {"picoSteamVrEyeGaze", c.picoSteamVrEyeGaze},
    {"autoCloseOnOffHead", c.autoCloseOnOffHead},
    {"binaryEncoding", c.binaryEncoding},
    {"usePerAvatarConfig", c.usePerAvatarConfig},
    {"paused", c.paused},
    {"maxSendHz", c.maxSendHz},
    {"globalTuning", TuningToJson(c.globalTuning)},
    {"avatarOverrides", std::move(overrides)},
    {"customRules", std::move(rules)},
  };
}

inline void ConfigFromJson(const nlohmann::json& j, FaceTrackingConfig& c) {
  if (!j.is_object()) return;
  auto flag = [&](const char* k, bool& dst) {
    if (auto it = j.find(k); it != j.end() && it->is_boolean()) dst = it->get<bool>();
  };
  auto port = [&](const char* k, int& dst) {
    if (auto it = j.find(k); it != j.end() && it->is_number_integer()) {
      const int v = it->get<int>();
      if (v >= 1024 && v <= 65535) dst = v;
    }
  };
  flag("enabled", c.enabled);
  flag("eyeEnabled", c.eyeEnabled);
  flag("faceEnabled", c.faceEnabled);
  if (auto it = j.find("sourceMode"); it != j.end() && it->is_string()) {
    const std::string m = it->get<std::string>();
    if (m == "auto" || m == "vd" || m == "steamlink" || m == "pico" ||
        m == "pico_space_pro" || m == "mobile" || m == "diy" || m == "osc") {
      c.sourceMode = m;
    }
  }
  if (auto it = j.find("eyeSource"); it != j.end() && it->is_string()) {
    const std::string m = it->get<std::string>();
    if (m == "auto" || m == "vd" || m == "steamlink" || m == "pico" ||
        m == "pico_space_pro" || m == "mobile" || m == "etvr" || m == "osc" || m == "none") {
      c.eyeSource = m;
    }
  }
  if (auto it = j.find("faceSource"); it != j.end() && it->is_string()) {
    const std::string m = it->get<std::string>();
    if (m == "auto" || m == "vd" || m == "steamlink" || m == "pico" ||
        m == "mobile" || m == "babble" || m == "osc" || m == "none") {
      c.faceSource = m;
    }
  }
  if (auto it = j.find("oscOutHost"); it != j.end() && it->is_string()) {
    const std::string h = it->get<std::string>();
    if (!h.empty() && h.size() <= 64) c.oscOutHost = h;
  }
  port("oscOutPort", c.oscOutPort);
  port("steamLinkPort", c.steamLinkPort);
  port("picoPort", c.picoPort);
  port("customOscInPort", c.customOscInPort);
  port("liveLinkPort", c.liveLinkPort);
  port("meowFacePort", c.meowFacePort);
  port("babblePort", c.babblePort);
  flag("customOscAllowLan", c.customOscAllowLan);
  flag("sendVrcNativeEye", c.sendVrcNativeEye);
  flag("picoSteamVrEyeGaze", c.picoSteamVrEyeGaze);
  flag("autoCloseOnOffHead", c.autoCloseOnOffHead);
  flag("binaryEncoding", c.binaryEncoding);
  flag("usePerAvatarConfig", c.usePerAvatarConfig);
  flag("paused", c.paused);
  if (auto it = j.find("maxSendHz"); it != j.end() && it->is_number_integer()) {
    const int hz = it->get<int>();
    c.maxSendHz = hz < 30 ? 30 : (hz > 120 ? 120 : hz);
  }
  if (auto it = j.find("globalTuning"); it != j.end() && it->is_object()) {
    TuningFromJson(*it, c.globalTuning);
  }
  if (auto it = j.find("avatarOverrides"); it != j.end() && it->is_object()) {
    c.avatarOverrides.clear();
    for (auto oit = it->begin(); oit != it->end(); ++oit) {
      if (oit.key().empty() || !oit.value().is_object()) continue;
      FaceTuningParams tp = c.globalTuning;
      TuningFromJson(oit.value(), tp);
      c.avatarOverrides[oit.key()] = tp;
    }
  }
  if (auto it = j.find("customRules"); it != j.end() && it->is_array()) {
    c.customRules.clear();
    for (const auto& item : *it) {
      FaceCustomRule r;
      if (CustomRuleFromJson(item, r)) {
        c.customRules.push_back(std::move(r));
      }
    }
  }
}

// Validate edits strictly. ConfigFromJson still accepts older persisted settings.
inline bool ApplyConfigPatch(const nlohmann::json& patch, FaceTrackingConfig& config, std::string* error) {
  auto reject = [&](const char* why) { if (error) *error = why; return false; };
  for (const char* field : {"oscOutPort", "steamLinkPort", "picoPort", "customOscInPort",
                            "liveLinkPort", "meowFacePort", "babblePort", "maxSendHz"}) {
    const auto it = patch.find(field);
    if (it == patch.end()) continue;
    const bool hz = std::string_view(field) == "maxSendHz";
    if (!it->is_number_integer() || it->get<double>() < (hz ? 30 : 1024) || it->get<double>() > (hz ? 120 : 65535))
      return reject(hz ? "帧率必须在 30 至 120 之间" : "端口必须在 1024 至 65535 之间");
  }
  FaceTrackingConfig next = config;
  ConfigFromJson(patch, next);
  const bool touchedInputPorts =
      patch.contains("steamLinkPort") || patch.contains("picoPort") || patch.contains("customOscInPort") ||
      patch.contains("liveLinkPort") || patch.contains("meowFacePort") || patch.contains("babblePort");
  if (touchedInputPorts) {
    const int inPorts[6] = {
        next.steamLinkPort, next.picoPort, next.customOscInPort,
        next.liveLinkPort, next.meowFacePort, next.babblePort};
    for (int i = 0; i < 6; ++i) {
      for (int j = i + 1; j < 6; ++j) {
        if (inPorts[i] == inPorts[j]) return reject("各个输入端口必须各不相同");
      }
    }
  }
  config = std::move(next);
  return true;
}

inline nlohmann::json TelemetryToJson(const FaceTrackingTelemetry& t, bool includeConfig = true) {
  nlohmann::json j{
    {"enabled", t.enabled},
    {"paused", t.paused},
    {"running", t.running},
    {"eyeValid", t.eyeValid},
    {"faceValid", t.faceValid},
    {"offHeadMuted", t.offHeadMuted},
    {"vrcftConflict", t.vrcftConflict},
    {"sourceMode", t.sourceMode},
    {"activeSource", t.activeSource},
    {"activeEyeSource", t.activeEyeSource},
    {"activeFaceSource", t.activeFaceSource},
    {"activePluginName", t.activePluginName},
    {"avatarId", t.avatarId},
    {"avatarName", t.avatarName},
    {"matchedParams", t.matchedParams},
    {"totalAvatarParams", t.totalAvatarParams},
    {"binaryParams", t.binaryParams},
    {"oscQueryHttpPort", t.oscQueryHttpPort},
    {"oscQueryUdpPort", t.oscQueryUdpPort},
    {"oscQueryClients", t.oscQueryClients},
    {"picoNativeEyeHooked", t.picoNativeEyeHooked},
    {"picoNativeEyeStreaming", t.picoNativeEyeStreaming},
    {"picoSteamVrEyeInjected", t.picoSteamVrEyeInjected},
    {"picoHookModule", t.picoHookModule},
    {"picoHookDiag", t.picoHookDiag},
    {"inputHz", t.inputHz},
    {"oscOutHz", t.oscOutHz},
    {"processLatencyMs", t.processLatencyMs},
    {"packetsSent", t.packetsSent},
    {"packetsIn", t.packetsIn},
    {"lastError", t.lastError},
    {"preview", {
      {"leftEyeX", t.leftEyeX},
      {"leftEyeY", t.leftEyeY},
      {"rightEyeX", t.rightEyeX},
      {"rightEyeY", t.rightEyeY},
      {"leftEyeOpen", t.leftEyeOpen},
      {"rightEyeOpen", t.rightEyeOpen},
      {"leftEyeWide", t.leftEyeWide},
      {"rightEyeWide", t.rightEyeWide},
      {"jawOpen", t.jawOpen},
      {"mouthSmile", t.mouthSmile},
      {"mouthFrown", t.mouthFrown},
      {"mouthPucker", t.mouthPucker},
      {"cheekPuff", t.cheekPuff},
      {"browUp", t.browUp},
      {"browDown", t.browDown},
      {"tongueOut", t.tongueOut},
    }},
    {"usingAvatarOverride", t.usingAvatarOverride},
  };
  if (includeConfig) {
    j["config"] = ConfigToJson(t.config);
  }
  return j;
}

}  // namespace lh::face
