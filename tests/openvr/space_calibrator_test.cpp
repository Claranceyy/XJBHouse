#include "openvr/space_calibrator.hpp"

#include <Eigen/Geometry>
#include <gtest/gtest.h>
#include <nlohmann/json.hpp>

#include <cmath>
#include <random>
#include <string>
#include <vector>

namespace {

using lh::TrackingState;
using lh::openvr::CalibRefPose;
using lh::openvr::CalibSamplePair;
using lh::openvr::CalibTargetPose;
using lh::openvr::SolveSpaceCalibration;
using lh::openvr::SpaceCalibManual;
using lh::openvr::SpaceCalibrator;

constexpr double kDegToRad = 0.017453292519943295;
constexpr double kRadToDeg = 57.29577951308232;

Eigen::Isometry3d MakeIso(const Eigen::Vector3d& pos, double yawDeg, double pitchDeg, double rollDeg) {
  Eigen::Isometry3d iso = Eigen::Isometry3d::Identity();
  const Eigen::AngleAxisd ry(yawDeg * kDegToRad, Eigen::Vector3d::UnitY());
  const Eigen::AngleAxisd rx(pitchDeg * kDegToRad, Eigen::Vector3d::UnitX());
  const Eigen::AngleAxisd rz(rollDeg * kDegToRad, Eigen::Vector3d::UnitZ());
  iso.linear() = (ry * rx * rz).toRotationMatrix();
  iso.translation() = pos;
  return iso;
}

double AngleErrorDeg(const Eigen::Matrix3d& a, const Eigen::Matrix3d& b) {
  Eigen::Quaterniond qa(a), qb(b);
  qa.normalize();
  qb.normalize();
  return qa.angularDistance(qb) * kRadToDeg;
}

double PosErrorMm(const Eigen::Vector3d& a, const Eigen::Vector3d& b) {
  return (a - b).norm() * 1000.0;
}

// 生成平滑多轴 8 字刚体运动位姿 B(t)
Eigen::Isometry3d FigureEightPose(double t) {
  const double yaw = 55.0 * std::sin(1.3 * t) + 25.0 * std::cos(0.7 * t);
  const double pitch = 42.0 * std::sin(2.1 * t + 0.4);
  const double roll = 38.0 * std::cos(1.7 * t - 0.3);
  const Eigen::Vector3d pos(
      0.35 * std::sin(1.1 * t),
      1.35 + 0.22 * std::sin(2.2 * t),
      -0.45 + 0.25 * std::cos(1.4 * t));
  return MakeIso(pos, yaw, pitch, roll);
}

}  // namespace

TEST(SpaceCalibrator, DirectSolverExactOnCleanRigidTrajectory) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(-1.75, 0.28, 2.40), -112.0, 4.2, -3.1);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(-0.052, 0.083, -0.067), 135.0, -37.0, 62.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  std::vector<CalibSamplePair> samples;
  samples.reserve(80);
  for (int i = 0; i < 80; ++i) {
    const Eigen::Isometry3d b = FigureEightPose(i * 0.06);
    const Eigen::Isometry3d a = trueY * b * trueCInv;
    samples.push_back({a, b});
  }

  Eigen::Isometry3d outY, outC;
  double rmsMm = -1.0;
  std::string err;
  ASSERT_TRUE(SolveSpaceCalibration(samples, &outY, &outC, &rmsMm, &err)) << err;
  EXPECT_LT(rmsMm, 1e-4);
  EXPECT_LT(PosErrorMm(outY.translation(), trueY.translation()), 1e-3);
  EXPECT_LT(AngleErrorDeg(outY.linear(), trueY.linear()), 1e-4);
  EXPECT_LT(PosErrorMm(outC.translation(), trueC.translation()), 1e-3);
  EXPECT_LT(AngleErrorDeg(outC.linear(), trueC.linear()), 1e-4);
}

