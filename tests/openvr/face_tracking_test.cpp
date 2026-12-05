#include "openvr/face_tracking_engine.hpp"
#include "openvr/face_tracking_osc.hpp"
#include "openvr/face_tracking_types.hpp"

#include <gtest/gtest.h>
#include <nlohmann/json.hpp>

#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {

using namespace lh::face;

void WriteLEFloat(uint8_t* dst, float v) {
  uint32_t bits = 0;
  std::memcpy(&bits, &v, sizeof(bits));
  dst[0] = static_cast<uint8_t>(bits & 0xFF);
  dst[1] = static_cast<uint8_t>((bits >> 8) & 0xFF);
  dst[2] = static_cast<uint8_t>((bits >> 16) & 0xFF);
  dst[3] = static_cast<uint8_t>((bits >> 24) & 0xFF);
}

void WriteBE32(std::vector<uint8_t>& out, uint32_t v) {
  out.push_back(static_cast<uint8_t>((v >> 24) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 16) & 0xFF));
  out.push_back(static_cast<uint8_t>((v >> 8) & 0xFF));
  out.push_back(static_cast<uint8_t>(v & 0xFF));
}

void WriteBEFloat(std::vector<uint8_t>& out, float v) {
  uint32_t bits = 0;
  std::memcpy(&bits, &v, sizeof(bits));
  WriteBE32(out, bits);
}

TEST(FaceTrackingEngineTest, PortEditsRejectInvalidInputsAtomically) {
  FaceTrackingConfig config;
  const int original = config.oscOutPort;
  std::string err;
  EXPECT_FALSE(ApplyConfigPatch({{"oscOutPort", 9311}, {"maxSendHz", 121}}, config, &err));
  EXPECT_EQ(config.oscOutPort, original);
  EXPECT_FALSE(ApplyConfigPatch({{"oscOutPort", "9311"}}, config, &err));
  EXPECT_FALSE(ApplyConfigPatch({{"customOscInPort", config.picoPort}}, config, &err));
  EXPECT_TRUE(ApplyConfigPatch({{"oscOutPort", 9311}, {"maxSendHz", 120}}, config, &err));
  EXPECT_EQ(config.oscOutPort, 9311);
}

TEST(FaceTrackingOscTest, BundleWriteAndParseRoundtrip) {
  OscBundleWriter w;
  ASSERT_TRUE(w.WriteFloat("/tracking/eye/EyesClosedAmount", 0.375f));
  const float lrpy[4] = {-5.5f, 12.25f, -4.5f, 11.75f};
  ASSERT_TRUE(w.WriteFloatArray("/tracking/eye/LeftRightPitchYaw", lrpy, 4));
  ASSERT_TRUE(w.WriteBool("/avatar/parameters/FT/v2/EyeX1", true));
  ASSERT_TRUE(w.WriteBool("/avatar/parameters/FT/v2/EyeXNegative", false));
  EXPECT_EQ(w.MessageCount(), 4u);

  struct Captured {
    std::string addr;
    std::vector<float> floats;
    std::vector<char> tags;
  };
  std::vector<Captured> got;
  ASSERT_TRUE(ParseOscPacket(w.Data(), w.Size(), [&](const OscMessageView& m) {
    Captured c;
    c.addr = std::string(m.address);
    for (size_t i = 0; i < m.argCount; ++i) {
      c.tags.push_back(m.args[i].tag);
      c.floats.push_back(m.args[i].f);
    }
    got.push_back(std::move(c));
  }));

  ASSERT_EQ(got.size(), 4u);
  EXPECT_EQ(got[0].addr, "/tracking/eye/EyesClosedAmount");
  ASSERT_EQ(got[0].floats.size(), 1u);
  EXPECT_NEAR(got[0].floats[0], 0.375f, 1e-5f);

  EXPECT_EQ(got[1].addr, "/tracking/eye/LeftRightPitchYaw");
  ASSERT_EQ(got[1].floats.size(), 4u);
  EXPECT_NEAR(got[1].floats[0], -5.5f, 1e-5f);
  EXPECT_NEAR(got[1].floats[1], 12.25f, 1e-5f);
  EXPECT_NEAR(got[1].floats[2], -4.5f, 1e-5f);
  EXPECT_NEAR(got[1].floats[3], 11.75f, 1e-5f);

  EXPECT_EQ(got[2].addr, "/avatar/parameters/FT/v2/EyeX1");
  ASSERT_EQ(got[2].tags.size(), 1u);
  EXPECT_EQ(got[2].tags[0], 'T');

  EXPECT_EQ(got[3].addr, "/avatar/parameters/FT/v2/EyeXNegative");
  ASSERT_EQ(got[3].tags.size(), 1u);
  EXPECT_EQ(got[3].tags[0], 'F');

  // Malformed / truncated packets must never crash
  const uint8_t bad1[] = {'#', 'b', 'u', 'n', 'd', 'l', 'e', 0, 0, 0, 0, 0, 0, 0, 0, 1, 0xFF, 0xFF, 0xFF, 0xFF};
  EXPECT_FALSE(ParseOscPacket(bad1, sizeof(bad1), [](const OscMessageView&) {}));
  const uint8_t bad2[] = {'/', 'a', 'b'};  // missing NUL
  EXPECT_FALSE(ParseOscPacket(bad2, sizeof(bad2), [](const OscMessageView&) {}));
}

