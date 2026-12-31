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

TEST(SpaceCalibrator, ContinuousMountLearningStableStartupAndCoastingFreeze) {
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

  // 2. 开机时先收到一帧带过冲的有效位姿，随后用稳定样本对齐新 Guardian 坐标系。
  const nlohmann::json persisted = cal.ToJson();
  SpaceCalibrator rebooted;
  rebooted.SetRoomId("room-cont");
  rebooted.LoadFromJson(persisted);
  EXPECT_TRUE(rebooted.Telemetry().mountLearned);
  EXPECT_TRUE(rebooted.ShouldHideTracker("LHR-HEAD"));

  const Eigen::Isometry3d session2Y = MakeIso(Eigen::Vector3d(-2.30, 0.05, 0.88), -143.0, 0.5, -0.7);
  const Eigen::Isometry3d firstB = MakeIso(Eigen::Vector3d(0.12, 1.62, -0.20), 18.0, -6.0, 3.0);
  const Eigen::Isometry3d firstA = session2Y * firstB * mountCInv;

  const CalibRefPose hmd{"PICO4-HMD", true, true, 0.2, firstA};
  const CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 1, 0.2, firstB};
  CalibTargetPose overshotTk = headTk;
  overshotTk.worldFromTarget.translation().x() += 0.030;
  const auto savedAlignment = rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  double t2 = 100.0;
  rebooted.Step(t2, &hmd, {}, {overshotTk});
  EXPECT_TRUE(rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).isApprox(savedAlignment));
  for (int i = 0; i < 3; ++i) {
    t2 += 0.04;
    rebooted.Step(t2, &hmd, {}, {headTk});
    EXPECT_TRUE(rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).isApprox(savedAlignment));
  }
  t2 += 0.04;
  rebooted.Step(t2, &hmd, {}, {headTk});
  ASSERT_EQ(rebooted.Telemetry().state, "aligned");
  ASSERT_TRUE(rebooted.Active());
  const Eigen::Isometry3d startupAlignment = rebooted.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(PosErrorMm(startupAlignment.translation(), session2Y.translation()), 0.5);
  EXPECT_LT(AngleErrorDeg(startupAlignment.linear(), session2Y.linear()), 0.05);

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

TEST(SpaceCalibrator, ContinuousCorrectionUsesStableWindowsAndWaitsAfterFastMotion) {
  SpaceCalibrator cal;
  cal.LoadFromJson({
      {"continuous", true}, {"contTrackerSerial", "LHR-HEAD"},
      {"mount", {{"learned", true}, {"trackerSerial", "LHR-HEAD"}, {"p", {0, 0, 0}}, {"q", {1, 0, 0, 0}}}},
  });
  ASSERT_TRUE(cal.Telemetry().mountLearned);
  const auto head = MakeIso(Eigen::Vector3d(0.10, 1.60, -0.20), 0.0, 0.0, 0.0);
  const CalibRefPose hmd{"QUEST3", true, true, 0.1, head};
  const CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.1, head};
  double now = 10.0;
  auto step = [&](const CalibTargetPose& tracker) {
    now += 0.04;
    cal.Step(now, &hmd, {}, {tracker});
  };
  auto offsetMm = [&] {
    return cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation().x() * 1000.0;
  };
  for (int i = 0; i < 4; ++i) step(headTk);
  ASSERT_TRUE(cal.Active());

  step(headTk);
  step(headTk);
  EXPECT_NEAR(offsetMm(), 0.0, 1e-8);
  CalibTargetPose overshotTk = headTk;
  overshotTk.worldFromTarget.translation().x() -= 0.015;
  step(overshotTk);
  // A small overshoot on the last sample contributes only its share of the window.
  const double beforeFastMotion = offsetMm();
  EXPECT_GT(beforeFastMotion, 0.3);
  EXPECT_LT(beforeFastMotion, 0.6);

  CalibTargetPose fastTk = headTk;
  fastTk.angularSpeedRad = 2.8;
  fastTk.worldFromTarget.translation().x() -= 0.035;
  for (int i = 0; i < 4; ++i) step(fastTk);
  EXPECT_DOUBLE_EQ(offsetMm(), beforeFastMotion);

  CalibTargetPose driftedTk = headTk;
  driftedTk.worldFromTarget.translation().x() -= 0.025;
  for (int i = 0; i < 3; ++i) {
    step(driftedTk);
    EXPECT_DOUBLE_EQ(offsetMm(), beforeFastMotion);
  }
  step(driftedTk);
  const double corrected = offsetMm();
  EXPECT_GT(corrected, beforeFastMotion + 1.0);
  step(driftedTk);
  EXPECT_DOUBLE_EQ(offsetMm(), corrected);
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

TEST(SpaceCalibrator, HardBypassWhenDisabledAbortsSamplingAndRestoresPassThrough) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(1.10, -0.20, -0.90), -72.0, 2.0, -1.0);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.02, 0.10, -0.04), 30.0, -10.0, 5.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();
  const Eigen::Isometry3d fallback = MakeIso(Eigen::Vector3d(-3.5, 0.4, 2.1), 19.0, 0.0, 0.0);

  SpaceCalibrator cal;
  cal.SetRoomId("room-bypass");

  // 1. 在采样中途关闭总开关：采样立即中断清空，状态退回 idle
  std::string err;
  ASSERT_TRUE(cal.StartStatic("hmd", "LHR-TK1", "fast", &err)) << err;
  double now = 0.0;
  for (int i = 0; i < 15; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.06);
    const Eigen::Isometry3d a = trueY * b * trueCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.7, a};
    CalibTargetPose tgt{"LHR-TK1", true, true, TrackingState::Tracking, 2, 0.7, b};
    cal.Step(now, &hmd, {}, {tgt});
  }
  EXPECT_GT(cal.Telemetry().samplesCollected, 5);

  cal.SetEnabled(false, std::nullopt);
  EXPECT_FALSE(cal.Enabled());
  EXPECT_FALSE(cal.Active());
  EXPECT_EQ(cal.Telemetry().state, "idle");
  EXPECT_EQ(cal.Telemetry().samplesCollected, 0);

  // 关闭期间调用 Step 完全硬旁路，不采集任何样本
  for (int i = 20; i < 40; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.06);
    const Eigen::Isometry3d a = trueY * b * trueCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.7, a};
    CalibTargetPose tgt{"LHR-TK1", true, true, TrackingState::Tracking, 2, 0.7, b};
    cal.Step(now, &hmd, {}, {tgt});
  }
  EXPECT_EQ(cal.Telemetry().samplesCollected, 0);
  EXPECT_FALSE(cal.Active());

  // 2. 开启连续校准并完成支架标定 + 设置缩放与隐藏头追，再测试关闭总开关 100% 直通还原
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    const Eigen::Isometry3d a = trueY * b * trueCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.9, a};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.9, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);
  SpaceCalibManual m;
  m.scalePct = 112.0;
  m.xCm = 6.0;
  cal.SetManual(m);
  ASSERT_TRUE(cal.Active());
  ASSERT_TRUE(cal.ShouldHideTracker("LHR-HEAD"));
  ASSERT_NEAR(cal.EffectiveScale(), 1.12, 1e-9);

  // 关闭总开关：矩阵/缩放/隐藏标志 100% 还原直通，coastingFrozen 与 liveOffsetMm 归零
  cal.SetEnabled(false, std::nullopt);
  EXPECT_FALSE(cal.Enabled());
  EXPECT_FALSE(cal.Active());
  EXPECT_DOUBLE_EQ(cal.EffectiveScale(), 1.0);
  EXPECT_FALSE(cal.ShouldHideTracker("LHR-HEAD"));
  EXPECT_FALSE(cal.Telemetry().coastingFrozen);
  EXPECT_FALSE(cal.Telemetry().liveOffsetMm.has_value());
  EXPECT_TRUE(cal.EffectiveRawFromWorld(fallback).matrix().isApprox(fallback.matrix(), 1e-12));

  // 重新开启总开关后，立即恢复房间已存校准、手动微调与头追隐藏状态
  cal.SetEnabled(true, true);
  EXPECT_TRUE(cal.Enabled());
  EXPECT_TRUE(cal.Active());
  EXPECT_TRUE(cal.ShouldHideTracker("LHR-HEAD"));
  EXPECT_NEAR(cal.EffectiveScale(), 1.12, 1e-9);
  EXPECT_FALSE(cal.EffectiveRawFromWorld(fallback).matrix().isApprox(fallback.matrix(), 1e-6));
}