TEST(SpaceCalibrator, StaticFigureEightRecoversSubMillimeterAndSubTenthDegree) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(1.42, -0.35, -2.18), 127.5, 3.4, -2.1);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.068, -0.041, 0.092), -48.0, 22.5, 114.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-static-test");

  std::string err;
  ASSERT_TRUE(cal.StartStatic("QUEST-RIGHT", "LHR-TK01", "normal", &err)) << err;
  EXPECT_EQ(cal.TakeStartBuzzSerial(), "LHR-TK01");
  EXPECT_EQ(cal.Telemetry().state, "sampling");
  EXPECT_EQ(cal.Telemetry().samplesTarget, 150);

  std::mt19937 rng(42);
  std::normal_distribution<double> posNoise(0.0, 0.00015);     // 0.15 mm 传感器噪声
  std::normal_distribution<double> angNoise(0.0, 0.015 * kDegToRad);

  double now = 1.0;
  // 先送入几帧完全静止的姿态，确认只采入第 1 帧，不会静止刷满样本
  for (int k = 0; k < 10; ++k) {
    now += 0.02;
    const Eigen::Isometry3d b0 = FigureEightPose(0.0);
    const Eigen::Isometry3d a0 = trueY * b0 * trueCInv;
    CalibRefPose ref{"QUEST-RIGHT", true, true, 0.1, a0};
    CalibTargetPose tgt{"LHR-TK01", true, true, TrackingState::Tracking, 2, 0.1, b0};
    cal.Step(now, nullptr, {ref}, {tgt});
  }
  EXPECT_EQ(cal.Telemetry().samplesCollected, 1);

  // 送入多轴 8 字轨迹直到采样完成并自动解算
  for (int step = 1; step < 600 && cal.Telemetry().state == "sampling"; ++step) {
    now += 0.025;
    const Eigen::Isometry3d bClean = FigureEightPose(step * 0.045);
    Eigen::Isometry3d aNoisy = trueY * bClean * trueCInv;
    aNoisy.translation() += Eigen::Vector3d(posNoise(rng), posNoise(rng), posNoise(rng));
    aNoisy.linear() = aNoisy.linear() *
                      Eigen::AngleAxisd(angNoise(rng), Eigen::Vector3d::UnitX()).toRotationMatrix() *
                      Eigen::AngleAxisd(angNoise(rng), Eigen::Vector3d::UnitY()).toRotationMatrix();

    CalibRefPose ref{"QUEST-RIGHT", true, true, 1.2, aNoisy};
    CalibTargetPose tgt{"LHR-TK01", true, true, TrackingState::Tracking, 2, 1.2, bClean};
    cal.Step(now, nullptr, {ref}, {tgt});
  }

  const auto st = cal.Telemetry();
  ASSERT_EQ(st.state, "aligned") << "lastError=" << st.lastError;
  EXPECT_TRUE(st.active);
  EXPECT_EQ(st.samplesCollected, 150);
  EXPECT_DOUBLE_EQ(st.progress, 1.0);
  EXPECT_EQ(cal.TakeSuccessBuzzSerial(), "LHR-TK01");
  EXPECT_LT(st.rmsErrorMm, 1.0);

  const Eigen::Isometry3d estY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(PosErrorMm(estY.translation(), trueY.translation()), 1.0);
  EXPECT_LT(AngleErrorDeg(estY.linear(), trueY.linear()), 0.1);
}

TEST(SpaceCalibrator, RejectsSingleAxisMotionWithHelpfulError) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(-0.8, 0.1, 1.5), -65.0, 1.0, -1.5);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.05, 0.02, -0.03), 15.0, 0.0, 0.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  SpaceCalibrator cal;
  std::string err;
  ASSERT_TRUE(cal.StartStatic("hmd", "LHR-WAND", "fast", &err)) << err;
  EXPECT_EQ(cal.Telemetry().samplesTarget, 75);

  double now = 0.0;
  // 始终仅绕单一世界 Y 轴旋转（无俯仰与横滚分量）
  for (int i = 0; i < 400 && cal.Telemetry().state == "sampling"; ++i) {
    now += 0.02;
    const double yawOnly = 70.0 * std::sin(0.09 * i) + 2.5 * i;
    const Eigen::Isometry3d b = MakeIso(Eigen::Vector3d(0.2, 1.5, -0.3), yawOnly, 0.0, 0.0);
    const Eigen::Isometry3d a = trueY * b * trueCInv;

    CalibRefPose hmd{"QUEST-HMD", true, true, 1.0, a};
    CalibTargetPose tgt{"LHR-WAND", true, true, TrackingState::Tracking, 2, 1.0, b};
    cal.Step(now, &hmd, {}, {tgt});
  }

  const auto st = cal.Telemetry();
  EXPECT_EQ(st.state, "error");
  EXPECT_FALSE(st.active);
  EXPECT_NE(st.lastError.find("8 字"), std::string::npos) << st.lastError;
}