TEST(FaceTrackingOscTest, AvatarTableBinaryFloatAndCustomRules) {
  const nlohmann::json avatarJson = {
      {"id", "avtr_unit_test_001"},
      {"name", "UnitTestAvatar"},
      {"parameters",
       {
           {{"name", "FT/v2/EyeX1"}, {"input", {{"address", "/avatar/parameters/FT/v2/EyeX1"}, {"type", "Bool"}}}},
           {{"name", "FT/v2/EyeX2"}, {"input", {{"address", "/avatar/parameters/FT/v2/EyeX2"}, {"type", "Bool"}}}},
           {{"name", "FT/v2/EyeX4"}, {"input", {{"address", "/avatar/parameters/FT/v2/EyeX4"}, {"type", "Bool"}}}},
           {{"name", "FT/v2/EyeXNegative"}, {"input", {{"address", "/avatar/parameters/FT/v2/EyeXNegative"}, {"type", "Bool"}}}},
           {{"name", "FT/v2/JawOpen"}, {"input", {{"address", "/avatar/parameters/FT/v2/JawOpen"}, {"type", "Float"}}}},
       }},
  };

  AvatarOscTable table;
  ASSERT_TRUE(table.LoadFromJson(avatarJson));
  EXPECT_EQ(table.AvatarId(), "avtr_unit_test_001");
  EXPECT_EQ(table.AvatarName(), "UnitTestAvatar");
  EXPECT_EQ(table.BinaryParamCount(), 1);
  EXPECT_EQ(table.MatchedParams(), 2);

  std::array<float, kUeCount> ue{};
  ue.fill(0.0f);
  // EyeX = -5/7 (~ -0.7143) -> Negative=true, quantized=5 (bits 1 and 4 set, bit 2 clear)
  ue[static_cast<size_t>(UeParam::EyeX)] = -5.0f / 7.0f;
  ue[static_cast<size_t>(UeParam::JawOpen)] = 0.65f;

  FaceCustomRule rule{};
  rule.id = "r1";
  rule.packName = "TestPack";
  rule.sourceParam = "JawOpen";
  rule.targetAddress = "/avatar/parameters/CustomMouthWide";
  rule.scale = 1.0f;
  rule.asBool = true;
  rule.boolThreshold = 0.5f;
  rule.enabled = true;

  OscBundleWriter writer;
  table.EmitFrame(ue, 0.005f, true, {rule}, writer);
  ASSERT_FALSE(writer.Empty());

  std::unordered_map<std::string, std::pair<char, float>> sent;
  ASSERT_TRUE(ParseOscPacket(writer.Data(), writer.Size(), [&](const OscMessageView& m) {
    if (m.argCount >= 1) sent[std::string(m.address)] = {m.args[0].tag, m.args[0].f};
  }));

  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeXNegative"].first, 'T');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX1"].first, 'T');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX2"].first, 'F');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX4"].first, 'T');
  EXPECT_NEAR(sent["/avatar/parameters/FT/v2/JawOpen"].second, 0.65f, 1e-4f);
  EXPECT_EQ(sent["/avatar/parameters/CustomMouthWide"].first, 'T');

  // Repeating identical values must emit zero delta messages
  writer.Reset();
  table.EmitFrame(ue, 0.005f, true, {rule}, writer);
  EXPECT_TRUE(writer.Empty());

  // After InvalidateDelta, full state is emitted again
  table.InvalidateDelta();
  writer.Reset();
  table.EmitFrame(ue, 0.005f, true, {rule}, writer);
  EXPECT_FALSE(writer.Empty());
}

