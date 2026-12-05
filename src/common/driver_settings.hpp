// Read-modify-replace transactions shared by the driver, session and management applications.
#pragma once
#include <filesystem>
#include <functional>
#include <nlohmann/json_fwd.hpp>

namespace lh::settings {
nlohmann::json Read(const std::filesystem::path& path);
// Calls change with the latest object under a cross-process lock. A false return skips
// replacement. Read, lock or write errors throw and leave the previous target in place.
void Update(const std::filesystem::path& path, const std::function<bool(nlohmann::json&)>& change);
}
