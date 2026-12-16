#include "openvr/face_tracking_engine.hpp"
#include "openvr/face_tracking_osc.hpp"
#include "openvr/face_tracking_types.hpp"
#include "openvr/pico_eye_proto.hpp"
#include "openvr/pico_sdk_hook.hpp"

#include <gtest/gtest.h>
#include <nlohmann/json.hpp>

#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <mutex>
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

TEST(FaceTrackingOscTest, BinaryEncodingEmitsBothLocalFloatAndRemoteBitsAndChunksLargeFrames) {
  // Standard VRChat VRCFT UE v2 avatar defines BOTH Float (local IsLocal==true)
  // AND Binary Bool bits (remote synced IsLocal==false) for the same parameter.
  nlohmann::json params = nlohmann::json::array();
  for (size_t i = 0; i < 50 && i < kUeCount; ++i) {
    const std::string name(kUeMeta[i].name);
    params.push_back({{"name", "FT/v2/" + name}, {"input", {{"address", "/avatar/parameters/FT/v2/" + name}, {"type", "Float"}}}});
    for (const char* bit : {"1", "2", "4", "8"}) {
      params.push_back({{"name", "FT/v2/" + name + bit}, {"input", {{"address", "/avatar/parameters/FT/v2/" + name + bit}, {"type", "Bool"}}}});
    }
    if (kUeMeta[i].isSigned) {
      params.push_back({{"name", "FT/v2/" + name + "Negative"}, {"input", {{"address", "/avatar/parameters/FT/v2/" + name + "Negative"}, {"type", "Bool"}}}});
    }
  }
  const nlohmann::json avatarJson = {
      {"id", "avtr_dual_local_remote"},
      {"name", "DualSyncAvatar"},
      {"parameters", std::move(params)},
  };

  AvatarOscTable table;
  ASSERT_TRUE(table.LoadFromJson(avatarJson));

  std::array<float, kUeCount> ue{};
  ue.fill(0.0f);
  ue[static_cast<size_t>(UeParam::EyeX)] = -0.6f;     // Negative=T, quant=round(0.6*15)=9 (bits 1 and 8)
  ue[static_cast<size_t>(UeParam::JawOpen)] = 0.8f;   // quant=round(0.8*15)=12 (bits 4 and 8)

  // 1) binaryEncoding=true: MUST emit BOTH local Float AND remote Binary Bools, chunking safely <= kCapacity.
  OscBundleWriter writer;
  std::unordered_map<std::string, std::pair<char, float>> sent;
  int packetCount = 0;
  auto flush = [&](OscBundleWriter& w) {
    if (w.Empty()) return;
    EXPECT_LE(w.Size(), OscBundleWriter::kCapacity);
    ++packetCount;
    ASSERT_TRUE(ParseOscPacket(w.Data(), w.Size(), [&](const OscMessageView& m) {
      if (m.argCount >= 1) sent[std::string(m.address)] = {m.args[0].tag, m.args[0].f};
    }));
    w.Reset();
  };
  table.EmitFrame(ue, 0.005f, true, {}, writer, flush);
  flush(writer);

  EXPECT_GE(packetCount, 2);  // 40 floats + ~180 bools cleanly chunked across multiple <4KB datagrams
  ASSERT_TRUE(sent.count("/avatar/parameters/FT/v2/EyeX") > 0);
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX"].first, 'f');
  EXPECT_NEAR(sent["/avatar/parameters/FT/v2/EyeX"].second, -0.6f, 1e-4f);
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeXNegative"].first, 'T');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX1"].first, 'T');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX2"].first, 'F');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX4"].first, 'F');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/EyeX8"].first, 'T');

  ASSERT_TRUE(sent.count("/avatar/parameters/FT/v2/JawOpen") > 0);
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/JawOpen"].first, 'f');
  EXPECT_NEAR(sent["/avatar/parameters/FT/v2/JawOpen"].second, 0.8f, 1e-4f);
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/JawOpen1"].first, 'F');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/JawOpen2"].first, 'F');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/JawOpen4"].first, 'T');
  EXPECT_EQ(sent["/avatar/parameters/FT/v2/JawOpen8"].first, 'T');

  // 2) binaryEncoding=false: emits ONLY Float, zero Binary Bool bits.
  table.InvalidateDelta();
  sent.clear();
  table.EmitFrame(ue, 0.005f, false, {}, writer, flush);
  flush(writer);
  ASSERT_TRUE(sent.count("/avatar/parameters/FT/v2/JawOpen") > 0);
  EXPECT_EQ(sent.count("/avatar/parameters/FT/v2/JawOpen1"), 0u);
  EXPECT_EQ(sent.count("/avatar/parameters/FT/v2/EyeXNegative"), 0u);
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

