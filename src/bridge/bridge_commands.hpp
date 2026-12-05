#pragma once
#include <string>
#include <nlohmann/json_fwd.hpp>

namespace xjb::bridge {
char* InstallerCommand(const std::string& method, const nlohmann::json& params);
char* SettingsCommand(const std::string& method, const nlohmann::json& params);
char* DongleCommand(const std::string& method, const nlohmann::json& params);
char* DeviceTypeCommand(const std::string& method, const nlohmann::json& params);
char* BaseChannelCommand(const std::string& method, const nlohmann::json& params);
char* ExternalCalibCommand(const std::string& method, const nlohmann::json& params);
void ShutdownDongles();
}