TEST(FaceTrackingOscTest, LoadsVrchatAvatarJsonWithUtf8Bom) {
  const auto tmpRoot = std::filesystem::temp_directory_path() / "xjb_face_osc_bom_test";
  std::filesystem::remove_all(tmpRoot);
  const auto avDir = tmpRoot / "usr_12345" / "Avatars";
  std::filesystem::create_directories(avDir);

  const auto filePath = avDir / "avtr_bom_test.json";
  {
    std::ofstream ofs(filePath, std::ios::binary);
    const char bom[3] = {'\xEF', '\xBB', '\xBF'};
    ofs.write(bom, 3);
    ofs << R"({"id":"avtr_bom_test","name":"BOM Cat","parameters":[{"name":"FT/v2/JawOpen","input":{"address":"/avatar/parameters/FT/v2/JawOpen","type":"Float"}}]})";
  }

  AvatarOscTable table;
  ASSERT_TRUE(table.LoadFromVrchatDir("avtr_bom_test", tmpRoot.string()));
  EXPECT_EQ(table.AvatarId(), "avtr_bom_test");
  EXPECT_EQ(table.AvatarName(), "BOM Cat");
  EXPECT_EQ(table.MatchedParams(), 1);

  std::filesystem::remove_all(tmpRoot);
}

TEST(FaceTrackingEngineTest, MapFbFace2AndVdQuaternion) {
  // Identity quaternion -> gaze (0, 0)
  float gx = 1.0f, gy = 1.0f;
  VdQuaternionToGaze(VdQuaternion{0.0f, 0.0f, 0.0f, 1.0f}, &gx, &gy);
  EXPECT_NEAR(gx, 0.0f, 1e-5f);
  EXPECT_NEAR(gy, 0.0f, 1e-5f);

  float fb[70]{};
  fb[12] = 0.8f;  // EyesClosedL
  fb[28] = 0.25f; // LidTightenerL -> closed = clamp(0.8 + 0.8*0.25) = 1.0 -> openness = 0
  fb[24] = 0.72f; // JawDrop
  fb[32] = 0.6f;  // LipCornerPullerL
  fb[30] = 0.1f;  // LipCornerDepressorL -> SmileFrownLeft = 0.5
  fb[63] = 0.85f; // VD extended tongue out (when faceFlags & 0x02)

  EyeGazePair eye{};
  eye.leftValid = true;
  eye.rightValid = true;
  eye.leftX = 0.4f;
  eye.leftY = -0.2f;
  eye.rightX = 0.4f;
  eye.rightY = -0.2f;

  std::array<float, kUeCount> ue{};
  MapFbFace2ToUe(fb, 0x03u, eye, ue);

  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeX)], 0.4f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeY)], -0.2f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeOpennessLeft)], 0.0f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeClosedLeft)], 1.0f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::JawOpen)], 0.72f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::SmileFrownLeft)], 0.5f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::TongueOut)], 0.85f, 1e-4f);
}

