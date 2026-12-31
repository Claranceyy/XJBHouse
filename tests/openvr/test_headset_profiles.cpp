#include <gtest/gtest.h>
#include "openvr/headset_context.hpp"
#include "runtime/room_map.hpp"
#include <fstream>

namespace {
using Json = nlohmann::json;
namespace fs = std::filesystem;

class HeadsetProfiles : public ::testing::Test {
 protected:
  fs::path dir, file;
  lh::openvr::HeadsetContext ctx;
  lh::openvr::CalibrationSettings writes;
  lh::openvr::SpaceCalibrator cal;
  lh::openvr::HostFrame host;
  std::unique_ptr<lh::Session> session;
  double now = 1;

  void Boot() {
    lh::SessionOptions options;
    options.deferRoomMap = true;
    session = lh::Session::Create(options); // no Start(), USB devices or SteamVR
    ctx.Start(file);
    cal = {};
    writes = {};
    host = {};
  }
  void SetUp() override {
    dir = fs::temp_directory_path() / ("lh-headsets-" + std::to_string(lh::platform::ProcessId()) +
           "-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    ASSERT_TRUE(fs::create_directory(dir));
    file = dir / "settings.json";
    Boot();
  }
  void TearDown() override {
    writes = {};
    session.reset();
    if (!dir.empty() && dir.parent_path() == fs::temp_directory_path() &&
        dir.filename().string().find("lh-headsets-") == 0) fs::remove_all(dir);
  }
  void Sample(const std::string& serial, bool connected = true, const std::string& model = "Quest") {
    ctx.Observe(now, connected, serial, model, "stream", *session, writes, cal, host);
  }
  void Wear(const std::string& serial, const std::string& model = "Quest") {
    Sample(serial, true, model);
    now += 2;
    Sample(serial, true, model);
  }
  void Command(const std::string& action, const std::string& code = "", const std::string& name = "Desk",
               bool automatic = false) {
    ctx.Command(Json{{"action",action},{"token",ctx.Token()},{"profileId",code},{"name",name},{"automatic",automatic}},
                *session, writes, cal, host);
  }
  std::string Station() {
    const auto bases = session->KnownRoomBases();
    return bases.empty() ? "" : bases.front().serial;
  }
  static void Seed(const fs::path& dir, uint32_t serial) {
    lh::runtime::RoomMap map;
    lh::BaseConfig cfg;
    cfg.valid = true;
    cfg.serial = serial;
    cfg.cal.assign(14, 0.0);
    map.OnBaseSeen(cfg, {});
    ASSERT_TRUE(map.EstablishOrigin(serial, {0., 0.}, 1e-6));
    ASSERT_TRUE(map.Save(lh::platform::PathUtf8(dir / "roommap.json")));
  }
};

TEST_F(HeadsetProfiles, SwitchAndRestartKeepLayoutsCalibrationsAndBackupsSeparate) {
  Seed(dir, 17);
  std::ofstream(dir / "hostframe.json") << R"({"rooms":{}})";
  lh::settings::Update(file, [&](Json& root) {
    cal.SetRoomId("same-room");
    cal.SetManual({1.5});
    root["spaceCalibration"] = cal.ToJson();
    root["keep"] = 42;
    return true;
  });
  Sample("SERIAL-A");
  EXPECT_FALSE(ctx.Ready());
  Wear("SERIAL-A");
  ASSERT_TRUE(ctx.Ready());
  const auto a = ctx.Id();
  const auto first = ctx.Token();
  EXPECT_TRUE(fs::exists(dir / "headsets" / a / "hostframe.json"));
  ASSERT_EQ(Station(), "LHB-00000011");
  cal.SetRoomId("same-room");
  EXPECT_DOUBLE_EQ(cal.Telemetry().manual.xCm, 1.5);
  Command("edit", a, "Living room", true);
  EXPECT_EQ(first, ctx.Token());
  cal.SetManual({2.});
  writes.Tick(now, cal);
  cal.SetManual({3.}); // a still-pending write cannot leak into B
  Wear("SERIAL-B");
  const auto b = ctx.Id();
  EXPECT_NE(a, b);
  EXPECT_TRUE(ctx.Ready());
  EXPECT_TRUE(Station().empty());
  EXPECT_FALSE(ctx.Status({}).at("automatic").get<bool>());
  cal.SetRoomId("same-room");
  EXPECT_DOUBLE_EQ(cal.Telemetry().manual.xCm, 0);
  cal.SetManual({8.});
  EXPECT_THROW(Command("choose", a), std::invalid_argument);
  EXPECT_THROW(Command("choose", "../invalid"), std::invalid_argument);
  EXPECT_THROW(ctx.Command(Json{{"action","create"},{"token",first},{"name","stale"}},
                           *session, writes, cal, host), std::invalid_argument);
  Wear(" serial-A ");
  EXPECT_EQ(ctx.Id(), a);
  EXPECT_EQ(Station(), "LHB-00000011");
  EXPECT_TRUE(ctx.Status({}).at("automatic").get<bool>());
  cal.SetRoomId("same-room");
  EXPECT_DOUBLE_EQ(cal.Telemetry().manual.xCm, 3.);
  Seed(dir / "headsets" / b, 34);
  std::string error;
  ASSERT_TRUE(session->ChangeRoomLayout("all", "", &error)) << error;
  EXPECT_EQ(Station(), "");
  Wear("SERIAL-B");
  EXPECT_EQ(Station(), "LHB-00000022");
  EXPECT_FALSE(session->ChangeRoomLayout("restore", "", &error));
  cal.SetRoomId("same-room");
  EXPECT_DOUBLE_EQ(cal.Telemetry().manual.xCm, 8.);
  Boot();
  Wear("SERIAL-A");
  ASSERT_EQ(ctx.Id(), a);
  EXPECT_EQ(Station(), "");
  EXPECT_EQ(ctx.Status({}).at("name"), "Living room");
  ASSERT_TRUE(session->ChangeRoomLayout("restore", "", &error)) << error;
  EXPECT_EQ(Station(), "LHB-00000011");
  const auto root = lh::settings::Read(file);
  EXPECT_EQ(root.at("keep"), 42);
  EXPECT_EQ(root.at("spaceCalibration").at("rooms").at("same-room").at("manual").at("xCm"), 1.5);
  EXPECT_EQ(lh::headsets::LastId(root), a);
}

TEST_F(HeadsetProfiles, AmbiguousIdsRequireExplicitChoiceAndNeverUseRawSerialPaths) {
  Wear("");
  EXPECT_FALSE(ctx.Ready());
  Command("create", "", "First");
  const auto a = ctx.Id();
  EXPECT_TRUE(lh::headsets::ValidId(a));
  Wear("..//PICO:2");
  const auto b = ctx.Id();
  EXPECT_NE(a, b);
  EXPECT_TRUE(lh::headsets::ValidId(b));
  Command("create", "", "Other headset");
  const auto c = ctx.Id();
  EXPECT_NE(b, c);
  EXPECT_EQ(ctx.Status({}).at("choices").size(), 2u);
  Sample("", false);
  EXPECT_FALSE(ctx.Ready());
  now += 2;
  Wear("..//PICO:2");
  EXPECT_FALSE(ctx.Ready());
  EXPECT_TRUE(ctx.Id().empty());
  Command("choose", b);
  EXPECT_EQ(ctx.Id(), b);
  Wear("..//PICO:2", "Other model");
  EXPECT_NE(ctx.Id(), b);
  EXPECT_NE(ctx.Id(), c);
  Wear("");
  EXPECT_FALSE(ctx.Ready());
  Command("choose", a);
  EXPECT_EQ(ctx.Id(), a);
}

TEST_F(HeadsetProfiles, RejectsBrokenRoomWithoutOverwritingIt) {
  Wear("A");
  const auto a = ctx.Id();
  Wear("B");
  const auto b = ctx.Id();
  const auto fileA = dir / "headsets" / a / "roommap.json";
  std::ofstream(fileA) << "invalid";
  Wear("A");
  EXPECT_FALSE(ctx.Ready());
  EXPECT_TRUE(ctx.Status({}).contains("error"));
  EXPECT_EQ(lh::headsets::LastId(lh::settings::Read(file)), b);
  std::string text;
  std::ifstream(fileA) >> text;
  EXPECT_EQ(text, "invalid");
  fs::remove(fileA);
  now += 6;
  Wear("A");
  EXPECT_TRUE(ctx.Ready());
  EXPECT_EQ(ctx.Id(), a);
}
TEST_F(HeadsetProfiles, WriteFailureBlocksSwitchAndRetriesTheRetiringProfile) {
  Wear("A");
  const auto a = ctx.Id();
  const auto oldToken = ctx.Token();
  cal.SetRoomId("same-room");
  cal.SetManual({9.});
  const auto ok = lh::settings::Read(file);
  std::ofstream(file) << "{bad";
  Wear("B");
  EXPECT_FALSE(ctx.Ready());
  EXPECT_FALSE(ctx.CanApply());
  EXPECT_TRUE(ctx.Status({}).contains("error"));
  std::ofstream(file) << ok.dump();
  now += 6;
  Wear("B");
  ASSERT_TRUE(ctx.Ready());
  EXPECT_NE(ctx.Id(), a);
  EXPECT_TRUE(ctx.CanApply());
  cal.SetRoomId("same-room");
  EXPECT_DOUBLE_EQ(cal.Telemetry().manual.xCm, 0.);
  Boot();
  Wear("A");
  EXPECT_NE(ctx.Token(), oldToken);
  cal.SetRoomId("same-room");
  EXPECT_DOUBLE_EQ(cal.Telemetry().manual.xCm, 9.);
}
}  // namespace
