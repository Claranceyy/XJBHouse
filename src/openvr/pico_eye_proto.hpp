#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace lh::face {

// Minimal protobuf wire decoder for PICO Connect 20.x / PicoStreamingXRRuntime
// `ps_rpc/streaming/eye_tracking.proto` (`EyeTrackingDataEvent`).
struct PicoEyeVector {
  bool has = false;
  float x = 0.0f;
  float y = 0.0f;
  float z = 0.0f;
};

struct PicoEyeSample {
  bool decoded = false;
  int64_t timestampNs = 0;
  bool etPicoAvailable = false;
  int32_t statusLeft = 0;
  int32_t statusRight = 0;
  int32_t statusCombined = 0;
  PicoEyeVector leftPosition{};
  PicoEyeVector rightPosition{};
  PicoEyeVector combinedPosition{};
  PicoEyeVector leftVector{};
  PicoEyeVector rightVector{};
  PicoEyeVector combinedVector{};
  PicoEyeVector foveatedVector{};
  float leftOpenness = 0.0f;
  float rightOpenness = 0.0f;
  float leftPupil = 0.0f;
  float rightPupil = 0.0f;
  int32_t foveatedState = 0;
  bool hasGaze2D = false;
  float leftGazeX = 0.0f;
  float leftGazeY = 0.0f;
  float rightGazeX = 0.0f;
  float rightGazeY = 0.0f;
};

// Pure native passthrough gaze payload for SteamVR OpenVR `/eyetracking` (`VREyeTrackingData_t`).
// Zero smoothing, zero bias offset, zero expression gain — 1:1 with PICO native 3D ray.
struct PicoOpenVrGazeSample {
  bool active = false;
  bool valid = false;
  bool tracked = false;
  float origin[3]{0.0f, 0.0f, 0.0f};
  float target[3]{0.0f, 0.0f, -1.0f};
};

class PicoProtoReader {
 public:
  PicoProtoReader(const uint8_t* data, size_t size) : data_(data), size_(size) {}

  bool ReadVarint(uint64_t& value) {
    value = 0;
    int shift = 0;
    while (pos_ < size_) {
      const uint8_t byte = data_[pos_++];
      value |= static_cast<uint64_t>(byte & 0x7Fu) << shift;
      if ((byte & 0x80u) == 0) {
        return true;
      }
      shift += 7;
      if (shift > 63) {
        return false;
      }
    }
    return false;
  }

  bool ReadTag(uint32_t& field, uint32_t& wire) {
    uint64_t tag = 0;
    if (!ReadVarint(tag)) {
      return false;
    }
    const uint64_t fieldNumber = tag >> 3;
    if (fieldNumber == 0 || fieldNumber > 0x1FFFFFFFu) {
      return false;
    }
    field = static_cast<uint32_t>(fieldNumber);
    wire = static_cast<uint32_t>(tag & 0x7u);
    return true;
  }

  bool ReadFixed32(float& value) {
    if (pos_ + 4 > size_) {
      return false;
    }
    const uint32_t raw =
        static_cast<uint32_t>(data_[pos_]) |
        (static_cast<uint32_t>(data_[pos_ + 1]) << 8) |
        (static_cast<uint32_t>(data_[pos_ + 2]) << 16) |
        (static_cast<uint32_t>(data_[pos_ + 3]) << 24);
    pos_ += 4;
    std::memcpy(&value, &raw, sizeof(value));
    return true;
  }

  bool ReadLengthDelimited(PicoProtoReader& sub) {
    uint64_t length = 0;
    if (!ReadVarint(length) || length > size_ - pos_) {
      return false;
    }
    sub = PicoProtoReader(data_ + pos_, static_cast<size_t>(length));
    pos_ += static_cast<size_t>(length);
    return true;
  }

  bool Skip(uint32_t wire) {
    switch (wire) {
      case 0: {
        uint64_t ignored = 0;
        return ReadVarint(ignored);
      }
      case 1:
        if (pos_ + 8 > size_) return false;
        pos_ += 8;
        return true;
      case 2: {
        PicoProtoReader ignored(nullptr, 0);
        return ReadLengthDelimited(ignored);
      }
      case 5:
        if (pos_ + 4 > size_) return false;
        pos_ += 4;
        return true;
      default:
        return false;
    }
  }

  bool AtEnd() const { return pos_ >= size_; }

 private:
  const uint8_t* data_ = nullptr;
  size_t size_ = 0;
  size_t pos_ = 0;
};