TEST(FaceTrackingEngineTest, DecodePicoUdpAndMapWireOrder) {
  // PICO Connect 10.6.6 Header16 packet: 912 bytes, byte[2] == 2, 52 floats at offset 24
  std::vector<uint8_t> pkt(912, 0);
  pkt[2] = 2;  // TrackingType::Face
  WriteLEFloat(pkt.data() + 24 + 7 * 4, 0.55f);   // PICO_JawOpen
  WriteLEFloat(pkt.data() + 24 + 28 * 4, 0.90f);  // PICO_EyeBlinkL
  WriteLEFloat(pkt.data() + 24 + 38 * 4, 0.10f);  // PICO_EyeBlinkR
  WriteLEFloat(pkt.data() + 24 + 19 * 4, 0.70f);  // PICO_MouthSmileL
  WriteLEFloat(pkt.data() + 24 + 51 * 4, 0.40f);  // PICO_TongueOut

  std::array<float, 52> shapes{};
  ASSERT_TRUE(DecodePicoUdpPacket(pkt.data(), pkt.size(), shapes));
  EXPECT_NEAR(shapes[7], 0.55f, 1e-5f);
  EXPECT_NEAR(shapes[28], 0.90f, 1e-5f);

  std::array<float, kUeCount> ue{};
  MapPico52ToUe(shapes.data(), nullptr, ue);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::JawOpen)], 0.55f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeOpennessLeft)], 0.10f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeOpennessRight)], 0.90f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::MouthCornerPullLeft)], 0.70f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::TongueOut)], 0.40f, 1e-4f);

  // Wrong tracking type must be rejected
  pkt[2] = 1;
  EXPECT_FALSE(DecodePicoUdpPacket(pkt.data(), pkt.size(), shapes));

  // Headerless BodyOnly packet: 892 bytes, shapes at offset 8
  std::vector<uint8_t> bodyOnly(892, 0);
  WriteLEFloat(bodyOnly.data() + 8 + 7 * 4, 0.88f);
  ASSERT_TRUE(DecodePicoUdpPacket(bodyOnly.data(), bodyOnly.size(), shapes));
  EXPECT_NEAR(shapes[7], 0.88f, 1e-5f);
}

TEST(FaceTrackingEngineTest, OneEuroFilterSmoothsJitterAndTracksStep) {
  OneEuroFilter1D f;
  // High-frequency jitter around 0.5 should be attenuated
  float maxDev = 0.0f;
  for (int i = 0; i < 60; ++i) {
    const float raw = 0.5f + ((i % 2 == 0) ? 0.05f : -0.05f);
    const float out = f.Filter(raw, 1.0 / 90.0, 1.5f, 0.1f);
    if (i > 15) maxDev = std::max(maxDev, std::fabs(out - 0.5f));
  }
  EXPECT_LT(maxDev, 0.025f);

  // Fast step to 1.0 should converge rapidly without sluggish lag
  float val = 0.5f;
  for (int i = 0; i < 15; ++i) {
    val = f.Filter(1.0f, 1.0 / 90.0, 1.5f, 0.4f);
  }
  EXPECT_GT(val, 0.92f);
}