TEST(SpaceCalibrator, SyncExternalConfigHotReloadsSwitchesWithoutClobberingLiveAlignment) {
  const Eigen::Isometry3d initialY = MakeIso(Eigen::Vector3d(0.60, 0.0, -1.20), 35.0, -1.0, 0.5);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.01, 0.12, -0.03), -90.0, 8.0, 2.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-sync");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD-A", false, &err)) << err;

  double now = 0.0;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    const Eigen::Isometry3d a = initialY * b * mountCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.8, a};
    CalibTargetPose headTk{"LHR-HEAD-A", true, true, TrackingState::Tracking, 2, 0.8, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);

  // 磁盘快照停留在 initialY，而驱动内存继续实时平滑跟踪到了 liveY (+4 cm)
  nlohmann::json diskConfig = cal.ToJson();
  const Eigen::Isometry3d liveY = MakeIso(initialY.translation() + Eigen::Vector3d(0.04, 0.0, -0.03), 36.2, -1.0, 0.5);
  for (int i = 0; i < 150; ++i) {
    now += 0.05;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.03);
    const Eigen::Isometry3d a = liveY * b * mountCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.4, a};
    CalibTargetPose headTk{"LHR-HEAD-A", true, true, TrackingState::Tracking, 2, 0.4, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  const Eigen::Isometry3d beforeSync = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  ASSERT_LT(PosErrorMm(beforeSync.translation(), liveY.translation()), 1.5);

  // 模拟外部桥接在旧 diskConfig 基础上打开了 hideHeadTracker 并修改了 speed：内存 liveY 绝不能被旧磁盘值回滚！
  diskConfig["hideHeadTracker"] = true;
  diskConfig["speed"] = "slow";
  cal.SyncExternalConfig(diskConfig);

  EXPECT_TRUE(cal.ShouldHideTracker("LHR-HEAD-A"));
  EXPECT_EQ(cal.Telemetry().speed, "slow");
  EXPECT_TRUE(cal.Telemetry().mountLearned);
  const Eigen::Isometry3d afterSync = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_TRUE(afterSync.matrix().isApprox(beforeSync.matrix(), 1e-12));

  // 模拟外部桥接关闭了 enabled 总开关 -> 立即硬旁路；再重新打开 -> 无损恢复
  diskConfig["enabled"] = false;
  cal.SyncExternalConfig(diskConfig);
  EXPECT_FALSE(cal.Active());
  EXPECT_FALSE(cal.ShouldHideTracker("LHR-HEAD-A"));

  diskConfig["enabled"] = true;
  cal.SyncExternalConfig(diskConfig);
  EXPECT_TRUE(cal.Active());
  EXPECT_TRUE(cal.ShouldHideTracker("LHR-HEAD-A"));

  // 模拟外部桥接切换了另一颗绑头追踪器 LHR-HEAD-B -> 转为 learning_mount 等待重新学习新支架
  diskConfig["contTrackerSerial"] = "LHR-HEAD-B";
  cal.SyncExternalConfig(diskConfig);
  EXPECT_EQ(cal.Telemetry().contTrackerSerial, "LHR-HEAD-B");
  EXPECT_FALSE(cal.Telemetry().mountLearned);
  EXPECT_EQ(cal.Telemetry().state, "learning_mount");
  EXPECT_TRUE(cal.ShouldHideTracker("LHR-HEAD-B"));
  EXPECT_FALSE(cal.ShouldHideTracker("LHR-HEAD-A"));
}

TEST(SpaceCalibrator, ContinuousFastRecenterSnapAfterThreeCalmFrames) {
  const Eigen::Isometry3d baseY = MakeIso(Eigen::Vector3d(0.40, -0.05, -0.80), 20.0, 0.5, -0.5);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.0, 0.11, -0.05), 0.0, -12.0, 0.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-recenter");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;

  double now = 5.0;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    const Eigen::Isometry3d a = baseY * b * mountCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.9, a};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.9, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);
  ASSERT_EQ(cal.Telemetry().state, "aligned");

  const Eigen::Isometry3d steadyB = MakeIso(Eigen::Vector3d(0.10, 1.65, -0.15), 5.0, -2.0, 1.0);
  // 1. 单帧偶发野值跳变 (> 50 cm) 随后立即恢复，验证第 1 帧不会误吸附污染当前矩阵
  const Eigen::Isometry3d recenteredY = MakeIso(Eigen::Vector3d(-1.25, -0.05, 0.95), -85.0, 0.5, -0.5);
  {
    now += 0.02;
    CalibRefPose glitchHmd{"QUEST3", true, true, 0.2, recenteredY * steadyB * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.2, steadyB};
    cal.Step(now, &glitchHmd, {}, {headTk});
    EXPECT_LT(PosErrorMm(cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation(), baseY.translation()), 1.0);

    now += 0.02;
    CalibRefPose normalHmd{"QUEST3", true, true, 0.2, baseY * steadyB * mountCInv};
    cal.Step(now, &normalHmd, {}, {headTk});
    EXPECT_LT(PosErrorMm(cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation(), baseY.translation()), 1.0);
  }

  // 2. 用户在串流头显中长按重置中心（大位移 > 25cm 且大偏航跳变 > 20°）：
  // 前 2 帧确认等待，第 3 帧平稳观测到达时立即 0 秒瞬时吸附至新中心 recenteredY！
  for (int frame = 1; frame <= 3; ++frame) {
    now += 0.02;
    CalibRefPose hmd{"QUEST3", true, true, 0.25, recenteredY * steadyB * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.25, steadyB};
    cal.Step(now, &hmd, {}, {headTk});
    if (frame < 3) {
      EXPECT_GT(PosErrorMm(cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation(), recenteredY.translation()), 100.0);
    }
  }

  const Eigen::Isometry3d snapped = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(PosErrorMm(snapped.translation(), recenteredY.translation()), 0.1);
  EXPECT_LT(AngleErrorDeg(snapped.linear(), recenteredY.linear()), 0.02);
  ASSERT_TRUE(cal.Telemetry().liveOffsetMm.has_value());
  EXPECT_DOUBLE_EQ(*cal.Telemetry().liveOffsetMm, 0.0);
}

TEST(SpaceCalibrator, HeadTrackerOpticalOutlierJumpDoesNotFlyOffBody) {
  const Eigen::Isometry3d baseY = MakeIso(Eigen::Vector3d(0.35, -0.02, -0.95), 28.0, 0.4, -0.3);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.0, 0.115, -0.045), 90.0, -14.0, 3.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-outlier");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;

  double now = 1.0;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    const Eigen::Isometry3d a = baseY * b * mountCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.9, a};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.9, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);

  // 先稳定跟踪数帧建立锚点
  const Eigen::Isometry3d steadyB = MakeIso(Eigen::Vector3d(0.08, 1.63, -0.18), 10.0, -3.0, 1.5);
  for (int k = 0; k < 5; ++k) {
    now += 0.033;
    CalibRefPose hmd{"QUEST3", true, true, 0.15, baseY * steadyB * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.15, steadyB};
    cal.Step(now, &hmd, {}, {headTk});
  }
  const Eigen::Isometry3d cleanY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());

  // 模拟头显完全平稳（未重置中心），仅头顶 TK 因镜面反射/单基站翻转突然跳偏 60cm + 35° 持续 1.0 秒（30 帧）：
  // 严禁在第 3 帧误判为头显重置中心瞬移，也严禁拉偏全身校准矩阵！
  const Eigen::Isometry3d reflectedB = MakeIso(Eigen::Vector3d(0.68, 1.48, -0.42), 45.0, 12.0, -8.0);
  for (int frame = 1; frame <= 30; ++frame) {
    now += 0.033;
    CalibRefPose smoothHmd{"QUEST3", true, true, 0.12, baseY * steadyB * mountCInv};
    CalibTargetPose glitchedTk{"LHR-HEAD", true, true, TrackingState::Tracking, 1, 0.18, reflectedB};
    cal.Step(now, &smoothHmd, {}, {glitchedTk});

    const Eigen::Isometry3d curY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
    EXPECT_LT(PosErrorMm(curY.translation(), cleanY.translation()), 0.01) << "frame=" << frame;
    EXPECT_LT(AngleErrorDeg(curY.linear(), cleanY.linear()), 0.001) << "frame=" << frame;
  }

  // 反射消除、头顶 TK 恢复正常双基站视线后，校准无缝衔接且零跳变
  now += 0.033;
  CalibRefPose smoothHmd{"QUEST3", true, true, 0.12, baseY * steadyB * mountCInv};
  CalibTargetPose recoveredTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.12, steadyB};
  cal.Step(now, &smoothHmd, {}, {recoveredTk});
  EXPECT_LT(PosErrorMm(cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation(), baseY.translation()), 1.0);
  ASSERT_TRUE(cal.Telemetry().liveOffsetMm.has_value());
  EXPECT_LT(*cal.Telemetry().liveOffsetMm, 1.0);
}

