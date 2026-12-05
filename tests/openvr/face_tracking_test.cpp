#include "openvr/face_tracking_engine.hpp"
#include "openvr/face_tracking_osc.hpp"
#include "openvr/face_tracking_types.hpp"

#include <gtest/gtest.h>
#include <nlohmann/json.hpp>

#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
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

}  // namespace