TEST(SpaceCalibrator, ContinuousMountLearningZeroSecondInstantAlignAndCoastingFreeze) {
  const Eigen::Isometry3d session1Y = MakeIso(Eigen::Vector3d(0.95, -0.12, -1.65), 82.0, -1.2, 0.8);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.0, 0.115, -0.045), 90.0, -15.0, 5.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-cont");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;
  EXPECT_TRUE(cal.ShouldHideTracker("LHR-HEAD"));
  EXPECT_FALSE(cal.ShouldHideTracker("LHR-HIP"));
  EXPECT_EQ(cal.Telemetry().mode, "continuous");
  EXPECT_EQ(cal.Telemetry().state, "learning_mount");
  EXPECT_FALSE(cal.Telemetry().mountLearned);

  // 1. 模拟玩家戴着头显向多方向自然转头，自动学习支架偏移 C
  double now = 10.0;
  for (int i = 0; i < 300 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    const Eigen::Isometry3d a = session1Y * b * mountCInv;
    CalibRefPose hmd{"PICO4-HMD", true, true, 1.1, a};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 1.1, b};
    cal.Step(now, &hmd, {}, {headTk});
  }

  ASSERT_TRUE(cal.Telemetry().mountLearned);
  EXPECT_EQ(cal.Telemetry().state, "aligned");
  EXPECT_TRUE(cal.Active());
  EXPECT_LT(PosErrorMm(cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation(), session1Y.translation()), 1.0);
  EXPECT_LT(AngleErrorDeg(cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).linear(), session1Y.linear()), 0.1);

  // 2. 持久化后模拟下次开机（一体机 Guardian 坐标系完全改变为 session2Y），验证第 1 帧 0 秒瞬时对齐！
  const nlohmann::json persisted = cal.ToJson();
  SpaceCalibrator rebooted;
  rebooted.SetRoomId("room-cont");
  rebooted.LoadFromJson(persisted);
  EXPECT_TRUE(rebooted.Telemetry().mountLearned);
  EXPECT_TRUE(rebooted.ShouldHideTracker("LHR-HEAD"));

  const Eigen::Isometry3d session2Y = MakeIso(Eigen::Vector3d(-2.30, 0.05, 0.88), -143.0, 0.5, -0.7);
  const Eigen::Isometry3d firstB = MakeIso(Eigen::Vector3d(0.12, 1.62, -0.20), 18.0, -6.0, 3.0);
  const Eigen::Isometry3d firstA = session2Y * firstB * mountCInv;

  double t2 = 100.0;
  {
    CalibRefPose hmd{"PICO4-HMD", true, true, 0.2, firstA};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 1, 0.2, firstB};
    rebooted.Step(t2, &hmd, {}, {headTk});
  }
  ASSERT_EQ(rebooted.Telemetry().state, "aligned");
  ASSERT_TRUE(rebooted.Active());
  const Eigen::Isometry3d alignedAtZeroSec = rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(PosErrorMm(alignedAtZeroSec.translation(), session2Y.translation()), 0.5);
  EXPECT_LT(AngleErrorDeg(alignedAtZeroSec.linear(), session2Y.linear()), 0.05);

  // 3. Coasting 遮挡纯 IMU 滑行冻结保护：TK 被手遮挡进入 Coasting 并飘走 0.8m / 35°，严禁污染校准矩阵！
  const Eigen::Isometry3d beforeFreeze = rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  for (int i = 0; i < 60; ++i) {
    t2 += 0.02;
    const Eigen::Isometry3d driftedB = MakeIso(Eigen::Vector3d(0.92, 1.10, -0.85), 53.0, 20.0, -18.0);
    CalibRefPose hmd{"PICO4-HMD", true, true, 0.2, firstA};
    CalibTargetPose coastingTk{"LHR-HEAD", true, true, TrackingState::Coasting, 0, 0.3, driftedB};
    rebooted.Step(t2, &hmd, {}, {coastingTk});
    EXPECT_TRUE(rebooted.Telemetry().coastingFrozen);
    EXPECT_EQ(rebooted.Telemetry().state, "frozen_coasting");
  }
  const Eigen::Isometry3d duringFreeze = rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_TRUE(duringFreeze.matrix().isApprox(beforeFreeze.matrix(), 1e-12));

  // 4. 恢复光学视线并模拟一体机 Guardian 发生 3cm 缓慢漂移，验证解除冻结并平滑跟踪收敛
  const Eigen::Isometry3d driftedGuardianY = MakeIso(
      session2Y.translation() + Eigen::Vector3d(0.03, 0.0, -0.02), -141.5, 0.5, -0.7);
  for (int i = 0; i < 120; ++i) {
    t2 += 0.05;  // 共 6 秒 (~4 个 1.5s 时间常数)
    const Eigen::Isometry3d b = FigureEightPose(i * 0.02);
    const Eigen::Isometry3d a = driftedGuardianY * b * mountCInv;
    CalibRefPose hmd{"PICO4-HMD", true, true, 0.4, a};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.4, b};
    rebooted.Step(t2, &hmd, {}, {headTk});
  }
  EXPECT_FALSE(rebooted.Telemetry().coastingFrozen);
  EXPECT_EQ(rebooted.Telemetry().state, "aligned");
  ASSERT_TRUE(rebooted.Telemetry().liveOffsetMm.has_value());
  EXPECT_LT(*rebooted.Telemetry().liveOffsetMm, 2.0);
  const Eigen::Isometry3d converged = rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(PosErrorMm(converged.translation(), driftedGuardianY.translation()), 2.0);
  EXPECT_LT(AngleErrorDeg(converged.linear(), driftedGuardianY.linear()), 0.2);
}