TEST(SpaceCalibrator, MidSessionDisconnectWarmupBlocksBootstrappedPoseJump) {
  const Eigen::Isometry3d baseY = MakeIso(Eigen::Vector3d(-0.65, 0.04, 1.25), -52.0, 0.6, -0.4);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.01, 0.12, -0.04), -90.0, 10.0, -2.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-reconnect");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;

  double now = 2.0;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    const Eigen::Isometry3d a = baseY * b * mountCInv;
    CalibRefPose hmd{"QUEST3", true, true, 0.8, a};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.8, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);
  const Eigen::Isometry3d beforeDisconnect = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());

  // 1. 模拟中途绑头 TK 断电/断连（connected = false）持续 5 秒
  const Eigen::Isometry3d headB = MakeIso(Eigen::Vector3d(0.05, 1.60, -0.10), 0.0, 0.0, 0.0);
  const Eigen::Isometry3d headA = baseY * headB * mountCInv;
  for (int i = 0; i < 10; ++i) {
    now += 0.5;
    CalibRefPose hmd{"QUEST3", true, true, 0.1, headA};
    CalibTargetPose offTk{"LHR-HEAD", false, false, TrackingState::Uninitialized, 0, 0.0, Eigen::Isometry3d::Identity()};
    cal.Step(now, &hmd, {}, {offTk});
  }

  // 2. 重新开机前 1.25 秒处于单基站未收敛 BOOTSTRAPPED 态（偏离真实位置 65cm / 28°）：
  // 1.60s 重连热身门控必须严格冻结 y_，绝不允许发生 00:31:03 式的全身瞬移！
  const Eigen::Isometry3d uncalibratedBootB = MakeIso(Eigen::Vector3d(0.70, 1.35, -0.45), 28.0, -9.0, 6.0);
  for (int i = 0; i < 25; ++i) {
    now += 0.05;  // 共 1.25s < 1.60s 热身门限
    CalibRefPose hmd{"QUEST3", true, true, 0.15, headA};
    CalibTargetPose bootTk{"LHR-HEAD", true, true, TrackingState::Tracking, 1, 0.2, uncalibratedBootB};
    cal.Step(now, &hmd, {}, {bootTk});
    const Eigen::Isometry3d curY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
    EXPECT_TRUE(curY.matrix().isApprox(beforeDisconnect.matrix(), 1e-12));
  }

  // 3. 1.25s 后滤波器进入 CALIBRATED 准确位姿，跨过 1.60s 热身期后保持丝滑稳定对齐
  for (int i = 0; i < 20; ++i) {
    now += 0.05;
    CalibRefPose hmd{"QUEST3", true, true, 0.15, headA};
    CalibTargetPose cleanTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.15, headB};
    cal.Step(now, &hmd, {}, {cleanTk});
  }
  EXPECT_LT(PosErrorMm(cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation(), baseY.translation()), 1.0);
}

TEST(SpaceCalibrator, ProtectedHeadTrackerFlagAndTiltDamping) {
  const Eigen::Isometry3d baseY = MakeIso(Eigen::Vector3d(0.0, 0.0, 0.0), 0.0, 0.0, 0.0);

  SpaceCalibrator cal;
  cal.SetRoomId("room-protect");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", false, &err)) << err;
  // 无论 hideHeadTracker 开启或关闭，绑头持续校准参考器均受防待机关机保护
  EXPECT_TRUE(cal.IsProtectedHeadTracker("LHR-HEAD"));
  EXPECT_FALSE(cal.ShouldHideTracker("LHR-HEAD"));
  EXPECT_FALSE(cal.IsProtectedHeadTracker("LHR-LEFT-FOOT"));
  EXPECT_EQ(cal.CalibrationExemptSerials(), std::vector<std::string>{"LHR-HEAD"});

  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;
  EXPECT_TRUE(cal.IsProtectedHeadTracker("LHR-HEAD"));
  EXPECT_TRUE(cal.ShouldHideTracker("LHR-HEAD"));

  cal.SetEnabled(false, std::nullopt);
  EXPECT_FALSE(cal.IsProtectedHeadTracker("LHR-HEAD"));
  EXPECT_TRUE(cal.CalibrationExemptSerials().empty());
  cal.SetEnabled(true, true);
  EXPECT_TRUE(cal.IsProtectedHeadTracker("LHR-HEAD"));
  EXPECT_EQ(cal.CalibrationExemptSerials(), std::vector<std::string>{"LHR-HEAD"});

  double now = 0.0;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    CalibRefPose hmd{"QUEST3", true, true, 0.8, baseY * b};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.8, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);

  const Eigen::Isometry3d headAtOrigin = MakeIso(Eigen::Vector3d(0.0, 1.60, 0.0), 0.0, 0.0, 0.0);
  const CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.1, headAtOrigin};
  const CalibRefPose alignedHmd{"QUEST3", true, true, 0.1, baseY * headAtOrigin};
  now += 0.033;
  cal.Step(now, &alignedHmd, {}, {headTk});

  // 从稳定头部位置开始，给足约半秒的修正时间，比较同幅度俯仰与偏航的响应。
  const Eigen::Isometry3d tiltedTargetY = MakeIso(Eigen::Vector3d(0.0, 0.0, 0.0), 3.0, 3.0, 0.0);
  const CalibRefPose tiltedHmd{"QUEST3", true, true, 0.1, tiltedTargetY * headAtOrigin};
  for (int i = 0; i < 17; ++i) {
    now += 0.033;
    cal.Step(now, &tiltedHmd, {}, {headTk});
  }
  const Eigen::Isometry3d dampedY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  const Eigen::Vector3d upAfter = dampedY.linear() * Eigen::Vector3d::UnitY();
  const double tiltMovedDeg = std::acos(std::clamp(upAfter.y(), -1.0, 1.0)) * kRadToDeg;
  const Eigen::Vector3d fwdAfter = dampedY.linear() * Eigen::Vector3d::UnitZ();
  const double yawMovedDeg = std::atan2(fwdAfter.x(), fwdAfter.z()) * kRadToDeg;
  EXPECT_GT(std::abs(yawMovedDeg), 0.7);
  EXPECT_LT(tiltMovedDeg, std::abs(yawMovedDeg) * 0.45);
}

