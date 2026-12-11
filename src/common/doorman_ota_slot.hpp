#pragma once

#include <cstdint>

namespace lh::radio {
enum class SlotPresence { Online, Offline, Unknown, Changed };

// A Doorman slots page contains six 10-byte entries followed by the pairing-window flags.
template<class Matches>
SlotPresence OtaSlotPresence(const uint8_t* page, int slot, Matches matches) {
  const uint8_t* entry = page + (slot % 6) * 10;
  if ((page[60] & 1) || !entry[0] || !matches(entry + 2)) return SlotPresence::Changed;
  return entry[1] ? SlotPresence::Online : SlotPresence::Offline;
}

// The original caller retains its firmware reservation until the same paired radio goes offline
// or the result is declared unconfirmed. A lost USB reply is never evidence of power-off.
template<class Read, class Off, class Pause, class Now>
bool ConfirmStagedPowerOff(Read read, Off off, Pause pause, Now now) {
  const double deadline = now() + 5.0;
  double nextOff = now();
  while (now() < deadline) {
    const auto presence = read();
    if (presence == SlotPresence::Offline) return true;
    if (presence == SlotPresence::Changed) return false;
    const double t = now();
    if (presence == SlotPresence::Online && t >= nextOff && t < deadline) {
      off();
      nextOff = t + 1.5;
    }
    pause();
  }
  return false;
}
} // namespace lh::radio