TEST(FaceTrackingEngineTest, OscQueryJsonAndConfigCommandRoundtrip) {
  const auto hostInfo = nlohmann::json::parse(OscQueryServer::BuildHostInfoJson(45123));
  EXPECT_EQ(hostInfo["OSC_PORT"], 45123);
  EXPECT_EQ(hostInfo["OSC_TRANSPORT"], "UDP");

  const auto root = nlohmann::json::parse(OscQueryServer::BuildRootNodeJson());
  EXPECT_TRUE(root.contains("CONTENTS"));
  EXPECT_TRUE(root["CONTENTS"].contains("avatar"));

  FaceTrackingConfig cfg{};
  cfg.enabled = true;
  cfg.sourceMode = "pico";
  cfg.picoPort = 29765;
  cfg.globalTuning.blinkSensitivity = 1.35f;
  FaceTuningParams avTune{};
  avTune.jawGain = 1.6f;
  cfg.avatarOverrides["avtr_abc"] = avTune;

  const auto j = ConfigToJson(cfg);
  FaceTrackingConfig restored{};
  ConfigFromJson(j, restored);
  EXPECT_TRUE(restored.enabled);
  EXPECT_EQ(restored.sourceMode, "pico");
  EXPECT_NEAR(restored.globalTuning.blinkSensitivity, 1.35f, 1e-5f);
  ASSERT_EQ(restored.avatarOverrides.count("avtr_abc"), 1u);
  EXPECT_NEAR(restored.avatarOverrides["avtr_abc"].jawGain, 1.6f, 1e-5f);

  // Command dispatch without starting background sockets
  FaceTrackingEngine engine;
  std::string err;
  bool dirty = false;
  ASSERT_TRUE(engine.HandleCommand(
      nlohmann::json{{"action", "set_config"}, {"config", {{"enabled", true}, {"sourceMode", "vd"}}}},
      &err, &dirty));
  EXPECT_TRUE(dirty);
  EXPECT_TRUE(engine.Config().enabled);
  EXPECT_EQ(engine.Config().sourceMode, "vd");

  ASSERT_TRUE(engine.HandleCommand(
      nlohmann::json{{"action", "set_tuning"}, {"scope", "global"}, {"tuning", {{"jawGain", 1.45}}}},
      &err, &dirty));
  EXPECT_TRUE(dirty);
  EXPECT_NEAR(engine.Config().globalTuning.jawGain, 1.45f, 1e-5f);
}

TEST(FaceTrackingTypesTest, CommunityAliasMatchingAndNoEyeXShadowing) {
  UeParam p{};
  ASSERT_TRUE(FindUeParamByName("RightEyeX", &p));
  EXPECT_EQ(p, UeParam::EyeRightX);
  ASSERT_TRUE(FindUeParamByName("EyeX", &p));
  EXPECT_EQ(p, UeParam::EyeX);
  ASSERT_TRUE(FindUeParamByName("EyesX", &p));
  EXPECT_EQ(p, UeParam::EyeX);
  ASSERT_TRUE(FindUeParamByName("jawOpen", &p));
  EXPECT_EQ(p, UeParam::JawOpen);
  ASSERT_TRUE(FindUeParamByName("Mouth_Smile_Left", &p));
  EXPECT_EQ(p, UeParam::MouthCornerPullLeft);
  ASSERT_TRUE(FindUeParamByName("eyeBlinkLeft", &p));
  EXPECT_EQ(p, UeParam::EyeClosedLeft);
  ASSERT_TRUE(FindUeParamByName("Mouth_Ape_Shape", &p));
  EXPECT_EQ(p, UeParam::JawOpenApe);
  ASSERT_TRUE(FindUeParamByName("SmileFrown", &p));
  EXPECT_EQ(p, UeParam::SmileFrown);
  ASSERT_TRUE(FindUeParamByName("EyesClosedAmount", &p));
  EXPECT_EQ(p, UeParam::EyeClosed);
}