TEST(SpaceCalibrator, FarFromOriginRotationLagDoesNotTriggerOutlierOrRecenter) {
  const Eigen::Isometry3d baseY = MakeIso(Eigen::Vector3d(0.45, 0.02, -0.80), 32.0, 0.5, -0.4);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.037, 0.060, -0.045), -35.0, 12.0, -8.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-far-origin");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;

  double now = 1.0;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    CalibRefPose hmd{"QUEST-PRO", true, true, 0.8, baseY * b * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.8, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);

  // 玩家站在距主基站原点 ~4.77m 处（复刻真实游玩区位置），先建立稳定锚点
  const Eigen::Vector3d farPos(3.96, 1.65, -2.10);
  const Eigen::Isometry3d anchorB = MakeIso(farPos, 15.0, 0.0, 0.0);
  for (int i = 0; i < 5; ++i) {
    now += 0.033;
    CalibRefPose hmd{"QUEST-PRO", true, true, 0.15, baseY * anchorB * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.15, anchorB};
    cal.Step(now, &hmd, {}, {headTk});
  }

  // 模拟玩家跨步 26 cm 并轻微转头，无线串流延迟造成 3.3° 瞬时旋转相位差（头顶位置偏差 < 5 mm）：
  // 在 4.77m 杠杆下，yInst 原点平移差高达 ~275 mm (> 250 mm)，旧逻辑会误判为 Recenter 3 帧硬跳变！
  const Eigen::Vector3d pelvisInWorld(3.96, 1.00, -2.10);
  Eigen::Vector3d prevMappedPelvis = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()) * pelvisInWorld;
  const Eigen::Isometry3d stepB = MakeIso(farPos + Eigen::Vector3d(0.18, 0.0, 0.19), 22.0, 0.0, 0.0);
  const Eigen::Isometry3d laggedHeadA =
      MakeIso((baseY * stepB).translation(), 32.0 + 22.0 + 3.3, 0.5, -0.4) * mountCInv;

  for (int frame = 1; frame <= 6; ++frame) {
    now += 0.033;
    CalibRefPose hmd{"QUEST-PRO", true, true, 0.6, laggedHeadA};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.6, stepB};
    cal.Step(now, &hmd, {}, {headTk});

    const Eigen::Vector3d curMappedPelvis = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()) * pelvisInWorld;
    const double pelvisStepMm = (curMappedPelvis - prevMappedPelvis).norm() * 1000.0;
    EXPECT_LT(pelvisStepMm, 5.0) << "frame=" << frame << " triggered an unexpected whole-body snap";
    prevMappedPelvis = curMappedPelvis;
  }
}

TEST(SpaceCalibrator, DanceHeadTurnDampsSteadyUpdateWithoutBlockingExplicitRecenter) {
  const Eigen::Isometry3d baseY = MakeIso(Eigen::Vector3d(0.30, 0.0, -0.90), -25.0, 0.3, 0.2);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.02, 0.09, -0.04), 45.0, -8.0, 3.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-dance");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;

  double now = 2.0;
  for (int i = 0; i < 260 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    CalibRefPose hmd{"QUEST-PRO", true, true, 0.8, baseY * b * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.8, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  ASSERT_TRUE(cal.Telemetry().mountLearned);
  const Eigen::Isometry3d steadyY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());

  // 1. 跳舞快速转头（角速度 2.8 rad/s > 2.4 rad/s）伴随 4.5° 串流相位滞后持续 1 秒：
  // 稳态动态权重衰减为 0，全局矩阵 y_ 保持锁定不随转头晃动全身
  const Eigen::Isometry3d laggedY = MakeIso(baseY.translation(), -20.5, 1.8, -1.2);
  for (int i = 0; i < 30; ++i) {
    now += 0.033;
    const Eigen::Isometry3d b = MakeIso(Eigen::Vector3d(0.20, 1.60, -0.30), i * 5.2, 0.0, 0.0);
    CalibRefPose hmd{"QUEST-PRO", true, true, 2.8, laggedY * b * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 2.8, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  const Eigen::Isometry3d afterDanceTurn = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(AngleErrorDeg(afterDanceTurn.linear(), steadyY.linear()), 0.01);

  // 2. 边轻微晃头（角速度 1.8 rad/s）边收到宿主显式重置中心事件 NotifyHostRecenter：3 帧瞬时吸附不受阻断
  const Eigen::Isometry3d recenteredY = MakeIso(Eigen::Vector3d(-1.10, 0.0, 0.85), 75.0, 0.3, 0.2);
  const Eigen::Isometry3d poseB = MakeIso(Eigen::Vector3d(0.20, 1.60, -0.30), 10.0, 0.0, 0.0);
  cal.NotifyHostRecenter();
  for (int frame = 1; frame <= 3; ++frame) {
    now += 0.033;
    CalibRefPose hmd{"QUEST-PRO", true, true, 1.8, recenteredY * poseB * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 1.8, poseB};
    cal.Step(now, &hmd, {}, {headTk});
  }
  const Eigen::Isometry3d afterRecenter = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(PosErrorMm(afterRecenter.translation(), recenteredY.translation()), 0.5);
  EXPECT_LT(AngleErrorDeg(afterRecenter.linear(), recenteredY.linear()), 0.05);
}

TEST(SpaceCalibrator, QualityMetricsExcellentOnRichMultiAxisAndPersisted) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(0.8, -0.1, -1.4), 68.0, -1.0, 0.5);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.01, 0.11, -0.05), 35.0, -12.0, 4.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-q-1");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;

  double now = 1.0;
  for (int i = 0; i < 240 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.05);
    CalibRefPose hmd{"QUEST3", true, true, 0.9, trueY * b * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.9, b};
    cal.Step(now, &hmd, {}, {headTk});
  }

  const auto st = cal.Telemetry();
  ASSERT_TRUE(st.mountLearned);
  EXPECT_EQ(st.qualityGrade, "excellent");
  EXPECT_GE(st.qualityScore, 85);
  EXPECT_GE(st.axisCoveragePct, 70);
  EXPECT_FALSE(st.needsMultiAxisHint);
  EXPECT_FALSE(st.qualityHint.empty());

  const nlohmann::json tj = SpaceCalibrator::TelemetryToJson(st);
  EXPECT_EQ(tj["qualityGrade"], "excellent");
  EXPECT_GE(tj["axisCoveragePct"].get<int>(), 70);
  EXPECT_GE(tj["qualityScore"].get<int>(), 85);

  // 持久化后在新房间重新加载，仍保留已学支架的数据质量评级
  const nlohmann::json saved = cal.ToJson();
  ASSERT_TRUE(saved["mount"].contains("axisCoveragePct"));
  SpaceCalibrator rebooted;
  rebooted.SetRoomId("room-q-2");
  rebooted.LoadFromJson(saved);
  const auto st2 = rebooted.Telemetry();
  EXPECT_TRUE(st2.mountLearned);
  EXPECT_EQ(st2.qualityGrade, "excellent");
  EXPECT_GE(st2.axisCoveragePct, 70);
}

TEST(SpaceCalibrator, QualityMetricsDowngradesOnHighNoiseOrNarrowRotation) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(-1.1, 0.2, 1.3), -45.0, 2.0, -1.5);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.03, 0.08, -0.04), 20.0, -10.0, 8.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  // 1. 窄角度近似单轴旋转（大幅左右转 + 较弱俯仰/翻滚）：虽能解出且残差极低，但多轴覆盖偏低、质量应降级并提示
  std::vector<CalibSamplePair> narrowSamples;
  for (int i = 0; i < 80; ++i) {
    const double t = i * 0.07;
    const Eigen::Isometry3d b = MakeIso(
        Eigen::Vector3d(0.2 * std::sin(t), 1.5, -0.3),
        55.0 * std::sin(1.2 * t),
        18.0 * std::sin(1.9 * t + 0.5),
        3.0 * std::cos(1.5 * t));
    narrowSamples.push_back({trueY * b * trueCInv, b});
  }
  Eigen::Isometry3d outY, outC;
  double rmsMm = 0.0;
  std::string err;
  lh::openvr::CalibSolveMetrics narrowMetrics;
  ASSERT_TRUE(SolveSpaceCalibration(narrowSamples, &outY, &outC, &rmsMm, &err, &narrowMetrics)) << err;
  EXPECT_LT(rmsMm, 1.0);
  EXPECT_LT(narrowMetrics.axisCoveragePct, 45)
      << "spread=" << narrowMetrics.axisSpreadRatio << " posCond=" << narrowMetrics.posCondRatio;
  EXPECT_NE(narrowMetrics.qualityGrade, "excellent");
  EXPECT_NE(narrowMetrics.qualityGrade, "good");

  // 1b. 正常佩戴自然转头（左右 ±45°、俯仰 ±25°、歪头 ±15°）：应达到数据极佳
  std::vector<CalibSamplePair> naturalHeadSamples;
  for (int i = 0; i < 80; ++i) {
    const double t = i * 0.07;
    const Eigen::Isometry3d b = MakeIso(
        Eigen::Vector3d(0.15 * std::sin(t), 1.60 + 0.08 * std::sin(1.7 * t), -0.25 + 0.12 * std::cos(1.1 * t)),
        45.0 * std::sin(1.1 * t),
        25.0 * std::sin(1.9 * t + 0.4),
        15.0 * std::cos(1.4 * t - 0.3));
    naturalHeadSamples.push_back({trueY * b * trueCInv, b});
  }
  lh::openvr::CalibSolveMetrics naturalMetrics;
  ASSERT_TRUE(SolveSpaceCalibration(naturalHeadSamples, &outY, &outC, &rmsMm, &err, &naturalMetrics)) << err;
  EXPECT_EQ(naturalMetrics.qualityGrade, "excellent")
      << "cov=" << naturalMetrics.axisCoveragePct << " spread=" << naturalMetrics.axisSpreadRatio
      << " posCond=" << naturalMetrics.posCondRatio;

  // 2. 丰富多轴轨迹叠加明显位置噪声（~28 mm 级别），质量应评为 fair 或 poor
  std::mt19937 rng(7);
  std::normal_distribution<double> noise(0.0, 0.016);  // 3D RMS ≈ sqrt(3) * 16mm ≈ 27.7mm
  std::vector<CalibSamplePair> noisySamples;
  for (int i = 0; i < 90; ++i) {
    const Eigen::Isometry3d b = FigureEightPose(i * 0.06);
    Eigen::Isometry3d a = trueY * b * trueCInv;
    a.translation() += Eigen::Vector3d(noise(rng), noise(rng), noise(rng));
    noisySamples.push_back({a, b});
  }
  lh::openvr::CalibSolveMetrics noisyMetrics;
  ASSERT_TRUE(SolveSpaceCalibration(noisySamples, &outY, &outC, &rmsMm, &err, &noisyMetrics)) << err;
  EXPECT_GT(rmsMm, 18.0);
  EXPECT_LT(rmsMm, 35.0);
  EXPECT_EQ(noisyMetrics.qualityGrade, "fair");
  EXPECT_GE(noisyMetrics.axisCoveragePct, 70);
}

