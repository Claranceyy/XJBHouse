#include <gtest/gtest.h>
#include <nlohmann/json.hpp>
#include "common/driver_settings.hpp"
#include "platform/platform.hpp"

#include <atomic>
#include <filesystem>
#include <fstream>
#include <thread>

TEST(DriverSettings, ConcurrentUpdatesPreserveBothSectionsAndCorruptionStopsWrites) {
  namespace fs = std::filesystem;
  using nlohmann::json;
  const auto dir = fs::temp_directory_path() / ("lh-settings-" + std::to_string(lh::platform::ProcessId()) +
      "-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
  ASSERT_TRUE(fs::create_directory(dir));
  struct Cleanup { fs::path dir; ~Cleanup() { std::error_code ec; fs::remove_all(dir, ec); } } cleanup{dir};
  const auto path = dir / "settings.json";
  std::atomic<int> errors{0};
  const auto write = [&](const char* field) {
    try {
      for (int n = 0; n < 12; ++n) {
        lh::settings::Update(path, [&](json& root) {
          root[field] = root.value(field, 0) + 1;
          return true;
        });
      }
    } catch (const std::exception&) { ++errors; }
  };
  std::thread first(write, "a"), second(write, "b");
  first.join();
  second.join();
  EXPECT_EQ(errors, 0);
  EXPECT_EQ(lh::settings::Read(path), (json{{"a", 12}, {"b", 12}}));
  std::ofstream(path) << "{broken";
  EXPECT_THROW(lh::settings::Update(path, [](json&) { return true; }), std::runtime_error);
  std::string text;
  std::getline(std::ifstream(path), text);
  EXPECT_EQ(text, "{broken");
}