TEST(FaceTrackingOscTest, NestedModularAvatarAndCommunityPrefixes) {
  const nlohmann::json avatarJson = {
      {"id", "avtr_ma_001"},
      {"name", "ModularAvatarModel"},
      {"parameters",
       {
           {{"name", "OSCm/Proxy/FT/v2/JawOpen"}, {"input", {{"address", "/avatar/parameters/OSCm/Proxy/FT/v2/JawOpen"}, {"type", "Float"}}}},
           {{"name", "MA_FT/v2/EyeRightX"}, {"input", {{"address", "/avatar/parameters/MA_FT/v2/EyeRightX"}, {"type", "Float"}}}},
           {{"name", "ARKit/mouthSmileLeft"}, {"input", {{"address", "/avatar/parameters/ARKit/mouthSmileLeft"}, {"type", "Float"}}}},
           {{"name", "FT/v2/SmileFrown"}, {"input", {{"address", "/avatar/parameters/FT/v2/SmileFrown"}, {"type", "Float"}}}},
       }},
  };

  AvatarOscTable table;
  ASSERT_TRUE(table.LoadFromJson(avatarJson));
  EXPECT_EQ(table.MatchedParams(), 4);

  std::array<float, kUeCount> ue{};
  ue.fill(0.0f);
  ue[static_cast<size_t>(UeParam::JawOpen)] = 0.8f;
  ue[static_cast<size_t>(UeParam::EyeRightX)] = 0.35f;
  ue[static_cast<size_t>(UeParam::MouthCornerPullLeft)] = 0.6f;
  ue[static_cast<size_t>(UeParam::MouthCornerPullRight)] = 0.4f;
  FinalizeDerivedUeParams(ue);

  OscBundleWriter writer;
  table.EmitFrame(ue, 0.005f, true, {}, writer);
  std::unordered_map<std::string, float> sent;
  ASSERT_TRUE(ParseOscPacket(writer.Data(), writer.Size(), [&](const OscMessageView& m) {
    if (m.argCount >= 1) sent[std::string(m.address)] = m.args[0].f;
  }));
  EXPECT_NEAR(sent["/avatar/parameters/OSCm/Proxy/FT/v2/JawOpen"], 0.8f, 1e-4f);
  EXPECT_NEAR(sent["/avatar/parameters/MA_FT/v2/EyeRightX"], 0.35f, 1e-4f);
  EXPECT_NEAR(sent["/avatar/parameters/ARKit/mouthSmileLeft"], 0.6f, 1e-4f);
  EXPECT_NEAR(sent["/avatar/parameters/FT/v2/SmileFrown"], 0.5f, 1e-4f);
}