TEST(SpaceCalibrator, LiveMultiAxisHintDuringMountLearningAndLegacyJsonCompat) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(0.4, 0.0, -1.0), 40.0, 0.0, 0.0);
  const Eigen::Isometry3d mountC = MakeIso(Eigen::Vector3d(0.0, 0.10, -0.03), 0.0, -10.0, 0.0);
  const Eigen::Isometry3d mountCInv = mountC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-live-hint");
  std::string err;
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, &err)) << err;

  // 1. 前 30 帧仅绕 Y 轴水平转头：应触发 needsMultiAxisHint 提示
  double now = 1.0;
  for (int i = 0; i < 65 && cal.Telemetry().samplesCollected < 30; ++i) {
    now += 0.025;
    const double yaw = 65.0 * std::sin(0.14 * i) + 2.5 * i;
    const Eigen::Isometry3d b = MakeIso(Eigen::Vector3d(0.1, 1.6, -0.2), yaw, 0.0, 0.0);
    CalibRefPose hmd{"PICO4", true, true, 0.8, trueY * b * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.8, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  const auto midSt = cal.Telemetry();
  EXPECT_EQ(midSt.state, "learning_mount");
  EXPECT_GE(midSt.samplesCollected, 20);
  EXPECT_TRUE(midSt.needsMultiAxisHint);
  EXPECT_NE(midSt.qualityHint.find("抬头"), std::string::npos) << midSt.qualityHint;

  // 2. 补充多轴转动后应顺利完成学习并消除提示
  for (int i = 0; i < 240 && !cal.Telemetry().mountLearned; ++i) {
    now += 0.025;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.055);
    CalibRefPose hmd{"PICO4", true, true, 0.9, trueY * b * mountCInv};
    CalibTargetPose headTk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.9, b};
    cal.Step(now, &hmd, {}, {headTk});
  }
  const auto doneSt = cal.Telemetry();
  ASSERT_TRUE(doneSt.mountLearned);
  EXPECT_FALSE(doneSt.needsMultiAxisHint);
  EXPECT_NE(doneSt.qualityGrade, "none");

  // 3. 兼容旧版 settings.json（无 axisCoveragePct 字段，仅房间 rmsErrorMm）
  const nlohmann::json legacy = {
      {"enabled", true},
      {"autoApply", true},
      {"continuous", false},
      {"rooms",
       {{"legacy-room",
         {{"hasY", true},
          {"p", {0.5, 0.1, -0.8}},
          {"q", {1.0, 0.0, 0.0, 0.0}},
          {"rmsErrorMm", 4.2}}}}},
  };
  SpaceCalibrator legacyCal;
  legacyCal.SetRoomId("legacy-room");
  legacyCal.LoadFromJson(legacy);
  const auto legSt = legacyCal.Telemetry();
  EXPECT_EQ(legSt.qualityGrade, "excellent");
  EXPECT_EQ(legSt.axisCoveragePct, -1);
  EXPECT_GE(legSt.qualityScore, 85);
}

TEST(SpaceCalibrator, StaticCalibrationAutoAlignsWirelessStreamingLag) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(-1.75, 0.28, 2.40), -112.0, 4.2, -3.1);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.05, 0.08, -0.04), 135.0, -37.0, 62.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  // 复刻真实远原点游玩区 (4.5 m) + 无线串流 42 ms 固定相位滞后
  auto correlatedFig8 = [](double t) {
    const Eigen::Vector3d pos(
        3.90 + 0.35 * std::cos(1.8 * t),
        1.35 + 0.20 * std::cos(3.6 * t),
        -2.10 + 0.16 * std::sin(1.8 * t));
    const double yaw = 38.0 * std::sin(1.8 * t);
    const double pitch = 26.0 * std::sin(3.6 * t + 0.3);
    const double roll = 22.0 * std::cos(1.8 * t - 0.2);
    return MakeIso(pos, yaw, pitch, roll);
  };

  SpaceCalibrator cal;
  cal.SetRoomId("room-lag-test");
  std::string err;
  ASSERT_TRUE(cal.StartStatic("QUEST-RIGHT", "LHR-TK01", "normal", &err)) << err;

  std::mt19937 rng(123);
  std::normal_distribution<double> posNoise(0.0, 0.0005);  // 0.5 mm 传感器噪声
  constexpr double kStreamingLagSec = 0.042;               // 42 ms 串流延迟

  double now = 1.0;
  for (int step = 0; step < 1200 && cal.Telemetry().state == "sampling"; ++step) {
    now += 0.011;  // ~90 Hz 宿主轮询节拍
    const Eigen::Isometry3d b = correlatedFig8(now);
    Eigen::Isometry3d a = trueY * correlatedFig8(now - kStreamingLagSec) * trueCInv;
    a.translation() += Eigen::Vector3d(posNoise(rng), posNoise(rng), posNoise(rng));

    CalibRefPose ref{"QUEST-RIGHT", true, true, 1.4, a};
    CalibTargetPose tgt{"LHR-TK01", true, true, TrackingState::Tracking, 2, 1.4, b};
    cal.Step(now, nullptr, {ref}, {tgt});
  }

  const auto st = cal.Telemetry();
  ASSERT_EQ(st.state, "aligned") << "lastError=" << st.lastError;
  EXPECT_LT(st.rmsErrorMm, 4.0);

  const Eigen::Isometry3d estY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  const Eigen::Vector3d bodyPoint(3.90, 1.35, -2.10);
  EXPECT_LT(AngleErrorDeg(estY.linear(), trueY.linear()), 0.5);
  EXPECT_LT(PosErrorMm(estY * bodyPoint, trueY * bodyPoint), 5.0);
}