inline bool ParsePicoEyeVectorFields(PicoProtoReader reader, PicoEyeVector& vec) {
  uint32_t field = 0;
  uint32_t wire = 0;
  while (!reader.AtEnd()) {
    if (!reader.ReadTag(field, wire)) return false;
    if (wire == 5) {
      float value = 0.0f;
      if (!reader.ReadFixed32(value)) return false;
      switch (field) {
        case 1:
          vec.x = value;
          vec.has = true;
          break;
        case 2:
          vec.y = value;
          vec.has = true;
          break;
        case 3:
          vec.z = value;
          vec.has = true;
          break;
        default:
          break;
      }
    } else if (!reader.Skip(wire)) {
      return false;
    }
  }
  return true;
}

inline bool ParsePicoEyeGazeData2D(PicoProtoReader reader, PicoEyeSample& sample) {
  uint32_t field = 0;
  uint32_t wire = 0;
  while (!reader.AtEnd()) {
    if (!reader.ReadTag(field, wire)) return false;
    if (wire == 5) {
      float value = 0.0f;
      if (!reader.ReadFixed32(value)) return false;
      sample.hasGaze2D = true;
      switch (field) {
        case 1: sample.leftGazeX = value; break;
        case 2: sample.leftGazeY = value; break;
        case 3: sample.rightGazeX = value; break;
        case 4: sample.rightGazeY = value; break;
        default: break;
      }
    } else if (!reader.Skip(wire)) {
      return false;
    }
  }
  return true;
}

inline bool ParsePicoEyeTrackingData(PicoProtoReader reader, PicoEyeSample& sample) {
  uint32_t field = 0;
  uint32_t wire = 0;
  while (!reader.AtEnd()) {
    if (!reader.ReadTag(field, wire)) return false;
    if (wire == 2) {
      PicoProtoReader sub(nullptr, 0);
      if (!reader.ReadLengthDelimited(sub)) return false;
      bool ok = true;
      switch (field) {
        case 4: ok = ParsePicoEyeVectorFields(sub, sample.leftPosition); break;
        case 5: ok = ParsePicoEyeVectorFields(sub, sample.rightPosition); break;
        case 6: ok = ParsePicoEyeVectorFields(sub, sample.combinedPosition); break;
        case 7: ok = ParsePicoEyeVectorFields(sub, sample.leftVector); break;
        case 8: ok = ParsePicoEyeVectorFields(sub, sample.rightVector); break;
        case 9: ok = ParsePicoEyeVectorFields(sub, sample.combinedVector); break;
        case 16: ok = ParsePicoEyeVectorFields(sub, sample.foveatedVector); break;
        default: break;
      }
      if (!ok) return false;
      continue;
    }
    if (wire == 5) {
      float value = 0.0f;
      if (!reader.ReadFixed32(value)) return false;
      switch (field) {
        case 10: sample.leftOpenness = value; break;
        case 11: sample.rightOpenness = value; break;
        case 12: sample.leftPupil = value; break;
        case 13: sample.rightPupil = value; break;
        default: break;
      }
      continue;
    }
    if (wire == 0) {
      uint64_t value = 0;
      if (!reader.ReadVarint(value)) return false;
      switch (field) {
        case 1: sample.statusLeft = static_cast<int32_t>(value); break;
        case 2: sample.statusRight = static_cast<int32_t>(value); break;
        case 3: sample.statusCombined = static_cast<int32_t>(value); break;
        case 17: sample.foveatedState = static_cast<int32_t>(value); break;
        default: break;
      }
      continue;
    }
    if (!reader.Skip(wire)) return false;
  }
  return true;
}