TEST(FaceTrackingEngineTest, LiveLinkMeowFaceAndDualSourceMixing) {
  // 1) LiveLinkFace v6 binary packet
  std::vector<uint8_t> ll;
  ll.push_back(6);  // version 6
  const std::string devId = "iPhone15";
  const std::string subj = "User";
  WriteBE32(ll, static_cast<uint32_t>(devId.size()));
  ll.insert(ll.end(), devId.begin(), devId.end());
  WriteBE32(ll, static_cast<uint32_t>(subj.size()));
  ll.insert(ll.end(), subj.begin(), subj.end());
  WriteBE32(ll, 100);
  WriteBE32(ll, 0);
  WriteBE32(ll, 60);
  WriteBE32(ll, 1);
  ll.push_back(61);  // 61 blendshapes
  std::array<float, 61> llVals{};
  llVals[0] = 0.75f;   // eyeBlinkLeft
  llVals[17] = 0.65f;  // jawOpen
  llVals[23] = 0.80f;  // mouthSmileLeft
  llVals[51] = 0.50f;  // tongueOut
  llVals[55] = 0.392699f;  // leftEyeYaw = pi/8 -> +0.5
  llVals[58] = 0.392699f;  // rightEyeYaw = pi/8 -> +0.5
  for (float v : llVals) WriteBEFloat(ll, v);

  std::array<float, 52> arkit{};
  EyeGazePair eye{};
  ASSERT_TRUE(DecodeLiveLinkUdpPacket(ll.data(), ll.size(), arkit, &eye));
  EXPECT_TRUE(eye.leftValid);
  EXPECT_NEAR(eye.leftX, 0.5f, 1e-3f);
  std::array<float, kUeCount> llUe{};
  MapArkit52ToUe(arkit.data(), &eye, llUe);
  EXPECT_NEAR(llUe[static_cast<size_t>(UeParam::EyeOpennessLeft)], 0.25f, 1e-4f);
  EXPECT_NEAR(llUe[static_cast<size_t>(UeParam::JawOpen)], 0.65f, 1e-4f);
  EXPECT_NEAR(llUe[static_cast<size_t>(UeParam::TongueOut)], 0.50f, 1e-4f);

  // 2) MeowFace JSON UDP packet
  const std::string mfJson =
      R"({"BlendShapes":[{"k":"jawOpen","v":0.9},{"k":"cheekPuff","v":0.45},{"k":"eyeBlinkRight","v":0.6}],"EyeLeft":{"x":0.2,"y":-0.1}})";
  std::array<float, 52> mfArkit{};
  EyeGazePair mfEye{};
  ASSERT_TRUE(DecodeMeowFaceUdpPacket(
      reinterpret_cast<const uint8_t*>(mfJson.data()), mfJson.size(), mfArkit, &mfEye));
  EXPECT_TRUE(mfEye.leftValid);
  EXPECT_NEAR(mfEye.leftX, 0.2f, 1e-4f);
  std::array<float, kUeCount> mfUe{};
  MapArkit52ToUe(mfArkit.data(), &mfEye, mfUe);
  EXPECT_NEAR(mfUe[static_cast<size_t>(UeParam::JawOpen)], 0.9f, 1e-4f);
  EXPECT_NEAR(mfUe[static_cast<size_t>(UeParam::CheekPuff)], 0.45f, 1e-4f);
  EXPECT_NEAR(mfUe[static_cast<size_t>(UeParam::EyeOpennessRight)], 0.4f, 1e-4f);

  // 3) Dual-source mixer: eye from LiveLink + mouth from MeowFace
  std::array<float, kUeCount> mixed{};
  MixDualSourceUe(&llUe, &mfUe, mixed);
  EXPECT_NEAR(mixed[static_cast<size_t>(UeParam::EyeLeftX)], 0.5f, 1e-3f);
  EXPECT_NEAR(mixed[static_cast<size_t>(UeParam::EyeOpennessLeft)], 0.25f, 1e-4f);
  EXPECT_NEAR(mixed[static_cast<size_t>(UeParam::JawOpen)], 0.9f, 1e-4f);
  EXPECT_NEAR(mixed[static_cast<size_t>(UeParam::CheekPuff)], 0.45f, 1e-4f);

  // 4) Dual-source config validation
  FaceTrackingConfig cfg{};
  std::string err;
  EXPECT_FALSE(ApplyConfigPatch({{"babblePort", cfg.liveLinkPort}}, cfg, &err));
  EXPECT_TRUE(ApplyConfigPatch(
      {{"sourceMode", "diy"}, {"eyeSource", "etvr"}, {"faceSource", "babble"},
       {"babblePort", 8889}, {"customOscAllowLan", true}},
      cfg, &err));
  EXPECT_EQ(cfg.sourceMode, "diy");
  EXPECT_EQ(cfg.eyeSource, "etvr");
  EXPECT_EQ(cfg.faceSource, "babble");
  EXPECT_EQ(cfg.babblePort, 8889);
  EXPECT_TRUE(cfg.customOscAllowLan);
}

TEST(FaceTrackingEngineTest, MalformedMeowFaceJsonNeverThrowsOrCrashes) {
  std::array<float, 52> arkit{};
  EyeGazePair eye{};

  // Regression: numeric "k" previously threw nlohmann::json::type_error out of WorkerLoop().
  const std::string badOnly = R"({"BlendShapes":[{"k":123}]})";
  EXPECT_NO_THROW({
    EXPECT_FALSE(DecodeMeowFaceUdpPacket(
        reinterpret_cast<const uint8_t*>(badOnly.data()), badOnly.size(), arkit, &eye));
  });

  // Mixed malformed + valid blendshapes: malformed entries skipped safely, valid ones kept.
  const std::string mixed =
      R"({"BlendShapes":[{"k":123},{"k":null,"v":"oops"},{"key":true,"name":["x"]},{"k":"jawOpen","v":0.75}],"EyeLeft":{"x":null,"y":"bad"}})";
  EXPECT_NO_THROW({
    ASSERT_TRUE(DecodeMeowFaceUdpPacket(
        reinterpret_cast<const uint8_t*>(mixed.data()), mixed.size(), arkit, &eye));
  });
  EXPECT_NEAR(arkit[17], 0.75f, 1e-4f);  // ARKIT_JawOpen
  EXPECT_FALSE(eye.leftValid);

  // Non-string/non-bool command fields in HandleCommand must never throw.
  FaceTrackingEngine engine;
  std::string err;
  bool dirty = false;
  EXPECT_NO_THROW({
    EXPECT_FALSE(engine.HandleCommand(nlohmann::json{{"action", 123}}, &err, &dirty));
    EXPECT_TRUE(engine.HandleCommand(nlohmann::json{{"action", "set_paused"}, {"paused", "not_bool"}}, &err, &dirty));
    EXPECT_TRUE(engine.HandleCommand(
        nlohmann::json{{"action", "set_tuning"}, {"scope", 42}, {"tuning", {{"jawGain", 1.2}}}}, &err, &dirty));
  });
}