TEST(FaceTrackingTypesTest, ShapeRangesJsonRoundtripAndClamping) {
  FaceTuningParams t{};
  TuningFromJson(nlohmann::json{
      {"shapeRanges", {
          {"eyeGazeX", {{"min", -0.60}, {"max", 0.65}}},
          {"eyeGazeY", {{"min", 0.50}, {"max", -0.40}}},   // reversed bounds auto-normalized
          {"eyeOpenness", {{"min", 0.15}, {"max", 0.85}}},
          {"jawOpen", {{"min", 0.0}, {"max", 0.70}}},
          {"mouthSmile", {{"min", 0.0}, {"max", 1.0}}},    // full default stripped cleanly
          {"unknownBogusKey", {{"min", 0.2}, {"max", 0.5}}}
      }}
  }, t);

  ASSERT_EQ(t.shapeRanges.size(), 4u);
  EXPECT_EQ(t.shapeRanges.count("mouthSmile"), 0u);
  EXPECT_EQ(t.shapeRanges.count("unknownBogusKey"), 0u);
  EXPECT_NEAR(t.shapeRanges["eyeGazeX"].min, -0.60f, 1e-5f);
  EXPECT_NEAR(t.shapeRanges["eyeGazeX"].max, 0.65f, 1e-5f);
  EXPECT_NEAR(t.shapeRanges["eyeGazeY"].min, -0.40f, 1e-5f);
  EXPECT_NEAR(t.shapeRanges["eyeGazeY"].max, 0.50f, 1e-5f);
  EXPECT_NEAR(t.shapeRanges["eyeOpenness"].min, 0.15f, 1e-5f);
  EXPECT_NEAR(t.shapeRanges["eyeOpenness"].max, 0.85f, 1e-5f);

  // Round-trip through TuningToJson -> TuningFromJson
  const auto serialized = TuningToJson(t);
  ASSERT_TRUE(serialized.contains("shapeRanges"));
  FaceTuningParams restored{};
  TuningFromJson(serialized, restored);
  ASSERT_EQ(restored.shapeRanges.size(), 4u);
  EXPECT_NEAR(restored.shapeRanges["jawOpen"].max, 0.70f, 1e-5f);

  // Patching another tuning field preserves shapeRanges; empty shapeRanges clears them.
  TuningFromJson(nlohmann::json{{"jawGain", 1.3}}, restored);
  EXPECT_EQ(restored.shapeRanges.size(), 4u);
  TuningFromJson(nlohmann::json{{"shapeRanges", nlohmann::json::object()}}, restored);
  EXPECT_TRUE(restored.shapeRanges.empty());

  // ApplyShapeRanges clamps primary channels & propagates cleanly through FinalizeDerivedUeParams.
  std::array<float, kUeCount> ue{};
  ue.fill(0.0f);
  ue[static_cast<size_t>(UeParam::EyeLeftX)] = -0.95f;
  ue[static_cast<size_t>(UeParam::EyeRightX)] = 0.90f;
  ue[static_cast<size_t>(UeParam::EyeLeftY)] = 0.85f;
  ue[static_cast<size_t>(UeParam::EyeRightY)] = -0.80f;
  ue[static_cast<size_t>(UeParam::EyeOpennessLeft)] = 1.0f;
  ue[static_cast<size_t>(UeParam::EyeOpennessRight)] = 0.02f;
  ue[static_cast<size_t>(UeParam::JawOpen)] = 0.95f;

  ApplyShapeRanges(t, ue, /*eyeEnabled=*/true, /*faceEnabled=*/true);
  FinalizeDerivedUeParams(ue);

  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeLeftX)], -0.60f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeRightX)], 0.65f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeX)], 0.025f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeLeftY)], 0.50f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeRightY)], -0.40f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeOpennessLeft)], 0.85f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeClosedLeft)], 0.15f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeOpennessRight)], 0.15f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeClosedRight)], 0.85f, 1e-5f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::JawOpen)], 0.70f, 1e-5f);

  // Disabled region must NOT be lifted to min by ApplyShapeRanges.
  t.regionEyeLid = false;
  ue[static_cast<size_t>(UeParam::EyeOpennessLeft)] = 0.0f;
  ApplyShapeRanges(t, ue, /*eyeEnabled=*/true, /*faceEnabled=*/true);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeOpennessLeft)], 0.0f, 1e-5f);
}