TEST(SpaceCalibrator, StaticCalibrationBlocksPureTranslationAndResistsOutliers) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(0.85, -0.15, -1.60), 62.0, -1.8, 1.2);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.04, -0.05, 0.06), -40.0, 18.0, 95.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  // 1. 纯平移挥动（0° 旋转、大幅 60 cm 移动）：绝不能被当作有效样本刷满队列
  SpaceCalibrator cal;
  std::string err;
  ASSERT_TRUE(cal.StartStatic("QUEST-LEFT", "LHR-TK02", "fast", &err)) << err;
  double now = 2.0;
  for (int i = 0; i < 120; ++i) {
    now += 0.045;
    const Eigen::Vector3d p(0.35 * std::sin(0.12 * i), 1.20 + 0.25 * std::cos(0.18 * i), -0.40);
    const Eigen::Isometry3d b = MakeIso(p, 0.0, 0.0, 0.0);
    CalibRefPose ref{"QUEST-LEFT", true, true, 0.1, trueY * b * trueCInv};
    CalibTargetPose tgt{"LHR-TK02", true, true, TrackingState::Tracking, 2, 0.1, b};
    cal.Step(now, nullptr, {ref}, {tgt});
  }
  EXPECT_EQ(cal.Telemetry().state, "sampling");
  EXPECT_EQ(cal.Telemetry().samplesCollected, 1);

  // 2. 参考设备静止（头显不动）、手挥目标 TK 的非刚性误操作：不入队并给出未同步提示
  for (int i = 0; i < 15; ++i) {
    now += 0.045;
    const Eigen::Isometry3d staticA = trueY * MakeIso(Eigen::Vector3d(0.0, 1.6, 0.0), 0.0, 0.0, 0.0) * trueCInv;
    const Eigen::Isometry3d spinB = MakeIso(Eigen::Vector3d(0.2, 1.2, -0.4), i * 12.0, i * 6.0, 0.0);
    CalibRefPose ref{"QUEST-LEFT", true, true, 0.05, staticA};
    CalibTargetPose tgt{"LHR-TK02", true, true, TrackingState::Tracking, 2, 1.5, spinB};
    cal.Step(now, nullptr, {ref}, {tgt});
  }
  EXPECT_EQ(cal.Telemetry().samplesCollected, 1);
  EXPECT_TRUE(cal.Telemetry().needsMultiAxisHint);
  EXPECT_NE(cal.Telemetry().qualityHint.find("未同步"), std::string::npos) << cal.Telemetry().qualityHint;

  // 3. 含 10% 大幅 25 cm 手滑离群帧：Huber IRLS 仍精确恢复，不被离群点拉飞
  std::vector<CalibSamplePair> samplesWithSlips;
  samplesWithSlips.reserve(100);
  for (int i = 0; i < 100; ++i) {
    const Eigen::Isometry3d b = FigureEightPose(i * 0.055);
    Eigen::Isometry3d a = trueY * b * trueCInv;
    if (i < 10) {
      a.translation() += Eigen::Vector3d(0.22, -0.14, 0.16);
    }
    samplesWithSlips.push_back({a, b, i * 0.05});
  }
  Eigen::Isometry3d outY, outC;
  double rmsMm = 0.0;
  ASSERT_TRUE(SolveSpaceCalibration(samplesWithSlips, &outY, &outC, &rmsMm, &err)) << err;
  const Eigen::Vector3d bodyPt(0.0, 1.35, -0.45);
  EXPECT_LT(AngleErrorDeg(outY.linear(), trueY.linear()), 0.3);
  EXPECT_LT(PosErrorMm(outY * bodyPt, trueY * bodyPt), 3.0);
  EXPECT_LT(PosErrorMm(outC.translation(), trueC.translation()), 3.0);
}

TEST(SpaceCalibrator, StaticRecalibrationResetsStaleManualAndEmitsLiveMotionHints) {
  const Eigen::Isometry3d trueY = MakeIso(Eigen::Vector3d(-0.60, 0.10, 1.15), -38.0, 1.5, -1.0);
  const Eigen::Isometry3d trueC = MakeIso(Eigen::Vector3d(0.03, 0.07, -0.04), 25.0, -15.0, 10.0);
  const Eigen::Isometry3d trueCInv = trueC.inverse();

  SpaceCalibrator cal;
  cal.SetRoomId("room-manual-reset");
  SpaceCalibManual stale;
  stale.xCm = 35.0;
  stale.yCm = -12.0;
  stale.yawDeg = 14.0;
  stale.scalePct = 112.0;
  cal.SetManual(stale);
  ASSERT_NEAR(cal.EffectiveScale(), 1.12, 1e-9);

  std::string err;
  ASSERT_TRUE(cal.StartStatic("QUEST-RIGHT", "LHR-TK03", "fast", &err)) << err;

  // 过快转动时应给出减速提示；丢光遮挡时应给出遮挡提示
  double now = 1.0;
  {
    const Eigen::Isometry3d b = FigureEightPose(0.1);
    CalibRefPose fastRef{"QUEST-RIGHT", true, true, 5.2, trueY * b * trueCInv};
    CalibTargetPose fastTgt{"LHR-TK03", true, true, TrackingState::Tracking, 2, 5.2, b};
    cal.Step(now, nullptr, {fastRef}, {fastTgt});
    EXPECT_TRUE(cal.Telemetry().needsMultiAxisHint);
    EXPECT_NE(cal.Telemetry().qualityHint.find("过快"), std::string::npos) << cal.Telemetry().qualityHint;

    now += 0.05;
    CalibRefPose okRef{"QUEST-RIGHT", true, true, 0.8, trueY * b * trueCInv};
    CalibTargetPose occludedTgt{"LHR-TK03", true, false, TrackingState::Coasting, 0, 0.8, b};
    cal.Step(now, nullptr, {okRef}, {occludedTgt});
    EXPECT_NE(cal.Telemetry().qualityHint.find("遮挡"), std::string::npos) << cal.Telemetry().qualityHint;
  }

  // 完成正常单次校准后，旧 manual 偏移与缩放必须自动清零，避免叠在新校准结果上造成平移错位
  for (int i = 0; i < 400 && cal.Telemetry().state == "sampling"; ++i) {
    now += 0.045;
    const Eigen::Isometry3d b = FigureEightPose(i * 0.055);
    CalibRefPose ref{"QUEST-RIGHT", true, true, 1.0, trueY * b * trueCInv};
    CalibTargetPose tgt{"LHR-TK03", true, true, TrackingState::Tracking, 2, 1.0, b};
    cal.Step(now, nullptr, {ref}, {tgt});
  }

  const auto done = cal.Telemetry();
  ASSERT_EQ(done.state, "aligned") << "lastError=" << done.lastError;
  EXPECT_TRUE(done.manual.IsIdentity());
  EXPECT_DOUBLE_EQ(cal.EffectiveScale(), 1.0);
  const Eigen::Isometry3d estY = cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity());
  EXPECT_LT(PosErrorMm(estY.translation(), trueY.translation()), 1.0);
  EXPECT_LT(AngleErrorDeg(estY.linear(), trueY.linear()), 0.1);
}

namespace {

nlohmann::json LegacyRoomCalibration(bool continuous) {
  return {
      {"continuous", continuous}, {"targetSerial", "LHR-HAND"}, {"contTrackerSerial", "LHR-HEAD"},
      {"mount", {{"learned", true}, {"trackerSerial", "LHR-HEAD"}, {"p", {0, 0, 0}}, {"q", {1, 0, 0, 0}},
                 {"rmsErrorMm", 2.0}, {"axisCoveragePct", 90}}},
      {"rooms", {{"A", {{"hasY", true}, {"p", {1, 0, 0}}, {"q", {1, 0, 0, 0}},
                        {"manual", {{"xCm", 4.0}, {"scalePct", 98.0}}},
                        {"rmsErrorMm", 6.0}, {"axisCoveragePct", 70}}}}},
  };
}

void FeedHeadPoses(SpaceCalibrator& cal, double x, int count) {
  const auto y = MakeIso(Eigen::Vector3d(x, 0.0, 0.0), 0.0, 0.0, 0.0);
  for (int i = 0; i < count; ++i) {
    const auto b = FigureEightPose(i * 0.035);
    CalibRefPose hmd{"HMD", true, true, 0.7, y * b};
    CalibTargetPose tk{"LHR-HEAD", true, true, TrackingState::Tracking, 2, 0.7, b};
    cal.Step(i * 0.03, &hmd, {}, {tk});
  }
}

double MappedX(const SpaceCalibrator& cal) {
  return cal.EffectiveRawFromWorld(Eigen::Isometry3d::Identity()).translation().x();
}

}  // namespace

