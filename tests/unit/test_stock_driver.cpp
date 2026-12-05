#include "stock_driver.hpp"

#include <gtest/gtest.h>
#include <chrono>
#include <stdexcept>

namespace {
using namespace openhouse::installer;

class StockDriver : public ::testing::Test {
 protected:
  void SetUp() override {
    auto scratch = fs::temp_directory_path() / ("xjb-stock-test-" +
                   std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    ASSERT_TRUE(fs::create_directory(scratch));
    dir = scratch;
    target = dir / "driver_lighthouse";
    backup = dir / "driver_lighthouse.stock";
    ASSERT_TRUE(ReadFile(Path(LH_TEST_STOCK_DRIVER), &stock));
    ASSERT_TRUE(WriteFileAtomic(target, stock));
    KeepStockDriver(target, backup, log);
  }
  void TearDown() override {
    if (!dir.empty()) { std::error_code ec; fs::remove_all(dir, ec); }
  }
  static std::string Bytes(const fs::path& path) {
    std::string bytes;
    EXPECT_TRUE(ReadFile(path, &bytes));
    return bytes;
  }
  const InstallLog log = [](const std::string&) {};
  fs::path dir, target, backup;
  std::string stock;
};

TEST_F(StockDriver, TruncatedOrMissingActiveDriverCanBeRestored) {
  ASSERT_TRUE(WriteFileAtomic(target, stock.substr(0, stock.size() / 4)));
  KeepStockDriver(target, backup, log);
  EXPECT_EQ(Bytes(backup), stock);
  RestoreStockDriver(target, backup, log);
  EXPECT_EQ(Bytes(target), stock);
  EXPECT_EQ(Bytes(backup), stock);
  ASSERT_TRUE(fs::remove(target));
  RestoreStockDriver(target, backup, log);
  EXPECT_EQ(Bytes(target), stock);
}

TEST_F(StockDriver, FailedWritePreservesThePreviousBackup) {
  const std::string next = stock + "updated";
  ASSERT_TRUE(WriteFileAtomic(target, next));
  // Prevent the verified previous copy from being published.
  ASSERT_TRUE(fs::create_directory(fs::path(backup) += ".previous"));
  EXPECT_THROW(KeepStockDriver(target, backup, log), std::runtime_error);
  EXPECT_EQ(Bytes(target), next);
  EXPECT_EQ(Bytes(backup), stock);
}

TEST_F(StockDriver, UpdatedSteamDriverRetainsThePreviousGeneration) {
  const std::string next = stock + "updated";
  ASSERT_TRUE(WriteFileAtomic(target, next));
  RestoreStockDriver(target, backup, log);
  EXPECT_EQ(Bytes(backup), stock);
  EXPECT_EQ(Bytes(target), next);
  KeepStockDriver(target, backup, log);
  EXPECT_EQ(Bytes(backup), next);
  EXPECT_EQ(Bytes(fs::path(backup) += ".previous"), stock);
  ASSERT_TRUE(WriteFileAtomic(target, stock + kOpenhouseDriverMarker));
  RestoreStockDriver(target, backup, log);
  EXPECT_EQ(Bytes(target), next);
  EXPECT_FALSE(fs::exists(backup));
}

TEST_F(StockDriver, UninstallRefusesChangedBackupEvenIfItsHeaderSurvives) {
  const std::string installed = stock + kOpenhouseDriverMarker;
  ASSERT_TRUE(WriteFileAtomic(target, installed));
  ASSERT_TRUE(WriteFileAtomic(backup, stock + "unexpected bytes"));
  EXPECT_THROW(RestoreStockDriver(target, backup, log), std::runtime_error);
  EXPECT_EQ(Bytes(target), installed);
  EXPECT_EQ(Bytes(backup), stock + "unexpected bytes");
}

TEST_F(StockDriver, InstallersExcludeOneAnotherAndReleaseTheLock) {
  { DriverInstallLock first(dir);
    EXPECT_THROW({ DriverInstallLock second(dir); }, std::runtime_error);
  }
  EXPECT_NO_THROW({ DriverInstallLock next(dir); });
}

#ifdef _WIN32
TEST_F(StockDriver, AccessDeniedWhileOpeningTheLockReachesTheElevationHandler) {
  const auto lockFile = dir / ".xjbhouse-install.lock";
  ASSERT_TRUE(WriteFileAtomic(lockFile, "test"));
  fs::permissions(lockFile, fs::perms::owner_read, fs::perm_options::replace);
  try {
    DriverInstallLock lock(dir);
    ADD_FAILURE() << "Acquired a read-only install lock";
  } catch (const std::runtime_error& error) {
    EXPECT_NE(std::string(error.what()).find("access denied"), std::string::npos);
  }
  std::error_code ec;
  fs::permissions(lockFile, fs::perms::owner_write, fs::perm_options::add, ec);
}
#endif
}  // namespace