TEST(PicoSpaceProTest, ProtobufPurePassthroughAndGazeMapping) {
  auto appendVarint = [](std::vector<uint8_t>& out, uint64_t v) {
    do {
      uint8_t b = static_cast<uint8_t>(v & 0x7Fu);
      v >>= 7;
      if (v != 0) b |= 0x80u;
      out.push_back(b);
    } while (v != 0);
  };
  auto appendTag = [&](std::vector<uint8_t>& out, uint32_t field, uint32_t wire) {
    appendVarint(out, (static_cast<uint64_t>(field) << 3) | wire);
  };
  auto appendFloatField = [&](std::vector<uint8_t>& out, uint32_t field, float f) {
    appendTag(out, field, 5);
    uint8_t b[4]{};
    WriteLEFloat(b, f);
    out.insert(out.end(), b, b + 4);
  };
  auto appendLenField = [&](std::vector<uint8_t>& out, uint32_t field, const std::vector<uint8_t>& sub) {
    appendTag(out, field, 2);
    appendVarint(out, sub.size());
    out.insert(out.end(), sub.begin(), sub.end());
  };
  auto makeVec = [&](float x, float y, float z) {
    std::vector<uint8_t> v;
    appendFloatField(v, 1, x);
    appendFloatField(v, 2, y);
    appendFloatField(v, 3, z);
    return v;
  };

  // Construct an EyeTrackingDataEvent protobuf:
  // combined origin (0.001, -0.002, 0.003), combined dir pointing right ~20 deg & up ~15 deg (-Z forward).
  std::vector<uint8_t> etPico;
  appendTag(etPico, 1, 0); appendVarint(etPico, 1);  // statusLeft
  appendTag(etPico, 2, 0); appendVarint(etPico, 1);  // statusRight
  appendTag(etPico, 3, 0); appendVarint(etPico, 1);  // statusCombined
  appendLenField(etPico, 6, makeVec(0.001f, -0.002f, 0.003f));  // combinedPosition
  const float yaw = 0.34906585f;   // 20 deg right
  const float pitch = 0.26179939f; // 15 deg up
  const float dx = std::sin(yaw) * std::cos(pitch);
  const float dy = std::sin(pitch);
  const float dz = -std::cos(yaw) * std::cos(pitch);
  appendLenField(etPico, 7, makeVec(dx, dy, dz));  // leftVector
  appendLenField(etPico, 8, makeVec(dx, dy, dz));  // rightVector
  appendLenField(etPico, 9, makeVec(dx, dy, dz));  // combinedVector
  appendFloatField(etPico, 10, 0.82f);  // leftOpenness
  appendFloatField(etPico, 11, 0.78f);  // rightOpenness
  appendFloatField(etPico, 12, 5.0f);   // leftPupil mm
  appendFloatField(etPico, 13, 5.0f);   // rightPupil mm

  std::vector<uint8_t> eventBytes;
  appendTag(eventBytes, 1, 0); appendVarint(eventBytes, 123456789ULL);  // timestamp_ns
  appendTag(eventBytes, 2001, 0); appendVarint(eventBytes, 1);          // et_pico_available = true
  appendLenField(eventBytes, 2003, etPico);                             // et_pico

  PicoEyeSample sample{};
  ASSERT_TRUE(ParsePicoEyeTrackingEvent(eventBytes.data(), eventBytes.size(), sample));
  EXPECT_TRUE(sample.etPicoAvailable);
  EXPECT_EQ(sample.timestampNs, 123456789LL);
  EXPECT_NEAR(sample.leftOpenness, 0.82f, 1e-5f);
  EXPECT_NEAR(sample.rightOpenness, 0.78f, 1e-5f);

  // Pure OpenVR passthrough: exact 1:1 ray with ZERO offset or distortion
  PicoOpenVrGazeSample ovr{};
  ASSERT_TRUE(BuildPurePicoOpenVrGazeSample(sample, ovr));
  EXPECT_TRUE(ovr.active && ovr.valid && ovr.tracked);
  EXPECT_NEAR(ovr.origin[0], 0.001f, 1e-5f);
  EXPECT_NEAR(ovr.origin[1], -0.002f, 1e-5f);
  EXPECT_NEAR(ovr.origin[2], 0.003f, 1e-5f);
  EXPECT_NEAR(ovr.target[0] - ovr.origin[0], dx, 1e-4f);
  EXPECT_NEAR(ovr.target[1] - ovr.origin[1], dy, 1e-4f);
  EXPECT_NEAR(ovr.target[2] - ovr.origin[2], dz, 1e-4f);

  // Clean physical EyeGazePair + Unity +Z-forward rays for VRChat / XJBMocap
  EyeGazePair gp{};
  ASSERT_TRUE(PicoEyeSampleToGazePair(sample, gp));
  EXPECT_TRUE(gp.leftValid && gp.rightValid && gp.hasRawVec && gp.hasOpenness && gp.hasDilation);
  EXPECT_NEAR(gp.leftX, 20.0f / 45.0f, 2e-3f);
  EXPECT_NEAR(gp.leftY, 15.0f / 45.0f, 2e-3f);
  EXPECT_NEAR(gp.leftVecUnity[0], dx, 1e-4f);
  EXPECT_NEAR(gp.leftVecUnity[1], dy, 1e-4f);
  EXPECT_NEAR(gp.leftVecUnity[2], -dz, 1e-4f);  // +Z forward
  EXPECT_NEAR(gp.leftOpen, 0.82f, 1e-5f);
  EXPECT_NEAR(gp.rightOpen, 0.78f, 1e-5f);
  EXPECT_NEAR(gp.dilation, 0.5f, 1e-5f);  // (5mm - 2mm) / 6mm

  // Fuse native 3D eyes with UDP 29765 52-shape face blendshapes
  float pico52[52]{};
  pico52[7] = 0.65f;  // PICO_JawOpen
  std::array<float, kUeCount> ue{};
  MapPico52ToUe(pico52, &gp, ue);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeLeftX)], gp.leftX, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeLeftY)], gp.leftY, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeOpennessLeft)], 0.82f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::EyeDilation)], 0.5f, 1e-4f);
  EXPECT_NEAR(ue[static_cast<size_t>(UeParam::JawOpen)], 0.65f, 1e-4f);
}

TEST(PicoSpaceProTest, OscQueryTreeCompilationAndConfigRoundtrip) {
  const nlohmann::json oscQueryTree = {
      {"FULL_PATH", "/"},
      {"CONTENTS", {
          {"avatar", {
              {"FULL_PATH", "/avatar"},
              {"CONTENTS", {
                  {"change", {{"FULL_PATH", "/avatar/change"}, {"TYPE", "s"}, {"VALUE", {"avtr_mocap_01"}}}},
                  {"parameters", {
                      {"FULL_PATH", "/avatar/parameters"},
                      {"CONTENTS", {
                          {"EyeTrackingActive", {{"FULL_PATH", "/avatar/parameters/EyeTrackingActive"}, {"TYPE", "T"}}},
                          {"LipTrackingActive", {{"FULL_PATH", "/avatar/parameters/LipTrackingActive"}, {"TYPE", "T"}}},
                          {"v2", {
                              {"FULL_PATH", "/avatar/parameters/v2"},
                              {"CONTENTS", {
                                  {"EyeX", {{"FULL_PATH", "/avatar/parameters/v2/EyeX"}, {"TYPE", "f"}}},
                                  {"PupilDilation", {{"FULL_PATH", "/avatar/parameters/v2/PupilDilation"}, {"TYPE", "f"}}},
                                  {"JawOpen", {{"FULL_PATH", "/avatar/parameters/v2/JawOpen"}, {"TYPE", "f"}}},
                              }},
                          }},
                      }},
                  }},
              }},
          }},
      }},
  };

  AvatarOscTable table;
  ASSERT_TRUE(table.LoadFromOscQueryJson(oscQueryTree, "VRChat-Client-XJBMocap-1"));
  EXPECT_EQ(table.AvatarId(), "avtr_mocap_01");
  EXPECT_EQ(table.MatchedParams(), 3);

  std::array<float, kUeCount> ue{};
  ue.fill(0.0f);
  ue[static_cast<size_t>(UeParam::EyeX)] = 0.42f;
  ue[static_cast<size_t>(UeParam::EyeDilation)] = 0.6f;
  ue[static_cast<size_t>(UeParam::JawOpen)] = 0.55f;

  OscBundleWriter writer;
  table.EmitFrame(ue, 0.005f, true, {}, writer, nullptr, /*eyeActive=*/true, /*faceActive=*/false);
  std::unordered_map<std::string, std::pair<char, float>> sent;
  ASSERT_TRUE(ParseOscPacket(writer.Data(), writer.Size(), [&](const OscMessageView& m) {
    if (m.argCount >= 1) sent[std::string(m.address)] = {m.args[0].tag, m.args[0].f};
  }));
  EXPECT_EQ(sent["/avatar/parameters/EyeTrackingActive"].first, 'T');
  EXPECT_EQ(sent["/avatar/parameters/LipTrackingActive"].first, 'F');
  EXPECT_NEAR(sent["/avatar/parameters/v2/EyeX"].second, 0.42f, 1e-4f);
  EXPECT_NEAR(sent["/avatar/parameters/v2/PupilDilation"].second, 0.6f, 1e-4f);
  EXPECT_NEAR(sent["/avatar/parameters/v2/JawOpen"].second, 0.55f, 1e-4f);

  // Config round-trip for explicit pico_space_pro mode
  FaceTrackingConfig cfg{};
  cfg.sourceMode = "pico_space_pro";
  cfg.eyeSource = "pico_space_pro";
  cfg.picoSteamVrEyeGaze = false;
  FaceTrackingConfig restored{};
  ConfigFromJson(ConfigToJson(cfg), restored);
  EXPECT_EQ(restored.sourceMode, "pico_space_pro");
  EXPECT_EQ(restored.eyeSource, "pico_space_pro");
  EXPECT_FALSE(restored.picoSteamVrEyeGaze);
}

