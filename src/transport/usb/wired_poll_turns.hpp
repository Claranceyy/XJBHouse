#pragma once

#include <array>
#include <cstdint>
#include "../../../doorman/common/doorman_versions.h"

namespace lh::usb {
// Called by the USB reader. A grant is valid only after both radios have stopped at a cycle boundary.
class WiredPollTurns {
 public:
  void Reset() { state_ = State::Start; }

  template<class Send>
  void Pump(double now, const std::array<uint32_t, 2>& receipts, Send send) {
    if (state_ == State::Cooldown && now < deadline_) return;
    if (state_ == State::Barrier && now >= deadline_) {
      // A peer that lost its command channel must not keep the healthy dongle silent.
      send(0, XJB_WIRED_OFF, 0);
      send(1, XJB_WIRED_OFF, 0);
      state_ = State::Cooldown;
      deadline_ = now + 1.0;
      return;
    }
    if (state_ == State::Start || state_ == State::Cooldown || now >= deadline_) {
      NextTicket();
      state_ = State::Barrier;
      deadline_ = now + kReplyTimeout;
      send(0, XJB_WIRED_ARM, ticket_);
      send(1, XJB_WIRED_ARM, ticket_);
      return;
    }
    if (state_ == State::Barrier) {
      if (receipts[0] != ticket_ || receipts[1] != ticket_) return;
      receiver_ = 0;
      state_ = State::Polling;
    } else {
      if (receipts[receiver_] != ticket_) return;
      receiver_ = 1 - receiver_;
    }
    NextTicket();
    deadline_ = now + kReplyTimeout;
    send(receiver_, XJB_WIRED_POLL, ticket_);
  }

 private:
  // Zero identifies an empty receipt. Keep the counter across reconnections.
  void NextTicket() { if (++ticket_ == 0) ++ticket_; }
  enum class State { Start, Barrier, Polling, Cooldown };
  static constexpr double kReplyTimeout = 0.15;
  State state_ = State::Start;
  int receiver_ = 0;
  uint32_t ticket_ = 0;
  double deadline_ = 0;
};
} // namespace lh::usb