TEST(SpaceCalibrator, ProfileModeChangesAndRestartPreserveBothSolvesAndManualOffsets) {
  SpaceCalibrator cal;
  cal.LoadFromJson(LegacyRoomCalibration(false));
  cal.SetRoomId("A");
  ASSERT_TRUE(cal.Telemetry().staticSaved);
  EXPECT_FALSE(cal.Telemetry().continuousSaved);
  EXPECT_NEAR(MappedX(cal), 1.04, 1e-9);
  ASSERT_TRUE(cal.SetContinuous(true, std::nullopt, false, nullptr));
  EXPECT_FALSE(cal.Active());
  EXPECT_TRUE(cal.Telemetry().manual.IsIdentity());
  FeedHeadPoses(cal, 2.0, 10);
  ASSERT_TRUE(cal.Active());
  EXPECT_NEAR(MappedX(cal), 2.0, 1e-9);
  SpaceCalibManual adjust;
  adjust.xCm = -9.0;
  adjust.scalePct = 105.0;
  cal.SetManual(adjust);
  const auto status = SpaceCalibrator::TelemetryToJson(cal.Telemetry());
  EXPECT_EQ(status.at("staticSaved"), true);
  EXPECT_EQ(status.at("continuousSaved"), true);

  for (int cycle = 0; cycle < 5; ++cycle) {
    const auto persisted = cal.ToJson();
    EXPECT_NEAR(persisted.at("rooms").at("A").at("p").at(0).get<double>(), 1.0, 1e-9);
    EXPECT_NEAR(persisted.at("continuousRooms").at("A").at("p").at(0).get<double>(), 2.0, 1e-9);
    SpaceCalibrator saved;
    saved.SetRoomId("A");
    saved.LoadFromJson(persisted);
    ASSERT_TRUE(saved.Telemetry().continuous);
    EXPECT_NEAR(MappedX(saved), 1.91, 1e-9);
    EXPECT_DOUBLE_EQ(saved.EffectiveScale(), 1.05);
    EXPECT_DOUBLE_EQ(saved.Telemetry().rmsErrorMm, 2.0);
    EXPECT_EQ(saved.Telemetry().axisCoveragePct, 90);
    ASSERT_TRUE(saved.SetContinuous(false, std::nullopt, std::nullopt, nullptr));
    EXPECT_NEAR(MappedX(saved), 1.04, 1e-9);
    EXPECT_DOUBLE_EQ(saved.EffectiveScale(), 0.98);
    EXPECT_DOUBLE_EQ(saved.Telemetry().rmsErrorMm, 6.0);
    EXPECT_EQ(saved.Telemetry().axisCoveragePct, 70);
    EXPECT_EQ(saved.Telemetry().targetSerial, "LHR-HAND");
    EXPECT_EQ(saved.Telemetry().contTrackerSerial, "LHR-HEAD");
    cal.LoadFromJson(saved.ToJson());
    cal.SyncExternalConfig({{"continuous", true}});
    EXPECT_NEAR(MappedX(cal), 1.91, 1e-9);
  }

  ASSERT_TRUE(cal.StartStatic("hmd", "LHR-HAND", "fast", nullptr));
  EXPECT_NEAR(MappedX(cal), 1.04, 1e-9);
  cal.Cancel();
  ASSERT_TRUE(cal.SetContinuous(true, std::nullopt, std::nullopt, nullptr));
  EXPECT_NEAR(MappedX(cal), 1.91, 1e-9);
}

TEST(SpaceCalibrator, ProfileLegacyContinuousOnlyRestoresForItsHeadTracker) {
  SpaceCalibrator cal;
  cal.SetRoomId("A");
  cal.LoadFromJson(LegacyRoomCalibration(true));
  ASSERT_TRUE(cal.Telemetry().continuousSaved);
  EXPECT_TRUE(cal.ToJson().at("rooms").empty());
  EXPECT_EQ(cal.ToJson().at("continuousRooms").at("A").at("trackerSerial"), "LHR-HEAD");
  ASSERT_FALSE(cal.SetContinuous(true, "", true, nullptr));
  EXPECT_EQ(cal.Telemetry().contTrackerSerial, "LHR-HEAD");
  EXPECT_FALSE(cal.Telemetry().hideHeadTracker);
  ASSERT_TRUE(cal.SetContinuous(false, std::nullopt, std::nullopt, nullptr));
  EXPECT_FALSE(cal.Active());
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-OTHER", false, nullptr));
  EXPECT_FALSE(cal.Active());
  EXPECT_FALSE(cal.Telemetry().continuousSaved);
  EXPECT_FALSE(cal.Telemetry().mountLearned);
  EXPECT_TRUE(cal.Telemetry().manual.IsIdentity());
  EXPECT_EQ(cal.Telemetry().state, "learning_mount");

  SpaceCalibrator loaded;
  loaded.LoadFromJson(cal.ToJson());
  loaded.SetRoomId("A");
  EXPECT_FALSE(loaded.Active());
  EXPECT_FALSE(loaded.Telemetry().mountLearned);
  loaded.SyncExternalConfig({{"contTrackerSerial", "LHR-HEAD"}});
  ASSERT_TRUE(loaded.Telemetry().mountLearned);
  EXPECT_NEAR(MappedX(loaded), 1.04, 1e-9);
  loaded.SyncExternalConfig({{"contTrackerSerial", "LHR-OTHER"}});
  EXPECT_FALSE(loaded.Active());
  EXPECT_FALSE(loaded.Telemetry().mountLearned);
}

TEST(SpaceCalibrator, ProfileExternalModeChangeAppliesOnlyTheSelectedRoomAndMode) {
  SpaceCalibrator cal;
  cal.SetRoomId("A");
  cal.LoadFromJson(LegacyRoomCalibration(false));
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", false, nullptr));
  FeedHeadPoses(cal, 2.0, 10);
  auto disk = cal.ToJson();
  disk["continuousRooms"]["A"]["p"] = {9, 0, 0};  // 已过期的连续结果
  disk["rooms"]["A"]["manual"]["xCm"] = 12.0;
  disk["continuous"] = false;
  cal.SyncExternalConfig(disk);
  EXPECT_NEAR(MappedX(cal), 1.12, 1e-9);
  disk["continuous"] = true;  // 连续切换时桥接层可能仍持有同一份旧磁盘快照
  cal.SyncExternalConfig(disk);
  EXPECT_NEAR(MappedX(cal), 2.0, 1e-9);
  disk = cal.ToJson();
  disk["continuousRooms"]["A"]["manual"]["xCm"] = -8.0;
  cal.SyncExternalConfig(disk);
  EXPECT_NEAR(MappedX(cal), 1.92, 1e-9);
  cal.SyncExternalConfig({{"continuous", false}});
  EXPECT_NEAR(MappedX(cal), 1.12, 1e-9);
  disk["rooms"].erase("A");
  disk["continuousRooms"].erase("A");
  disk["continuous"] = false;
  cal.SyncExternalConfig(disk);
  EXPECT_FALSE(cal.Active());
  EXPECT_FALSE(cal.Telemetry().staticSaved);
  EXPECT_FALSE(cal.Telemetry().continuousSaved);
  EXPECT_TRUE(cal.Telemetry().mountLearned);
}

TEST(SpaceCalibrator, ProfileRoomLossRelearnAndClearKeepOtherRoomsAndMount) {
  SpaceCalibrator cal;
  cal.LoadFromJson(LegacyRoomCalibration(false));
  cal.SetRoomId("A");
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", false, nullptr));
  FeedHeadPoses(cal, 2.0, 10);
  ASSERT_TRUE(cal.Active());
  const auto beforeLoss = cal.ToJson();
  cal.SetRoomId("");
  EXPECT_FALSE(cal.Active());
  EXPECT_TRUE(cal.Telemetry().manual.IsIdentity());
  SpaceCalibManual adjust;
  adjust.xCm = 31.0;
  cal.SetManual(adjust);
  FeedHeadPoses(cal, 5.0, 30);
  EXPECT_FALSE(cal.Active());
  EXPECT_EQ(cal.ToJson(), beforeLoss);
  cal.SetRoomId("A");
  EXPECT_NEAR(MappedX(cal), 2.0, 1e-9);

  cal.BeginRoomRelearn();
  cal.SetRoomId("B");
  EXPECT_TRUE(cal.Telemetry().mountLearned);
  EXPECT_FALSE(cal.Active());
  EXPECT_FALSE(cal.Telemetry().staticSaved);
  EXPECT_FALSE(cal.Telemetry().continuousSaved);
  cal.SetManual(adjust);
  ASSERT_TRUE(cal.SetContinuous(false, std::nullopt, std::nullopt, nullptr));
  EXPECT_FALSE(cal.Active());
  adjust.xCm = 22.0;
  cal.SetManual(adjust);
  cal.SetRoomId("A");
  EXPECT_NEAR(MappedX(cal), 1.04, 1e-9);
  cal.ClearCurrentRoom();
  EXPECT_FALSE(cal.Telemetry().staticSaved);
  EXPECT_FALSE(cal.Telemetry().continuousSaved);
  EXPECT_TRUE(cal.Telemetry().mountLearned);

  SpaceCalibrator loaded;
  loaded.LoadFromJson(cal.ToJson());
  loaded.SetRoomId("B");
  EXPECT_NEAR(MappedX(loaded), 0.22, 1e-9);
  ASSERT_TRUE(loaded.SetContinuous(true, std::nullopt, std::nullopt, nullptr));
  EXPECT_NEAR(MappedX(loaded), 0.31, 1e-9);
  loaded.SetRoomId("A");
  EXPECT_FALSE(loaded.Active());
}