TEST(FaceTrackingEngineTest, FrameSendPacerHolds90HzUnderJitterAndDualStreams) {
  using Clock = FrameSendPacer::Clock;
  const auto t0 = Clock::now();
  const auto us = [](int64_t v) { return std::chrono::microseconds(v); };

  // 1) 90 Hz source with +/- 1.8 ms arrival jitter at maxSendHz = 90 must NOT drop to ~60 Hz.
  {
    FrameSendPacer pacer;
    int emitted = 0;
    constexpr int kFrames = 270;  // 3.0 s @ 90 Hz
    for (int i = 0; i < kFrames; ++i) {
      // Deterministic +/- 1800 us jitter pattern
      const int64_t jitterUs = ((i % 4) == 1) ? -1700 : ((i % 4) == 2 ? 1700 : ((i % 4) == 3 ? -900 : 800));
      const auto t = t0 + us(static_cast<int64_t>(std::llround(i * (1000000.0 / 90.0))) + jitterUs);
      pacer.MarkPending();
      if (pacer.TryConsume(t, 90, false)) {
        ++emitted;
      } else {
        // Deferred frame must flush cleanly at its deadline.
        const int64_t wait = pacer.PendingWaitUs(t, 90);
        EXPECT_GT(wait, 0);
        EXPECT_TRUE(pacer.TryConsume(t + us(wait), 90, false));
        ++emitted;
      }
    }
    EXPECT_EQ(emitted, kFrames);
  }

  // 2) Dual asynchronous 90 Hz streams (PSP UDP 29765 + native 3D eye offset by 4.5 ms) at maxSendHz = 90
  //    must lock cleanly near 90 Hz (neither dropping to 60 Hz nor doubling to 180 Hz).
  {
    FrameSendPacer pacer;
    struct Ev { int64_t tUs; };
    std::vector<Ev> events;
    constexpr int kFrames = 270;  // 3.0 s
    for (int i = 0; i < kFrames; ++i) {
      const int64_t baseUs = static_cast<int64_t>(std::llround(i * (1000000.0 / 90.0)));
      const int64_t jitterA = ((i % 3) == 1) ? -1200 : ((i % 3) == 2 ? 1100 : 0);
      const int64_t jitterB = ((i % 5) == 2) ? -1000 : ((i % 5) == 4 ? 900 : 0);
      events.push_back({baseUs + jitterA});
      events.push_back({baseUs + 4500 + jitterB});
    }
    std::sort(events.begin(), events.end(), [](const Ev& a, const Ev& b) { return a.tUs < b.tUs; });

    int emitted = 0;
    for (size_t idx = 0; idx < events.size(); ++idx) {
      const auto t = t0 + us(events[idx].tUs);
      // If a previously deferred frame became due before this event, flush it at its deadline.
      if (pacer.pending) {
        const int64_t wait = pacer.PendingWaitUs(t0 + us(idx > 0 ? events[idx - 1].tUs : 0), 90);
        const auto flushT = t0 + us((idx > 0 ? events[idx - 1].tUs : 0) + std::max<int64_t>(0, wait));
        if (flushT < t && pacer.TryConsume(flushT, 90, false)) {
          ++emitted;
        }
      }
      pacer.MarkPending();
      if (pacer.TryConsume(t, 90, false)) {
        ++emitted;
      }
    }
    if (pacer.pending) {
      const auto lastT = t0 + us(events.back().tUs);
      const int64_t wait = pacer.PendingWaitUs(lastT, 90);
      EXPECT_TRUE(pacer.TryConsume(lastT + us(std::max<int64_t>(0, wait)), 90, false));
      ++emitted;
    }
    // 3.0 s @ 90 Hz = 270 frames (+/- 3 frames across window boundaries)
    EXPECT_GE(emitted, 267);
    EXPECT_LE(emitted, 273);
  }

  // 3) 240 Hz flood at maxSendHz = 90 stays strictly capped around 90 Hz.
  {
    FrameSendPacer pacer;
    int emitted = 0;
    for (int i = 0; i < 720; ++i) {  // 3.0 s @ 240 Hz
      const auto t = t0 + us(static_cast<int64_t>(std::llround(i * (1000000.0 / 240.0))));
      pacer.MarkPending();
      if (pacer.TryConsume(t, 90, false)) {
        ++emitted;
      }
    }
    EXPECT_GE(emitted, 268);
    EXPECT_LE(emitted, 272);
  }

  // 4) 60 Hz source at maxSendHz = 90 passes through with 0 deferred frames.
  {
    FrameSendPacer pacer;
    int emitted = 0;
    for (int i = 0; i < 120; ++i) {
      const auto t = t0 + us(static_cast<int64_t>(std::llround(i * (1000000.0 / 60.0))));
      pacer.MarkPending();
      EXPECT_TRUE(pacer.TryConsume(t, 90, false));
      ++emitted;
    }
    EXPECT_EQ(emitted, 120);
    EXPECT_FALSE(pacer.pending);
  }
}