TEST(SpaceCalibrator, ManualAdjustmentsScaleAndRoomPersistenceRoundTrip) {
  SpaceCalibrator cal;
  // 房间 ID 尚未就绪（空字符串）时先完成校准与微调，之后房间 ID 就绪应自动关联迁移
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(0.5, 0.0, -1.0), 45.0, 0.0, 0.0);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.03, 0.04, 0.05), 10.0, 20.0, -15.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  std::string err;
  ASSERT_TRUE(cal.StartStatic("hmd", "LHR-TK99", "fast", &err)) << err;
  double now = 0.0;
  for (int i = 0; i < 250 && cal.Telemetry().state == "sampling"; ++i) {
    now += 0.02;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    const Eigen::Isometry3d a = trueY * b * trueCInv;
    CalibRefPose hmd{"HMD-1", true, true, 0.8, a};
    CalibTargetPose tgt{"LHR-TK99", true, true, TrackingState::Tracking, 2, 0.8, b};
    cal.Step(now, &hmd, {}, {tgt});
  }
  ASSERT_EQ(cal.Telemetry().state, "aligned");

  SpaceCalibManual manual;
  manual.xCm = 12.5;
  manual.yCm = -4.0;
  manual.zCm = 8.0;
  manual.yawDeg = 10.0;
  manual.pitchDeg = -2.0;
  manual.rollDeg = 1.5;
  manual.scalePct = 135.0;  // 超出上限应被自动限制在 120.0
  cal.SetManual(manual);
  EXPECT_DOUBLE_EQ(cal.Telemetry().manual.scalePct, 120.0);
  EXPECT_NEAR(cal.EffectiveScale(), 1.20, 1e-9);

  // 关联到正式房间 ID
  cal.SetRoomId("room-alpha");
  EXPECT_EQ(cal.Telemetry().roomId, "room-alpha");
  EXPECT_TRUE(cal.Active());
  const Eigen::Isometry3d adjustedRaw = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());

  // 停用开关应立即旁路校准与缩放，重新启用后无损恢复
  const Eigen::Isometry3d fallback = MakeIso(Eigen::Vector3d(-9.0, 0.0, 0.0), 0.0, 0.0, 0.0);
  cal.SetEnabled(false, std::nullopt);
  EXPECT_FALSE(cal.Active());
  EXPECT_DOUBLE_EQ(cal.EffectiveScale(), 1.0);
  EXPECT_TRUE(cal.EffectiveRawFromWorld(fallback).matrix().isApprox(fallback.matrix(), 1e-12));

  cal.SetEnabled(true, true);
  EXPECT_TRUE(cal.Active());
  EXPECT_TRUE(cal.EffectiveRawFromWorld(fallback).matrix().isApprox(adjustedRaw.matrix(), 1e-12));

  // JSON 往返测试
  const nlohmann::json j = cal.ToJson();
  SpaceCalibrator loaded;
  loaded.SetRoomId("room-alpha");
  loaded.LoadFromJson(j);
  EXPECT_TRUE(loaded.Active());
  EXPECT_EQ(loaded.Telemetry().state, "aligned");
  EXPECT_DOUBLE_EQ(loaded.Telemetry().manual.xCm, 12.5);
  EXPECT_DOUBLE_EQ(loaded.Telemetry().manual.yCm, -4.0);
  EXPECT_DOUBLE_EQ(loaded.Telemetry().manual.scalePct, 120.0);
  EXPECT_NEAR(loaded.EffectiveScale(), 1.20, 1e-9);
  EXPECT_TRUE(loaded.EffectiveRawFromWorld(fallback).matrix().isApprox(adjustedRaw.matrix(), 1e-9));

  // 重置微调与清除房间
  loaded.ResetManual();
  EXPECT_DOUBLE_EQ(loaded.Telemetry().manual.scalePct, 100.0);
  EXPECT_DOUBLE_EQ(loaded.EffectiveScale(), 1.0);
  EXPECT_LT(PosErrorMm(loaded.EffectiveRawFromWorld(fallback).translation(), trueY.translation()), 1.0);

  loaded.ClearCurrentRoom();
  EXPECT_FALSE(loaded.Active());
  EXPECT_EQ(loaded.Telemetry().state, "idle");
}