inline bool ParsePicoEyeTrackingEvent(const uint8_t* data, size_t size, PicoEyeSample& sample) {
  sample = PicoEyeSample{};
  if (!data || size == 0) return false;
  PicoProtoReader reader(data, size);
  uint32_t field = 0;
  uint32_t wire = 0;
  while (!reader.AtEnd()) {
    if (!reader.ReadTag(field, wire)) {
      sample = PicoEyeSample{};
      return false;
    }
    if (wire == 2) {
      PicoProtoReader sub(nullptr, 0);
      if (!reader.ReadLengthDelimited(sub)) {
        sample = PicoEyeSample{};
        return false;
      }
      if (field == 2003) {  // EyeTrackingDataEvent.et_pico
        if (!ParsePicoEyeTrackingData(sub, sample)) {
          sample = PicoEyeSample{};
          return false;
        }
        sample.decoded = true;
      } else if (field == 2004) {  // EyeTrackingDataEvent.gaze_data
        if (!ParsePicoEyeGazeData2D(sub, sample)) {
          sample = PicoEyeSample{};
          return false;
        }
        sample.decoded = true;
      }
      continue;
    }
    if (wire == 0) {
      uint64_t value = 0;
      if (!reader.ReadVarint(value)) {
        sample = PicoEyeSample{};
        return false;
      }
      if (field == 1) {
        sample.timestampNs = static_cast<int64_t>(value);
      } else if (field == 2001) {
        sample.etPicoAvailable = (value != 0);
      }
      continue;
    }
    if (!reader.Skip(wire)) {
      sample = PicoEyeSample{};
      return false;
    }
  }
  return sample.decoded;
}

// Normalizes a PICO right-handed 3D gaze vector (-Z forward, +X right, +Y up).
inline bool TryNormalizePicoForwardDir(const PicoEyeVector& v, float outDir[3]) {
  if (!v.has || !std::isfinite(v.x) || !std::isfinite(v.y) || !std::isfinite(v.z)) {
    return false;
  }
  const float lenSq = v.x * v.x + v.y * v.y + v.z * v.z;
  if (!std::isfinite(lenSq) || lenSq < 1e-6f) {
    return false;
  }
  const float invLen = 1.0f / std::sqrt(lenSq);
  const float dx = v.x * invLen;
  const float dy = v.y * invLen;
  const float dz = v.z * invLen;
  // OpenVR / OpenXR HMD local space is right-handed with -Z forward.
  if (dz >= -0.01f) {
    return false;
  }
  outDir[0] = dx;
  outDir[1] = dy;
  outDir[2] = dz;
  return true;
}

// Pure native passthrough for OpenVR `/eyetracking`: zero offset, zero filtering, zero blink-hold.
inline bool BuildPurePicoOpenVrGazeSample(const PicoEyeSample& sample, PicoOpenVrGazeSample& out) {
  out = PicoOpenVrGazeSample{};
  if (!sample.decoded || !sample.etPicoAvailable) {
    return false;
  }

  float dir[3]{};
  bool hasDir = TryNormalizePicoForwardDir(sample.combinedVector, dir);
  if (!hasDir) {
    float leftDir[3]{};
    float rightDir[3]{};
    const bool hasL = TryNormalizePicoForwardDir(sample.leftVector, leftDir);
    const bool hasR = TryNormalizePicoForwardDir(sample.rightVector, rightDir);
    if (hasL && hasR) {
      const PicoEyeVector avg{
          true,
          0.5f * (leftDir[0] + rightDir[0]),
          0.5f * (leftDir[1] + rightDir[1]),
          0.5f * (leftDir[2] + rightDir[2]),
      };
      hasDir = TryNormalizePicoForwardDir(avg, dir);
    } else if (hasL) {
      dir[0] = leftDir[0];
      dir[1] = leftDir[1];
      dir[2] = leftDir[2];
      hasDir = true;
    } else if (hasR) {
      dir[0] = rightDir[0];
      dir[1] = rightDir[1];
      dir[2] = rightDir[2];
      hasDir = true;
    }
  }
  if (!hasDir) {
    return false;
  }

  float origin[3]{0.0f, 0.0f, 0.0f};
  if (sample.combinedPosition.has &&
      std::isfinite(sample.combinedPosition.x) &&
      std::isfinite(sample.combinedPosition.y) &&
      std::isfinite(sample.combinedPosition.z)) {
    const float px = sample.combinedPosition.x;
    const float py = sample.combinedPosition.y;
    const float pz = sample.combinedPosition.z;
    if (px * px + py * py + pz * pz < 1.0f) {
      origin[0] = px;
      origin[1] = py;
      origin[2] = pz;
    }
  }

  out.active = true;
  out.valid = true;
  out.tracked = true;
  out.origin[0] = origin[0];
  out.origin[1] = origin[1];
  out.origin[2] = origin[2];
  // VREyeTrackingData_t::vGazeTarget is a 3D fixation point in HMD local space,
  // so ray direction is normalize(vGazeTarget - vGazeOrigin).
  out.target[0] = origin[0] + dir[0];
  out.target[1] = origin[1] + dir[1];
  out.target[2] = origin[2] + dir[2];
  return true;
}

}  // namespace lh::face