TEST(PicoSpaceProTest, HardwareFaultGuardAndDiagnosticTelemetry) {
  auto okFn = [](void* ctx) -> int {
    return ctx != nullptr ? *static_cast<int*>(ctx) : 0;
  };
  int value = 42;
  EXPECT_EQ(PicoSdkHook::RunHardwareFaultProtected(okFn, &value), 42);
  EXPECT_EQ(PicoSdkHook::RunHardwareFaultProtected(nullptr, nullptr), 0);

#if defined(_WIN32) && (defined(_M_X64) || defined(__x86_64__))
  auto faultFn = [](void*) -> int {
    volatile int* p = nullptr;
    return *p;
  };
  // Regression check: MinGW x64 table-driven SEH trampoline must catch access violations
  // inside callees rather than missing the exclusive scope-table end boundary.
  EXPECT_EQ(PicoSdkHook::RunHardwareFaultProtected(faultFn, nullptr), 0);
#endif

  FaceTrackingTelemetry t{};
  t.picoNativeEyeHooked = false;
  t.picoHookDiag = "ps_steamvr_driver_sdk.dll: VirtualProtect failed (err=5)";
  const nlohmann::json j = TelemetryToJson(t, false);
  ASSERT_TRUE(j.contains("picoHookDiag"));
  EXPECT_EQ(j["picoHookDiag"].get<std::string>(), t.picoHookDiag);

  FaceTrackingEngine engine;
  std::mutex logMu;
  std::vector<std::pair<int, std::string>> logs;
  engine.SetLogCallback([&](int level, const std::string& text) {
    std::lock_guard<std::mutex> lk(logMu);
    logs.emplace_back(level, text);
  });

  FaceTrackingConfig cfg{};
  cfg.enabled = true;
  cfg.sourceMode = "pico_space_pro";
  cfg.oscOutPort = 19191;
  cfg.picoPort = 29769;
  cfg.steamLinkPort = 29771;
  cfg.customOscInPort = 29773;
  cfg.liveLinkPort = 29775;
  cfg.meowFacePort = 29777;
  cfg.babblePort = 29779;
  engine.Start(cfg);

  bool sawDiag = false;
  for (int i = 0; i < 60; ++i) {
    const auto snap = engine.SnapshotTelemetry();
    if (!snap.picoHookDiag.empty()) {
      sawDiag = true;
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
  engine.Stop();

  EXPECT_TRUE(sawDiag);
  std::lock_guard<std::mutex> lk(logMu);
  bool loggedPico = false;
  for (const auto& [lvl, txt] : logs) {
    if (txt.rfind("pico_space_pro: ", 0) == 0) {
      loggedPico = true;
      EXPECT_GE(lvl, 0);
      break;
    }
  }
  EXPECT_TRUE(loggedPico);
}

PicoEyeVector MakePicoOpenVrDir(float yawDeg, float pitchDeg) {
  constexpr float kDegToRad = 3.14159265358979323846f / 180.0f;
  const float y = yawDeg * kDegToRad;
  const float p = pitchDeg * kDegToRad;
  const float cp = std::cos(p);
  return PicoEyeVector{true, std::sin(y) * cp, std::sin(p), -std::cos(y) * cp};
}

TEST(PicoSpaceProTest, AnalogEyelidFusionPreservesPeekingOverBinaryNativeOpenness) {
  constexpr size_t kBlinkL = 28;
  constexpr size_t kBlinkR = 38;

  PicoSpaceProEyeProcessor proc;
  PicoEyeSample native{};
  native.decoded = true;
  native.etPicoAvailable = true;
  native.combinedVector = MakePicoOpenVrDir(5.0f, 0.0f);
  native.leftVector = native.combinedVector;
  native.rightVector = native.combinedVector;
  native.leftPupil = 4.5f;
  native.rightPupil = 4.5f;

  // 1) Sleeping closed (UDP 29765 blink=0.94 -> raw open=0.06 <= 0.06 floor -> cleanly 0.0)
  std::array<float, 52> shapes{};
  shapes[kBlinkL] = 0.94f;
  shapes[kBlinkR] = 0.94f;
  native.leftOpenness = 0.0f;
  native.rightOpenness = 0.0f;
  auto closedOut = proc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, 1000});
  EXPECT_TRUE(closedOut.eyeValid);
  EXPECT_TRUE(closedOut.gaze.hasOpenness);
  EXPECT_NEAR(closedOut.gaze.leftOpen, 0.0f, 1e-4f);
  EXPECT_NEAR(closedOut.gaze.rightOpen, 0.0f, 1e-4f);

  // 2) Slightly peeking while sleeping: UDP 29765 reports analog blink=0.75 (25% raw open),
  //    while native protobuf jumps straight to binary 1.0 -> MUST stay ~0.20 (NOT snap to 1.0!).
  shapes[kBlinkL] = 0.75f;
  shapes[kBlinkR] = 0.75f;
  native.leftOpenness = 1.0f;
  native.rightOpenness = 1.0f;
  PicoSpaceProEyeOutput peekOut{};
  for (int i = 1; i <= 10; ++i) {
    peekOut = proc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, 1000 + i * 11});
  }
  EXPECT_TRUE(peekOut.eyeValid);
  EXPECT_GT(peekOut.gaze.leftOpen, 0.15f);
  EXPECT_LT(peekOut.gaze.leftOpen, 0.25f);
  EXPECT_NEAR(peekOut.gaze.leftOpen, peekOut.gaze.rightOpen, 1e-4f);

  // 3) Monotonic continuous progression across partial openness levels despite native staying 1.0
  float prevOpen = peekOut.gaze.leftOpen;
  int64_t t = 1200;
  for (float blink : {0.55f, 0.35f, 0.15f, 0.0f}) {
    shapes[kBlinkL] = blink;
    shapes[kBlinkR] = blink;
    PicoSpaceProEyeOutput o{};
    for (int step = 0; step < 8; ++step) {
      t += 11;
      o = proc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, t});
    }
    EXPECT_GT(o.gaze.leftOpen, prevOpen + 0.10f);
    prevOpen = o.gaze.leftOpen;
  }
  EXPECT_GT(prevOpen, 0.98f);

  // 4) Native-only fallback when UDP 29765 is offline (shapesFresh = false) still uses native openness
  PicoSpaceProEyeProcessor nativeOnlyProc;
  native.leftOpenness = 0.0f;
  native.rightOpenness = 1.0f;
  auto nativeOnly = nativeOnlyProc.Process(PicoSpaceProEyeInput{&native, true, nullptr, false, 1000});
  EXPECT_TRUE(nativeOnly.eyeValid);
  EXPECT_TRUE(nativeOnly.gaze.hasOpenness);
  EXPECT_NEAR(nativeOnly.gaze.leftOpen, 0.0f, 1e-4f);
  EXPECT_NEAR(nativeOnly.gaze.rightOpen, 1.0f, 1e-4f);
}