TEST(FaceTrackingTypesTest, ClampFSanitizesNaNAndInfinity) {
  const float nan = std::numeric_limits<float>::quiet_NaN();
  const float inf = std::numeric_limits<float>::infinity();

  EXPECT_TRUE(std::isfinite(ClampF(nan, 0.0f, 1.0f)));
  EXPECT_FLOAT_EQ(ClampF(nan, 0.0f, 1.0f), 0.0f);
  EXPECT_FLOAT_EQ(ClampF(nan, -1.0f, 1.0f), 0.0f);
  EXPECT_FLOAT_EQ(ClampF(nan, 0.5f, 2.0f), 0.5f);
  EXPECT_FLOAT_EQ(ClampF(nan, -5.0f, -1.0f), -1.0f);

  EXPECT_TRUE(std::isfinite(ClampF(inf, 0.0f, 1.0f)));
  EXPECT_FLOAT_EQ(ClampF(inf, 0.0f, 1.0f), 0.0f);
  EXPECT_FLOAT_EQ(ClampF(-inf, -1.0f, 1.0f), 0.0f);

  // Normal finite clamping remains unchanged.
  EXPECT_FLOAT_EQ(ClampF(-0.5f, 0.0f, 1.0f), 0.0f);
  EXPECT_FLOAT_EQ(ClampF(1.5f, 0.0f, 1.0f), 1.0f);
  EXPECT_FLOAT_EQ(ClampF(0.4f, 0.0f, 1.0f), 0.4f);
}

TEST(FaceTrackingEngineTest, StartStopCycleSafetyAndOscQueryRestart) {
  // Repeated OscQueryServer start/stop cycles must join cleanly before closing sockets.
  OscQueryServer oscQuery;
  for (int i = 0; i < 3; ++i) {
    ASSERT_TRUE(oscQuery.Start([](const std::string&) {}));
    EXPECT_GT(oscQuery.HttpPort(), 0);
    EXPECT_GT(oscQuery.UdpPort(), 0);
    std::this_thread::sleep_for(std::chrono::milliseconds(15));
    oscQuery.Stop();
    EXPECT_EQ(oscQuery.HttpPort(), 0);
    EXPECT_EQ(oscQuery.UdpPort(), 0);
  }

  // Repeated FaceTrackingEngine Start/Stop cycles (both disabled and enabled) must not race or hang.
  FaceTrackingEngine engine;
  FaceTrackingConfig cfg{};
  cfg.sourceMode = "osc";
  cfg.eyeSource = "osc";
  cfg.faceSource = "osc";
  cfg.oscOutPort = 54322;
  cfg.customOscInPort = 54321;
  cfg.steamLinkPort = 54323;
  cfg.picoPort = 54324;
  cfg.liveLinkPort = 54325;
  cfg.meowFacePort = 54326;
  cfg.babblePort = 54327;

  for (int i = 0; i < 3; ++i) {
    cfg.enabled = (i % 2 == 1);
    engine.Start(cfg);
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
    engine.Stop();
    EXPECT_FALSE(engine.SnapshotTelemetry().running);
  }
  // Idempotent extra Stop()
  engine.Stop();
}

}  // namespace