TEST(SpaceCalibrator, ProfileDefaultIsBoundOnlyOnceAndLegacyCopiesDoNotLeak) {
  SpaceCalibrator cal;
  SpaceCalibManual adjust;
  adjust.xCm = 12.0;
  cal.SetManual(adjust);
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", false, nullptr));
  adjust.xCm = 24.0;
  cal.SetManual(adjust);
  const auto pending = cal.ToJson();
  cal.SetRoomId("A");
  const auto saved = cal.ToJson();
  EXPECT_FALSE(saved.at("rooms").contains("default"));
  EXPECT_FALSE(saved.at("continuousRooms").contains("default"));
  EXPECT_NEAR(MappedX(cal), 0.24, 1e-9);
  cal.SetRoomId("");
  cal.SyncExternalConfig(pending);
  cal.SetRoomId("B");
  cal.SyncExternalConfig(pending);
  EXPECT_FALSE(cal.Active());
  ASSERT_TRUE(cal.SetContinuous(false, std::nullopt, std::nullopt, nullptr));
  EXPECT_FALSE(cal.Active());
  cal.SetRoomId("A");
  EXPECT_NEAR(MappedX(cal), 0.12, 1e-9);

  auto legacy = LegacyRoomCalibration(false);
  legacy["rooms"]["default"] = legacy.at("rooms").at("A");
  SpaceCalibrator loaded;
  loaded.LoadFromJson(legacy);
  EXPECT_FALSE(loaded.Active());
  loaded.SetRoomId("B");
  EXPECT_FALSE(loaded.Active());
  EXPECT_FALSE(loaded.ToJson().at("rooms").contains("default"));
  loaded.SetRoomId("A");
  EXPECT_NEAR(MappedX(loaded), 1.04, 1e-9);
}

TEST(SpaceCalibrator, ProfileRoomChangesCancelIncompleteStaticAndMountSamples) {
  SpaceCalibrator cal;
  ASSERT_TRUE(cal.StartStatic("hmd", "LHR-HEAD", "fast", nullptr));
  FeedHeadPoses(cal, 1.0, 15);
  const int firstSamples = cal.Telemetry().samplesCollected;
  ASSERT_GT(firstSamples, 0);
  cal.SetRoomId("A");
  EXPECT_EQ(cal.Telemetry().samplesCollected, firstSamples);
  cal.SetRoomId("B");
  EXPECT_EQ(cal.Telemetry().samplesCollected, 0);
  EXPECT_EQ(cal.Telemetry().state, "idle");
  EXPECT_TRUE(cal.TakeStartBuzzSerial().empty());
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", false, nullptr));
  FeedHeadPoses(cal, 2.0, 15);
  ASSERT_GT(cal.Telemetry().samplesCollected, 0);
  cal.BeginRoomRelearn();
  EXPECT_EQ(cal.Telemetry().samplesCollected, 0);
  EXPECT_FALSE(cal.StartStatic("hmd", "LHR-HEAD", "fast", nullptr));
  FeedHeadPoses(cal, 2.0, 25);
  EXPECT_EQ(cal.Telemetry().samplesCollected, 0);
  cal.SetRoomId("C");
  FeedHeadPoses(cal, 3.0, 15);
  EXPECT_GT(cal.Telemetry().samplesCollected, 0);
  cal.SetRoomId("B");
  EXPECT_EQ(cal.Telemetry().samplesCollected, 0);
}

TEST(SpaceCalibrator, ProfileAutoApplyOffKeepsPreviouslySavedSolves) {
  auto disk = LegacyRoomCalibration(false);
  disk["autoApply"] = false;
  SpaceCalibrator cal;
  cal.SetRoomId("A");
  cal.LoadFromJson(disk);
  EXPECT_FALSE(cal.Active());
  EXPECT_TRUE(cal.Telemetry().staticSaved);
  SpaceCalibManual manual;
  manual.xCm = -11.0;
  cal.SetManual(manual);
  ASSERT_TRUE(cal.SetContinuous(true, std::nullopt, std::nullopt, nullptr));
  ASSERT_TRUE(cal.SetContinuous(false, std::nullopt, std::nullopt, nullptr));
  EXPECT_FALSE(cal.Active());
  cal.SetEnabled(std::nullopt, true);
  EXPECT_NEAR(MappedX(cal), 0.89, 1e-9);
}

TEST(SpaceCalibrator, ProfileHotReloadRejectsMissingOrMismatchedHeadTracker) {
  SpaceCalibrator cal;
  cal.SetRoomId("A");
  auto legacy = LegacyRoomCalibration(true);
  legacy["contTrackerSerial"] = "";
  legacy.erase("mount");
  cal.LoadFromJson(legacy);
  EXPECT_FALSE(cal.Active());
  cal.SyncExternalConfig(legacy);
  EXPECT_FALSE(cal.Active());
  EXPECT_FALSE(cal.Telemetry().continuousSaved);
  EXPECT_FALSE(cal.Telemetry().mountLearned);

  cal.LoadFromJson(LegacyRoomCalibration(true));
  ASSERT_TRUE(cal.Active());
  auto foreign = cal.ToJson();
  foreign["continuousRooms"]["A"]["trackerSerial"] = "LHR-FOREIGN";
  cal.SyncExternalConfig(foreign);
  EXPECT_FALSE(cal.Active());
  EXPECT_FALSE(cal.Telemetry().continuousSaved);
  EXPECT_TRUE(cal.Telemetry().mountLearned);
  EXPECT_TRUE(cal.Telemetry().manual.IsIdentity());
  EXPECT_EQ(cal.Telemetry().contTrackerSerial, "LHR-HEAD");
}

TEST(SpaceCalibrator, ProfilePreferenceChangesKeepPendingWorkAndUnsavedEdits) {
  SpaceCalibrator cal;
  cal.SetRoomId("A");
  cal.SetManual({3.0});
  cal.SyncExternalConfig({{"hideHeadTracker", true}});
  EXPECT_TRUE(cal.TakeDirty());
  cal.SyncExternalConfig({{"enabled", false}});
  EXPECT_FALSE(cal.TakeDirty());
  EXPECT_FALSE(cal.Active());
  cal.SyncExternalConfig({{"enabled", true}});
  EXPECT_FALSE(cal.TakeDirty());
  EXPECT_NEAR(MappedX(cal), 0.03, 1e-9);

  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", false, nullptr));
  FeedHeadPoses(cal, 1.0, 10);
  const int samples = cal.Telemetry().samplesCollected;
  ASSERT_GT(samples, 0);
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-HEAD", true, nullptr));
  cal.SyncExternalConfig({{"hideHeadTracker", false}});
  EXPECT_EQ(cal.Telemetry().samplesCollected, samples);
  ASSERT_TRUE(cal.SetContinuous(true, "LHR-OTHER", false, nullptr));
  EXPECT_EQ(cal.Telemetry().samplesCollected, 0);
  EXPECT_FALSE(cal.Active());
  ASSERT_TRUE(cal.SetContinuous(false, std::nullopt, std::nullopt, nullptr));
  EXPECT_NEAR(MappedX(cal), 0.03, 1e-9);
}