TEST(PicoSpaceProTest, WinkCollapseLatchAndUnilateralPeeking) {
  constexpr size_t kBlinkL = 28;
  constexpr size_t kBlinkR = 38;

  PicoSpaceProEyeProcessor proc;
  PicoEyeSample native{};
  native.decoded = true;
  native.etPicoAvailable = true;
  native.leftOpenness = 1.0f;
  native.rightOpenness = 1.0f;
  native.leftVector = MakePicoOpenVrDir(-35.0f, -30.0f);   // garbage behind shut left eyelid
  native.rightVector = MakePicoOpenVrDir(15.0f, 4.0f);     // clean open right eye
  native.combinedVector = MakePicoOpenVrDir(-10.0f, -15.0f);

  std::array<float, 52> shapes{};
  // Clean left wink (L=0.85, R=0.08) -> arms latch & borrows open right eye (+X)
  shapes[kBlinkL] = 0.85f;
  shapes[kBlinkR] = 0.08f;
  auto w1 = proc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, 1000});
  EXPECT_TRUE(w1.eyeValid);
  EXPECT_LT(w1.gaze.leftOpen, 0.12f);
  EXPECT_GT(w1.gaze.rightOpen, 0.90f);
  EXPECT_GT(w1.gaze.leftX, 0.25f);   // Borrowed open right eye (+15 deg -> +0.333)
  EXPECT_GT(w1.gaze.rightX, 0.25f);
  EXPECT_GT(w1.gaze.leftVecUnity[0], 0.20f);

  // Open eye looks toward FOV edge -> PICO collapses to symmetric (0.48, 0.50): latch holds wink!
  shapes[kBlinkL] = 0.48f;
  shapes[kBlinkR] = 0.50f;
  auto w2 = proc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, 1011});
  EXPECT_LT(w2.gaze.leftOpen, 0.15f);
  EXPECT_GT(w2.gaze.rightOpen, 0.88f);

  // Real double-blink (0.88, 0.86) releases latch immediately
  shapes[kBlinkL] = 0.88f;
  shapes[kBlinkR] = 0.86f;
  auto w3 = proc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, 1022});
  EXPECT_LT(w3.gaze.leftOpen, 0.15f);
  EXPECT_LT(w3.gaze.rightOpen, 0.30f);

  // After release, symmetric half-open (0.48, 0.50) passes through symmetrically (latch disarmed)
  shapes[kBlinkL] = 0.48f;
  shapes[kBlinkR] = 0.50f;
  PicoSpaceProEyeOutput w4{};
  for (int i = 1; i <= 8; ++i) {
    w4 = proc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, 1022 + i * 11});
  }
  EXPECT_NEAR(w4.gaze.leftOpen, w4.gaze.rightOpen, 0.05f);
  EXPECT_GT(w4.gaze.leftOpen, 0.40f);
  EXPECT_LT(w4.gaze.leftOpen, 0.55f);

  // Unilateral peeking while sleeping: left closed (0.94), right slightly peeking (0.70 -> ~0.26 open)
  PicoSpaceProEyeProcessor peekProc;
  shapes[kBlinkL] = 0.94f;
  shapes[kBlinkR] = 0.70f;
  auto uniPeek = peekProc.Process(PicoSpaceProEyeInput{&native, true, &shapes, true, 1000});
  EXPECT_TRUE(uniPeek.eyeValid);
  EXPECT_NEAR(uniPeek.gaze.leftOpen, 0.0f, 1e-4f);
  EXPECT_GT(uniPeek.gaze.rightOpen, 0.20f);
  EXPECT_LT(uniPeek.gaze.rightOpen, 0.30f);
  // Peeking right eye (+15 deg) drives gaze instead of closed left eye garbage (-35 deg)
  EXPECT_GT(uniPeek.gaze.leftX, 0.25f);
  EXPECT_GT(uniPeek.gaze.rightX, 0.25f);
}

TEST(PicoSpaceProTest, BinocularDivergenceClampEpipolarAlignmentAndPupilHold) {
  constexpr size_t kBlinkL = 28;
  constexpr size_t kBlinkR = 38;

  // 1) Divergent wall-eye + vertical mismatch -> clamped parallel & epipolar aligned
  PicoSpaceProEyeProcessor proc;
  PicoEyeSample wallEye{};
  wallEye.decoded = true;
  wallEye.etPicoAvailable = true;
  wallEye.combinedVector = MakePicoOpenVrDir(0.0f, 2.0f);
  wallEye.leftVector = MakePicoOpenVrDir(-5.0f, 8.0f);
  wallEye.rightVector = MakePicoOpenVrDir(5.0f, -6.0f);
  wallEye.leftOpenness = 1.0f;
  wallEye.rightOpenness = 1.0f;
  wallEye.leftPupil = 5.0f;   // (5 - 2) / 6 = 0.50
  wallEye.rightPupil = 5.0f;

  std::array<float, 52> openShapes{};
  auto cleaned = proc.Process(PicoSpaceProEyeInput{&wallEye, true, &openShapes, true, 1000});
  EXPECT_TRUE(cleaned.eyeValid);
  EXPECT_GE(cleaned.gaze.leftX, cleaned.gaze.rightX - 1e-4f);
  EXPECT_NEAR(cleaned.gaze.leftY, cleaned.gaze.rightY, 1e-5f);
  EXPECT_TRUE(cleaned.gaze.hasDilation);
  EXPECT_NEAR(cleaned.gaze.dilation, 0.50f, 1e-4f);

  // 2) Blink with NaN pupils holds prior pupil dilation instead of snapping/dropping
  PicoEyeSample blinkNan = wallEye;
  blinkNan.leftPupil = std::numeric_limits<float>::quiet_NaN();
  blinkNan.rightPupil = std::numeric_limits<float>::quiet_NaN();
  blinkNan.leftOpenness = 0.0f;
  blinkNan.rightOpenness = 0.0f;
  std::array<float, 52> closedShapes{};
  closedShapes[kBlinkL] = 0.94f;
  closedShapes[kBlinkR] = 0.94f;
  auto heldPupil = proc.Process(PicoSpaceProEyeInput{&blinkNan, true, &closedShapes, true, 1011});
  EXPECT_TRUE(heldPupil.gaze.hasDilation);
  EXPECT_NEAR(heldPupil.gaze.dilation, 0.50f, 1e-4f);

  // 3) True near convergence (left=+5 deg inward, right=-5 deg inward) is preserved
  PicoSpaceProEyeProcessor nearProc;
  PicoEyeSample nearEye{};
  nearEye.decoded = true;
  nearEye.etPicoAvailable = true;
  nearEye.combinedVector = MakePicoOpenVrDir(0.0f, 0.0f);
  nearEye.leftVector = MakePicoOpenVrDir(5.0f, 0.0f);
  nearEye.rightVector = MakePicoOpenVrDir(-5.0f, 0.0f);
  nearEye.leftOpenness = 1.0f;
  nearEye.rightOpenness = 1.0f;
  auto nearOut = nearProc.Process(PicoSpaceProEyeInput{&nearEye, true, &openShapes, true, 1000});
  EXPECT_TRUE(nearOut.eyeValid);
  EXPECT_GT(nearOut.gaze.leftX, nearOut.gaze.rightX + 0.15f);
  EXPECT_GT(nearOut.gaze.leftVecUnity[0], nearOut.gaze.rightVecUnity[0] + 0.10f);
}

TEST(PicoSpaceProTest, BlinkGazeHoldBellRollbackSleepReleaseAndHalfLidRelease) {
  BlinkGazeHoldFilter hold;

  // Steady open fixation at (12 deg, 4 deg)
  int64_t t = 1000;
  for (int i = 0; i < 10; ++i) {
    auto r = hold.Process(t, 0.95f, true, true, 12.0f, 4.0f, 1.0f, true, 0.22f);
    EXPECT_FALSE(r.holding);
    EXPECT_NEAR(r.yawDeg, 12.0f, 1e-4f);
    EXPECT_NEAR(r.pitchDeg, 4.0f, 1e-4f);
    t += 11;
  }

  // Pre-blink partial dip with Bell's phenomenon upward spike (+22 deg), then fast drop (0.95 -> 0.45)
  hold.Process(t, 0.68f, true, true, 12.0f, 22.0f, 1.0f, true, 0.22f);
  t += 11;
  auto heldFast = hold.Process(t, 0.45f, true, true, 12.0f, 28.0f, 1.0f, true, 0.22f);
  EXPECT_TRUE(heldFast.holding);
  EXPECT_NEAR(heldFast.yawDeg, 12.0f, 0.5f);
  EXPECT_NEAR(heldFast.pitchDeg, 4.0f, 0.5f);  // Rolled back BEFORE +22 deg Bell spike!
  t += 11;

  // Deep closed blink with garbage gaze
  auto heldDeep = hold.Process(t, 0.05f, true, true, -20.0f, -35.0f, 0.0f, true, 0.22f);
  EXPECT_TRUE(heldDeep.holding);
  EXPECT_NEAR(heldDeep.pitchDeg, 4.0f, 0.5f);

  // Reopen still rebounding (+18 deg) -> stays held during 60ms recover window
  t += 22;
  auto reopenEarly = hold.Process(t, 0.95f, true, true, 12.0f, 18.0f, 1.0f, true, 0.22f);
  EXPECT_TRUE(reopenEarly.holding);
  EXPECT_NEAR(reopenEarly.pitchDeg, 4.0f, 0.5f);

  // Rebound returns within 2.5 deg after >= 60ms -> transitions to 60ms smooth blend
  t += 70;
  auto releaseStart = hold.Process(t, 0.95f, true, true, 13.0f, 5.0f, 1.0f, true, 0.22f);
  EXPECT_TRUE(releaseStart.blending);
  t += 30;
  auto midBlend = hold.Process(t, 0.95f, true, true, 22.0f, 5.0f, 1.0f, true, 0.22f);
  EXPECT_TRUE(midBlend.blending);
  EXPECT_GT(midBlend.yawDeg, 14.0f);
  EXPECT_LT(midBlend.yawDeg, 20.0f);
  t += 40;
  auto postBlend = hold.Process(t, 0.95f, true, true, 22.0f, 5.0f, 1.0f, true, 0.22f);
  EXPECT_FALSE(postBlend.holding);
  EXPECT_FALSE(postBlend.blending);
  EXPECT_NEAR(postBlend.yawDeg, 22.0f, 0.1f);

  // Intentional half-lidded squint (0.95 -> 0.45 held without deep-closing): releases in ~170ms (not 1.5s!)
  t += 20;
  auto squintStart = hold.Process(t, 0.45f, true, true, 5.0f, -2.0f, 0.5f, true, 0.22f);
  EXPECT_TRUE(squintStart.holding);
  for (int i = 0; i < 16; ++i) {
    t += 11;  // 16 * 11 = 176ms >= 170ms
    hold.Process(t, 0.45f, true, true, 5.0f, -2.0f, 0.5f, true, 0.22f);
  }
  t += 70;
  auto squintLive = hold.Process(t, 0.45f, true, true, -8.0f, -4.0f, 0.5f, true, 0.22f);
  EXPECT_FALSE(squintLive.holding);
  EXPECT_NEAR(squintLive.yawDeg, -8.0f, 0.2f);

  // Long-close sleeping timeout (> 1500ms) releases hold and blocks re-trigger until reopened
  t += 20;
  hold.Process(t, 0.95f, true, true, -10.0f, 3.0f, 0.5f, true, 0.22f);
  t += 11;
  auto sleepStart = hold.Process(t, 0.05f, true, true, 5.0f, -20.0f, 0.0f, true, 0.22f);
  EXPECT_TRUE(sleepStart.holding);
  EXPECT_NEAR(sleepStart.yawDeg, -10.0f, 0.5f);
  t += 1600;
  auto sleepReleased = hold.Process(t, 0.05f, true, true, 5.0f, -20.0f, 0.0f, true, 0.22f);
  EXPECT_FALSE(sleepReleased.holding);
  EXPECT_NEAR(sleepReleased.yawDeg, 5.0f, 0.1f);
  t += 20;
  auto staysBlocked = hold.Process(t, 0.05f, true, true, 8.0f, -15.0f, 0.0f, true, 0.22f);
  EXPECT_FALSE(staysBlocked.holding);
  EXPECT_NEAR(staysBlocked.yawDeg, 8.0f, 0.1f);
}

TEST(FaceTrackingTypesTest, SmoothEyeLidExpandedSqueezeTransition) {
  auto evalSqueeze = [](float open, float squint) {
    std::array<float, kUeCount> ue{};
    ue.fill(0.0f);
    ue[static_cast<size_t>(UeParam::EyeOpennessLeft)] = open;
    ue[static_cast<size_t>(UeParam::EyeOpennessRight)] = open;
    ue[static_cast<size_t>(UeParam::EyeSquintLeft)] = squint;
    ue[static_cast<size_t>(UeParam::EyeSquintRight)] = squint;
    FinalizeDerivedUeParams(ue);
    return ue[static_cast<size_t>(UeParam::EyeLidExpandedSqueezeLeft)];
  };

  // Peeking at 25% open stays positive even when squinting
  EXPECT_GT(evalSqueeze(0.25f, 0.6f), 0.15f);
  // No sudden jump across the old open=0.08 threshold
  const float above = evalSqueeze(0.09f, 0.6f);
  const float below = evalSqueeze(0.07f, 0.6f);
  EXPECT_LT(std::fabs(above - below), 0.20f);
  // Fully closed reaches -squint cleanly
  EXPECT_NEAR(evalSqueeze(0.0f, 0.6f), -0.6f, 1e-4f);
}

TEST(PicoSpaceProTest, SleepingWithZeroGazeVectorsKeepsEyelidsClosed) {
  constexpr size_t kBlinkL = 28;
  constexpr size_t kBlinkR = 38;
  PicoSpaceProEyeProcessor proc;

  // Case 1: Headset resumes while user already has eyes shut and PICO zeroes gaze vectors.
  PicoEyeSample zeroSleep{};
  zeroSleep.decoded = true;
  zeroSleep.etPicoAvailable = true;
  zeroSleep.leftOpenness = 0.0f;
  zeroSleep.rightOpenness = 0.0f;
  // leftVector/rightVector/combinedVector remain default invalid (0,0,0).

  std::array<float, 52> shapes{};
  shapes[kBlinkL] = 0.95f;
  shapes[kBlinkR] = 0.95f;

  PicoSpaceProEyeInput in{};
  in.nativeEye = &zeroSleep;
  in.nativeFresh = true;
  in.picoShapes = &shapes;
  in.shapesFresh = true;
  in.nowMs = 1000;

  auto out = proc.Process(in);
  EXPECT_TRUE(out.eyeValid);
  EXPECT_TRUE(out.gaze.hasOpenness);
  EXPECT_NEAR(out.gaze.leftOpen, 0.0f, 0.01f);
  EXPECT_NEAR(out.gaze.rightOpen, 0.0f, 0.01f);

  // Case 2: User was awake, then sleeps > 1.5s (past BlinkGazeHold kMaxHoldMs) with zero gaze vectors.
  PicoEyeSample awake = zeroSleep;
  awake.leftOpenness = 1.0f;
  awake.rightOpenness = 1.0f;
  awake.combinedVector = MakePicoOpenVrDir(0.0f, 0.0f);
  awake.leftVector = awake.combinedVector;
  awake.rightVector = awake.combinedVector;
  shapes[kBlinkL] = 0.05f;
  shapes[kBlinkR] = 0.05f;
  in.nativeEye = &awake;
  for (int i = 0; i < 6; ++i) {
    in.nowMs += 11;
    out = proc.Process(in);
  }
  EXPECT_TRUE(out.eyeValid);
  EXPECT_GT(out.gaze.leftOpen, 0.90f);

  // Now sleep for > 2 seconds with zeroed native gaze vectors.
  shapes[kBlinkL] = 0.95f;
  shapes[kBlinkR] = 0.95f;
  in.nativeEye = &zeroSleep;
  for (int i = 0; i < 200; ++i) {
    in.nowMs += 11;
    out = proc.Process(in);
    EXPECT_TRUE(out.eyeValid);
  }
  EXPECT_TRUE(out.gaze.hasOpenness);
  EXPECT_NEAR(out.gaze.leftOpen, 0.0f, 0.01f);
  EXPECT_NEAR(out.gaze.rightOpen, 0.0f, 0.01f);

  // Slightly peek open while still half-asleep -> immediately reflects intermediate openness (not 0 or 1)!
  shapes[kBlinkL] = 0.72f;
  shapes[kBlinkR] = 0.72f;
  in.nativeEye = &awake;  // native openness jumps binary to 1.0
  for (int i = 0; i < 8; ++i) {
    in.nowMs += 11;
    out = proc.Process(in);
  }
  EXPECT_TRUE(out.eyeValid);
  EXPECT_GT(out.gaze.leftOpen, 0.15f);
  EXPECT_LT(out.gaze.leftOpen, 0.35f);
  EXPECT_GT(out.gaze.rightOpen, 0.15f);
  EXPECT_LT(out.gaze.rightOpen, 0.35f);
}

}  // namespace
