#include "openvr/pico_sdk_hook.hpp"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#if defined(_WIN32) && (defined(_M_X64) || defined(__x86_64__))
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#define XJB_PICO_SDK_HOOK_SUPPORTED 1
#else
#define XJB_PICO_SDK_HOOK_SUPPORTED 0
#endif

namespace lh::face {

#if XJB_PICO_SDK_HOOK_SUPPORTED

namespace {

static_assert(sizeof(void*) == 8, "PicoSdkHook requires Windows x64 ABI");

constexpr const char* kStreamingCallbackTypeName = ".?AVStreamingClientCallback@ps_client@@";
constexpr const char* kSteamVrDriverImplTypeName = ".?AVSteamVRDriverImpl@ps_pico_connect@@";
constexpr const char* kCandidateModules[] = {
    "ps_steamvr_driver_sdk.dll",
    "ps_openxr_sdk.dll",
};

constexpr uint32_t kMaxVtableSlots = 16u;
constexpr uint32_t kMaxFunctionSize = 128u * 1024u;
constexpr uint32_t kPrologueScanWindow = 224u;
constexpr uint32_t kMaxCalleeScanBytes = 4096u;
constexpr uint32_t kMaxUniqueCallees = 128u;
constexpr uint32_t kMaxImportDescriptors = 512u;
constexpr size_t kMaxHookedSlots = 4u;

// Binary-exact layout of MSVC x64 Release (_ITERATOR_DEBUG_LEVEL == 0) std::string.
// Calling PICO SDK's IPicoEventMessage::GetTypeName / GetContents through this POD layout
// avoids any cross-CRT (/MT vs /MD) or cross-compiler (MinGW libstdc++ vs MSVC STL) crash.
struct MsvcReleaseStdStringRaw {
  union {
    char buf[16];
    char* ptr;
  } bx;
  size_t size;
  size_t res;
};
static_assert(sizeof(MsvcReleaseStdStringRaw) == 32, "MSVC Release x64 std::string must be 32 bytes");
static_assert(offsetof(MsvcReleaseStdStringRaw, size) == 16);
static_assert(offsetof(MsvcReleaseStdStringRaw, res) == 24);

using MsvcStringSretFn = MsvcReleaseStdStringRaw* (*)(void* self, MsvcReleaseStdStringRaw* sret);
using NotifyReceiveEventFn = void (*)(void* self, void* eventMessage);
using CrtFreeFn = void (*)(void*);

// MSVC x64 Release <xmemory> big-allocation header constants (verified against VC++ 14.x STL).
constexpr size_t kMsvcBigAllocThreshold = 4096u;
constexpr size_t kMaxInlineEyePayload = 2048u;

bool IsHardwareExceptionCode(DWORD code) noexcept {
  switch (code) {
    case EXCEPTION_ACCESS_VIOLATION:
    case EXCEPTION_IN_PAGE_ERROR:
    case EXCEPTION_DATATYPE_MISALIGNMENT:
    case EXCEPTION_ARRAY_BOUNDS_EXCEEDED:
    case EXCEPTION_ILLEGAL_INSTRUCTION:
    case EXCEPTION_PRIV_INSTRUCTION:
    case EXCEPTION_INT_DIVIDE_BY_ZERO:
    case EXCEPTION_INT_OVERFLOW:
      return true;
    default:
      return false;
  }
}

#if defined(_MSC_VER)
int PicoSehCallProtected(int (*fn)(void*), void* ctx) noexcept {
  __try {
    return fn(ctx);
  } __except (IsHardwareExceptionCode(GetExceptionCode())
                  ? EXCEPTION_EXECUTE_HANDLER
                  : EXCEPTION_CONTINUE_SEARCH) {
    return 0;
  }
}
#elif defined(__GNUC__) && defined(__x86_64__)
extern "C" int __attribute__((used)) PicoSehExceptionFilter(
    EXCEPTION_POINTERS* ep,
    void* /*establisherFrame*/) noexcept {
  if (ep == nullptr || ep->ExceptionRecord == nullptr) {
    return EXCEPTION_CONTINUE_SEARCH;
  }
  return IsHardwareExceptionCode(ep->ExceptionRecord->ExceptionCode)
             ? EXCEPTION_EXECUTE_HANDLER
             : EXCEPTION_CONTINUE_SEARCH;
}

extern "C" int PicoSehCallProtected(int (*fn)(void*), void* ctx) noexcept;

// Zero-overhead Windows x64 table-driven SEH trampoline (.pdata/.xdata __C_specific_handler).
// Catches hardware access/instruction faults across foreign DLL calls without installing a
// process-wide VEH hook in vrserver.exe, while letting C++ exceptions (0xE06D7363) unwind normally.
__asm__(
    ".text\n"
    ".p2align 4\n"
    ".globl PicoSehCallProtected\n"
    ".def PicoSehCallProtected; .scl 2; .type 32; .endef\n"
    ".seh_proc PicoSehCallProtected\n"
    "PicoSehCallProtected:\n"
    "  subq $40, %rsp\n"
    "  .seh_stackalloc 40\n"
    "  .seh_endprologue\n"
    ".Lpico_seh_begin:\n"
    "  movq %rcx, %rax\n"
    "  movq %rdx, %rcx\n"
    "  call *%rax\n"
    "  nop\n"
    ".Lpico_seh_end:\n"
    "  addq $40, %rsp\n"
    "  ret\n"
    ".Lpico_seh_except:\n"
    "  xorl %eax, %eax\n"
    "  addq $40, %rsp\n"
    "  ret\n"
    "  .seh_handler __C_specific_handler, @except\n"
    "  .seh_handlerdata\n"
    "  .long 1\n"
    "  .rva .Lpico_seh_begin\n"
    "  .rva .Lpico_seh_end\n"
    "  .rva PicoSehExceptionFilter\n"
    "  .rva .Lpico_seh_except\n"
    "  .text\n"
    "  .seh_endproc\n");
#else
int PicoSehCallProtected(int (*fn)(void*), void* ctx) noexcept {
  return fn(ctx);
}
#endif

// Frees an MSVC Release std::string returned via sret without speculative out-of-bounds
// pointer arithmetic: refuses to dereference `ptr[-1]` for >= 4 KiB vector-aligned blocks
// unless the header word is verified readable, and runs inside PicoSehCallProtected.
bool IsCommittedReadableRange(const void* address, size_t size);

void DestroyMsvcReleaseStdStringPod(MsvcReleaseStdStringRaw& raw, CrtFreeFn freeFn) noexcept {
  if (raw.res >= 16u && raw.bx.ptr != nullptr && freeFn != nullptr) {
    void* toFree = raw.bx.ptr;
    const size_t allocBytes = raw.res + 1u;
    if (allocBytes < kMsvcBigAllocThreshold) {
      freeFn(toFree);
    } else {
      constexpr uintptr_t kMinBackShift = sizeof(void*);
      constexpr uintptr_t kNonUserSize = sizeof(void*) + 31u;
      const auto* hdrPtr = reinterpret_cast<const uintptr_t*>(toFree) - 1;
      if (IsCommittedReadableRange(hdrPtr, sizeof(uintptr_t))) {
        const uintptr_t userAddr = reinterpret_cast<uintptr_t>(toFree);
        const uintptr_t container = *hdrPtr;
        if (userAddr > container) {
          const uintptr_t backShift = userAddr - container;
          if (backShift >= kMinBackShift && backShift <= kNonUserSize) {
            freeFn(reinterpret_cast<void*>(container));
          }
        }
      }
    }
  }
  raw.bx.ptr = nullptr;
  raw.size = 0;
  raw.res = 15u;
}

bool ReadMsvcEventBufferPod(
    void* eventMessage,
    void* vtblFn,
    CrtFreeFn freeFn,
    uint8_t* outBuf,
    size_t outCap,
    size_t& outLen) noexcept {
  outLen = 0;
  if (eventMessage == nullptr || vtblFn == nullptr || outBuf == nullptr || outCap == 0) {
    return false;
  }
  MsvcReleaseStdStringRaw raw{};
  raw.res = 15u;
  auto fn = reinterpret_cast<MsvcStringSretFn>(vtblFn);
  MsvcReleaseStdStringRaw* ret = fn(eventMessage, &raw);
  MsvcReleaseStdStringRaw& s = (ret != nullptr) ? *ret : raw;

  bool ok = false;
  if (s.size <= s.res && s.size <= outCap && (s.res + 1u) < kMsvcBigAllocThreshold) {
    const char* data = (s.res >= 16u) ? s.bx.ptr : s.bx.buf;
    if (data != nullptr || s.size == 0) {
      if (s.size > 0) {
        std::memcpy(outBuf, data, s.size);
      }
      outLen = s.size;
      ok = true;
    }
  }
  DestroyMsvcReleaseStdStringPod(s, freeFn);
  return ok;
}

struct RttiCompleteObjectLocator64 {
  uint32_t signature;
  uint32_t offset;
  uint32_t cdOffset;
  uint32_t pTypeDescriptor;
  uint32_t pClassDescriptor;
  uint32_t pSelf;
};

struct RttiClassHierarchyDescriptor64 {
  uint32_t signature;
  uint32_t attributes;
  uint32_t numBaseClasses;
  uint32_t pBaseClassArray;
};

struct RttiBaseClassDescriptor64 {
  uint32_t pTypeDescriptor;
  uint32_t numContainedBases;
  int32_t mdisp;
  int32_t pdisp;
  int32_t vdisp;
  uint32_t attributes;
};

struct PeSectionSpan {
  uint32_t rva = 0;
  uint32_t size = 0;
  bool readable = false;
  bool writable = false;
  bool executable = false;
};

struct MappedPeImage {
  const uint8_t* base = nullptr;
  uintptr_t baseAddr = 0;
  uint32_t sizeOfImage = 0;
  uint32_t importDirRva = 0;
  uint32_t importDirSize = 0;
  uint32_t exceptionDirRva = 0;
  uint32_t exceptionDirSize = 0;
  std::vector<PeSectionSpan> sections;

  bool ContainsRvaRange(uint32_t rva, size_t len) const {
    if (len == 0 || rva >= sizeOfImage) return false;
    return len <= static_cast<size_t>(sizeOfImage - rva);
  }

  bool IsReadableRvaRange(uint32_t rva, size_t len) const {
    if (!ContainsRvaRange(rva, len)) return false;
    for (const auto& s : sections) {
      if (!s.readable) continue;
      if (rva >= s.rva && len <= static_cast<size_t>(s.size) && (rva - s.rva) <= (s.size - len)) {
        return true;
      }
    }
    return false;
  }

  bool IsReadOnlyDataRvaRange(uint32_t rva, size_t len) const {
    if (!ContainsRvaRange(rva, len)) return false;
    for (const auto& s : sections) {
      if (!s.readable || s.writable || s.executable) continue;
      if (rva >= s.rva && len <= static_cast<size_t>(s.size) && (rva - s.rva) <= (s.size - len)) {
        return true;
      }
    }
    return false;
  }

  bool IsExecutableRvaRange(uint32_t rva, size_t len) const {
    if (!ContainsRvaRange(rva, len)) return false;
    for (const auto& s : sections) {
      if (!s.executable) continue;
      if (rva >= s.rva && len <= static_cast<size_t>(s.size) && (rva - s.rva) <= (s.size - len)) {
        return true;
      }
    }
    return false;
  }

  template <typename T>
  bool ReadAtRva(uint32_t rva, T& out) const {
    if (!IsReadableRvaRange(rva, sizeof(T))) return false;
    std::memcpy(&out, base + rva, sizeof(T));
    return true;
  }

  bool ReadAsciiZ(uint32_t rva, size_t maxLen, std::string& out) const {
    out.clear();
    if (rva >= sizeOfImage) return false;
    for (const auto& s : sections) {
      if (!s.readable || rva < s.rva || rva >= s.rva + s.size) continue;
      const size_t avail = static_cast<size_t>((s.rva + s.size) - rva);
      const size_t limit = std::min(maxLen, avail);
      const char* p = reinterpret_cast<const char*>(base + rva);
      for (size_t i = 0; i < limit; ++i) {
        const unsigned char ch = static_cast<unsigned char>(p[i]);
        if (ch == 0) {
          out.assign(p, i);
          return true;
        }
        if (ch < 0x20 || ch >= 0x7F) return false;
      }
      return false;
    }
    return false;
  }

  bool PtrToRva(uintptr_t va, uint32_t& outRva) const {
    if (va < baseAddr) return false;
    const uintptr_t delta = va - baseAddr;
    if (delta >= sizeOfImage) return false;
    outRva = static_cast<uint32_t>(delta);
    return true;
  }
};

bool IsCommittedReadableRange(const void* address, size_t size) {
  if (address == nullptr || size == 0) return false;
  const auto start = reinterpret_cast<uintptr_t>(address);
  if (start > UINTPTR_MAX - size) return false;
  const uintptr_t end = start + size;
  uintptr_t cursor = start;
  while (cursor < end) {
    MEMORY_BASIC_INFORMATION mbi{};
    if (::VirtualQuery(reinterpret_cast<const void*>(cursor), &mbi, sizeof(mbi)) == 0) {
      return false;
    }
    if (mbi.State != MEM_COMMIT ||
        (mbi.Protect & (PAGE_NOACCESS | PAGE_GUARD)) != 0 ||
        mbi.RegionSize == 0) {
      return false;
    }
    const uintptr_t regionEnd = reinterpret_cast<uintptr_t>(mbi.BaseAddress) + mbi.RegionSize;
    if (regionEnd <= cursor) return false;
    cursor = regionEnd;
  }
  return true;
}

bool ParseMappedPeImage(const void* moduleBase, MappedPeImage& out, std::string& outReason) {
  out = MappedPeImage{};
  if (moduleBase == nullptr) {
    outReason = "Null module base";
    return false;
  }
  if (!IsCommittedReadableRange(moduleBase, sizeof(IMAGE_DOS_HEADER))) {
    outReason = "PE DOS header is not readable";
    return false;
  }

  const auto* base = static_cast<const uint8_t*>(moduleBase);
  IMAGE_DOS_HEADER dos{};
  std::memcpy(&dos, base, sizeof(dos));
  if (dos.e_magic != IMAGE_DOS_SIGNATURE ||
      dos.e_lfanew < static_cast<LONG>(sizeof(IMAGE_DOS_HEADER)) ||
      dos.e_lfanew > 0x100000) {
    outReason = "Invalid PE DOS header";
    return false;
  }

  const size_t ntOff = static_cast<size_t>(dos.e_lfanew);
  if (!IsCommittedReadableRange(base + ntOff, sizeof(IMAGE_NT_HEADERS64))) {
    outReason = "PE NT headers are not readable";
    return false;
  }

  IMAGE_NT_HEADERS64 nt{};
  std::memcpy(&nt, base + ntOff, sizeof(nt));
  if (nt.Signature != IMAGE_NT_SIGNATURE ||
      nt.FileHeader.Machine != IMAGE_FILE_MACHINE_AMD64 ||
      nt.OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC) {
    outReason = "Module is not a valid PE32+ (x64) image";
    return false;
  }

  const uint32_t sizeOfImage = nt.OptionalHeader.SizeOfImage;
  if (sizeOfImage < nt.OptionalHeader.SizeOfHeaders || sizeOfImage < sizeof(IMAGE_NT_HEADERS64)) {
    outReason = "Invalid PE SizeOfImage";
    return false;
  }

  const size_t secTableOff = ntOff + offsetof(IMAGE_NT_HEADERS64, OptionalHeader) +
      static_cast<size_t>(nt.FileHeader.SizeOfOptionalHeader);
  const uint16_t numSections = nt.FileHeader.NumberOfSections;
  const size_t secTableBytes = static_cast<size_t>(numSections) * sizeof(IMAGE_SECTION_HEADER);
  if (numSections == 0 || numSections > 96 ||
      secTableOff + secTableBytes > sizeOfImage ||
      !IsCommittedReadableRange(base + secTableOff, secTableBytes)) {
    outReason = "PE section table is invalid or unreadable";
    return false;
  }

  out.base = base;
  out.baseAddr = reinterpret_cast<uintptr_t>(base);
  out.sizeOfImage = sizeOfImage;
  if (nt.OptionalHeader.NumberOfRvaAndSizes > IMAGE_DIRECTORY_ENTRY_IMPORT) {
    out.importDirRva = nt.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT].VirtualAddress;
    out.importDirSize = nt.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT].Size;
  }
  if (nt.OptionalHeader.NumberOfRvaAndSizes > IMAGE_DIRECTORY_ENTRY_EXCEPTION) {
    out.exceptionDirRva = nt.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXCEPTION].VirtualAddress;
    out.exceptionDirSize = nt.OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXCEPTION].Size;
  }

  out.sections.reserve(numSections);
  for (uint16_t i = 0; i < numSections; ++i) {
    IMAGE_SECTION_HEADER hdr{};
    std::memcpy(&hdr, base + secTableOff + static_cast<size_t>(i) * sizeof(IMAGE_SECTION_HEADER), sizeof(hdr));
    if (hdr.VirtualAddress >= sizeOfImage) continue;
    uint32_t span = hdr.Misc.VirtualSize != 0 ? hdr.Misc.VirtualSize : hdr.SizeOfRawData;
    const uint32_t maxSpan = sizeOfImage - hdr.VirtualAddress;
    if (span > maxSpan) span = maxSpan;
    if (span == 0) continue;
    if (!IsCommittedReadableRange(base + hdr.VirtualAddress, span)) continue;
    PeSectionSpan s{};
    s.rva = hdr.VirtualAddress;
    s.size = span;
    s.readable = (hdr.Characteristics & IMAGE_SCN_MEM_READ) != 0;
    s.writable = (hdr.Characteristics & IMAGE_SCN_MEM_WRITE) != 0;
    s.executable = (hdr.Characteristics & IMAGE_SCN_MEM_EXECUTE) != 0;
    out.sections.push_back(s);
  }

  if (out.sections.empty()) {
    outReason = "No readable PE sections mapped";
    return false;
  }
  return true;
}

std::string ToLowerAscii(std::string s) {
  for (char& ch : s) {
    ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
  }
  return s;
}

bool IsDebugCrtDllName(const std::string& lowerName) {
  return lowerName == "msvcp140d.dll" ||
      lowerName == "msvcp140_1d.dll" ||
      lowerName == "msvcp140_2d.dll" ||
      lowerName == "vcruntime140d.dll" ||
      lowerName == "vcruntime140_1d.dll" ||
      lowerName == "ucrtbased.dll";
}

bool IsReleaseSharedCrtDllName(const std::string& lowerName) {
  return lowerName == "msvcp140.dll" ||
      lowerName == "vcruntime140.dll" ||
      lowerName == "api-ms-win-crt-heap-l1-1-0.dll" ||
      lowerName == "ucrtbase.dll";
}

bool VerifyReleaseSharedCrtAndResolveFree(
    const MappedPeImage& pe,
    CrtFreeFn* outFreeFn,
    std::string& outReason) {
  if (outFreeFn) *outFreeFn = nullptr;
  if (pe.importDirRva == 0 || pe.importDirSize < sizeof(IMAGE_IMPORT_DESCRIPTOR)) {
    outReason = "Missing PE import table; cannot verify Release /MD CRT ABI";
    return false;
  }

  bool hasReleaseSharedCrt = false;
  CrtFreeFn resolvedFree = nullptr;

  for (uint32_t idx = 0; idx < kMaxImportDescriptors; ++idx) {
    const uint32_t descRva = pe.importDirRva + idx * static_cast<uint32_t>(sizeof(IMAGE_IMPORT_DESCRIPTOR));
    IMAGE_IMPORT_DESCRIPTOR desc{};
    if (!pe.ReadAtRva(descRva, desc)) break;
    if (desc.OriginalFirstThunk == 0 && desc.Name == 0 && desc.FirstThunk == 0) break;
    if (desc.Name == 0) continue;

    std::string dllName;
    if (!pe.ReadAsciiZ(desc.Name, 256, dllName)) continue;
    const std::string lower = ToLowerAscii(dllName);
    if (IsDebugCrtDllName(lower)) {
      outReason = "Incompatible Debug CRT import detected: " + dllName;
      return false;
    }
    if (IsReleaseSharedCrtDllName(lower)) {
      hasReleaseSharedCrt = true;
    }

    // Resolve `free` directly from the target DLL's IAT for heap-heap matching across /MT and MinGW.
    if (resolvedFree == nullptr &&
        (lower == "api-ms-win-crt-heap-l1-1-0.dll" || lower == "ucrtbase.dll") &&
        desc.FirstThunk != 0) {
      const uint32_t iltRva = desc.OriginalFirstThunk != 0 ? desc.OriginalFirstThunk : desc.FirstThunk;
      for (uint32_t fi = 0; fi < 512u; ++fi) {
        uint64_t iltEntry = 0;
        if (!pe.ReadAtRva(iltRva + fi * 8u, iltEntry) || iltEntry == 0) break;
        if ((iltEntry & (1ULL << 63)) != 0) continue;
        const uint32_t nameRva = static_cast<uint32_t>(iltEntry & 0x7FFFFFFFu) + 2u;
        std::string fnName;
        if (pe.ReadAsciiZ(nameRva, 64, fnName) && fnName == "free") {
          uint64_t iatEntry = 0;
          if (pe.ReadAtRva(desc.FirstThunk + fi * 8u, iatEntry) && iatEntry != 0) {
            // When loaded with DONT_RESOLVE_DLL_REFERENCES, IAT still equals ILT RVA (< sizeOfImage).
            if (iatEntry >= pe.sizeOfImage) {
              resolvedFree = reinterpret_cast<CrtFreeFn>(static_cast<uintptr_t>(iatEntry));
            }
          }
          break;
        }
      }
    }
  }

  if (!hasReleaseSharedCrt) {
    outReason = "Module does not import shared Release CRT (/MD)";
    return false;
  }

  if (resolvedFree == nullptr) {
    HMODULE ucrt = ::GetModuleHandleA("ucrtbase.dll");
    if (ucrt != nullptr) {
      resolvedFree = reinterpret_cast<CrtFreeFn>(reinterpret_cast<void*>(::GetProcAddress(ucrt, "free")));
    }
  }
  if (outFreeFn) *outFreeFn = resolvedFree;
  return true;
}

struct CandidateCol {
  uint32_t colRva = 0;
  uint32_t offset = 0;
  std::string ownerClassName;
  bool preferred = false;
};

struct CandidateVtable {
  uint32_t vtableRva = 0;
  std::string ownerClassName;
};

std::vector<uint32_t> FindTypeDescriptorRvas(const MappedPeImage& pe, const char* mangledName) {
  std::vector<uint32_t> result;
  const size_t needleLen = std::strlen(mangledName) + 1;
  for (const auto& s : pe.sections) {
    if (!s.readable || s.executable || s.size < needleLen + 0x10u) continue;
    const uint8_t* start = pe.base + s.rva;
    const size_t limit = static_cast<size_t>(s.size) - needleLen;
    for (size_t off = 0x10u; off <= limit; ++off) {
      if (start[off] == static_cast<uint8_t>(mangledName[0]) &&
          std::memcmp(start + off, mangledName, needleLen) == 0) {
        const uint32_t nameRva = s.rva + static_cast<uint32_t>(off);
        const uint32_t tdRva = nameRva - 0x10u;
        if ((tdRva & 7u) == 0) {
          result.push_back(tdRva);
        }
      }
    }
  }
  return result;
}

bool ValidateColRecord(const MappedPeImage& pe, uint32_t colRva, RttiCompleteObjectLocator64& outCol) {
  if ((colRva & 3u) != 0 || !pe.ReadAtRva(colRva, outCol)) return false;
  return outCol.signature == 1u &&
      outCol.cdOffset == 0u &&
      outCol.pSelf == colRva &&
      pe.IsReadableRvaRange(outCol.pTypeDescriptor, 0x14u) &&
      pe.IsReadableRvaRange(outCol.pClassDescriptor, sizeof(RttiClassHierarchyDescriptor64));
}

bool FindStreamingCallbackVtables(
    const MappedPeImage& pe,
    std::vector<CandidateVtable>& outVtables,
    std::string& outReason) {
  outVtables.clear();

  const std::vector<uint32_t> callbackTdRvas = FindTypeDescriptorRvas(pe, kStreamingCallbackTypeName);
  if (callbackTdRvas.empty()) {
    outReason = "RTTI TypeDescriptor for StreamingClientCallback@ps_client not found";
    return false;
  }

  auto isCallbackTd = [&](uint32_t tdRva) {
    return std::find(callbackTdRvas.begin(), callbackTdRvas.end(), tdRva) != callbackTdRvas.end();
  };

  std::vector<CandidateCol> cols;
  auto scanColsInSections = [&](bool readOnlyOnly) {
    for (const auto& s : pe.sections) {
      if (!s.readable || s.executable) continue;
      if (readOnlyOnly && s.writable) continue;
      if (!readOnlyOnly && !s.writable) continue;
      if (s.size < sizeof(RttiCompleteObjectLocator64)) continue;
      const uint32_t endRva = s.rva + s.size - static_cast<uint32_t>(sizeof(RttiCompleteObjectLocator64));
      for (uint32_t colRva = (s.rva + 3u) & ~3u; colRva <= endRva; colRva += 4u) {
        RttiCompleteObjectLocator64 col{};
        if (!ValidateColRecord(pe, colRva, col)) continue;
        if (isCallbackTd(col.pTypeDescriptor)) continue;  // Skip abstract base itself

        RttiClassHierarchyDescriptor64 chd{};
        if (!pe.ReadAtRva(col.pClassDescriptor, chd) ||
            chd.numBaseClasses < 2u || chd.numBaseClasses > 64u) {
          continue;
        }
        const size_t baseArrayBytes = static_cast<size_t>(chd.numBaseClasses) * sizeof(uint32_t);
        if (!pe.IsReadableRvaRange(chd.pBaseClassArray, baseArrayBytes)) continue;

        bool matchesBaseOffset = false;
        for (uint32_t bi = 0; bi < chd.numBaseClasses; ++bi) {
          uint32_t bcdRva = 0;
          if (!pe.ReadAtRva(chd.pBaseClassArray + bi * 4u, bcdRva)) break;
          RttiBaseClassDescriptor64 bcd{};
          if (!pe.ReadAtRva(bcdRva, bcd)) continue;
          if (isCallbackTd(bcd.pTypeDescriptor) &&
              bcd.pdisp == -1 &&
              bcd.mdisp >= 0 &&
              col.offset == static_cast<uint32_t>(bcd.mdisp)) {
            matchesBaseOffset = true;
            break;
          }
        }
        if (!matchesBaseOffset) continue;

        std::string ownerName;
        if (!pe.ReadAsciiZ(col.pTypeDescriptor + 0x10u, 160, ownerName) ||
            ownerName.size() < 4 || ownerName[0] != '.' || ownerName[1] != '?') {
          continue;
        }
        CandidateCol cand{};
        cand.colRva = colRva;
        cand.offset = col.offset;
        cand.preferred = (ownerName == kSteamVrDriverImplTypeName);
        cand.ownerClassName = std::move(ownerName);
        cols.push_back(std::move(cand));
      }
    }
  };

  scanColsInSections(true);
  if (cols.empty()) scanColsInSections(false);
  if (cols.empty()) {
    outReason = "No concrete StreamingClientCallback RTTI CompleteObjectLocator found";
    return false;
  }

  const bool anyPreferred = std::any_of(cols.begin(), cols.end(), [](const CandidateCol& c) {
    return c.preferred;
  });
  if (anyPreferred) {
    cols.erase(std::remove_if(cols.begin(), cols.end(), [](const CandidateCol& c) {
      return !c.preferred;
    }), cols.end());
  }

  // Locate vtables whose meta-pointer (vtable[-1]) equals (moduleBase + colRva).
  auto scanVtablesInSections = [&](bool readOnlyOnly) {
    for (const auto& s : pe.sections) {
      if (!s.readable || s.executable) continue;
      if (readOnlyOnly && s.writable) continue;
      if (!readOnlyOnly && !s.writable) continue;
      if (s.size < 16u) continue;
      const uint32_t startRva = (s.rva + 7u) & ~7u;
      const uint32_t endRva = s.rva + s.size - 16u;
      for (uint32_t metaRva = startRva; metaRva <= endRva; metaRva += 8u) {
        uintptr_t ptr = 0;
        std::memcpy(&ptr, pe.base + metaRva, sizeof(ptr));
        uint32_t targetColRva = 0;
        if (!pe.PtrToRva(ptr, targetColRva)) continue;
        for (const auto& c : cols) {
          if (c.colRva != targetColRva) continue;
          const uint32_t vtblRva = metaRva + 8u;
          uintptr_t firstSlotVa = 0;
          std::memcpy(&firstSlotVa, pe.base + vtblRva, sizeof(firstSlotVa));
          uint32_t firstSlotRva = 0;
          if (pe.PtrToRva(firstSlotVa, firstSlotRva) && pe.IsExecutableRvaRange(firstSlotRva, 1u)) {
            outVtables.push_back(CandidateVtable{vtblRva, c.ownerClassName});
          }
        }
      }
    }
  };

  scanVtablesInSections(true);
  if (outVtables.empty()) scanVtablesInSections(false);
  if (outVtables.empty()) {
    outReason = "No StreamingClientCallback vtable referencing RTTI COL found";
    return false;
  }
  return true;
}

uint32_t ResolveThunkRva(const MappedPeImage& pe, uint32_t entryRva) {
  uint32_t cur = entryRva;
  for (int hop = 0; hop < 4; ++hop) {
    if (!pe.IsExecutableRvaRange(cur, 2u)) break;
    const uint8_t* p = pe.base + cur;
    int64_t next = -1;

    if (p[0] == 0xE9u && pe.IsExecutableRvaRange(cur, 5u)) {
      int32_t rel = 0;
      std::memcpy(&rel, p + 1, sizeof(rel));
      next = static_cast<int64_t>(cur) + 5 + rel;
    } else if (p[0] == 0xEBu && pe.IsExecutableRvaRange(cur, 2u)) {
      const int8_t rel = static_cast<int8_t>(p[1]);
      next = static_cast<int64_t>(cur) + 2 + rel;
    } else if (p[0] == 0x48u && p[1] == 0x83u && (p[2] == 0xE9u || p[2] == 0xC1u)) {
      if (pe.IsExecutableRvaRange(cur, 9u) && p[4] == 0xE9u) {
        int32_t rel = 0;
        std::memcpy(&rel, p + 5, sizeof(rel));
        next = static_cast<int64_t>(cur) + 9 + rel;
      } else if (pe.IsExecutableRvaRange(cur, 6u) && p[4] == 0xEBu) {
        const int8_t rel = static_cast<int8_t>(p[5]);
        next = static_cast<int64_t>(cur) + 6 + rel;
      }
    } else if (p[0] == 0x48u && p[1] == 0x81u && (p[2] == 0xE9u || p[2] == 0xC1u)) {
      if (pe.IsExecutableRvaRange(cur, 12u) && p[7] == 0xE9u) {
        int32_t rel = 0;
        std::memcpy(&rel, p + 8, sizeof(rel));
        next = static_cast<int64_t>(cur) + 12 + rel;
      } else if (pe.IsExecutableRvaRange(cur, 9u) && p[7] == 0xEBu) {
        const int8_t rel = static_cast<int8_t>(p[8]);
        next = static_cast<int64_t>(cur) + 9 + rel;
      }
    }

    if (next <= 0 || next >= static_cast<int64_t>(pe.sizeOfImage)) break;
    const uint32_t nextRva = static_cast<uint32_t>(next);
    if (nextRva == cur || !pe.IsExecutableRvaRange(nextRva, 1u)) break;
    cur = nextRva;
  }
  return cur;
}

bool LookupPdataRange(const MappedPeImage& pe, uint32_t rva, uint32_t& outBegin, uint32_t& outEnd) {
  if (pe.exceptionDirRva == 0 || pe.exceptionDirSize < sizeof(IMAGE_RUNTIME_FUNCTION_ENTRY)) {
    return false;
  }
  uint32_t count = pe.exceptionDirSize / static_cast<uint32_t>(sizeof(IMAGE_RUNTIME_FUNCTION_ENTRY));
  if (count == 0 ||
      !pe.IsReadableRvaRange(pe.exceptionDirRva, static_cast<size_t>(count) * sizeof(IMAGE_RUNTIME_FUNCTION_ENTRY))) {
    return false;
  }

  const auto* table = reinterpret_cast<const IMAGE_RUNTIME_FUNCTION_ENTRY*>(pe.base + pe.exceptionDirRva);
  while (count > 0 && table[count - 1].BeginAddress == 0 && table[count - 1].EndAddress == 0) {
    --count;
  }
  if (count == 0) return false;

  uint32_t lo = 0;
  uint32_t hi = count;
  while (lo < hi) {
    const uint32_t mid = lo + (hi - lo) / 2u;
    if (table[mid].EndAddress <= rva) {
      lo = mid + 1u;
    } else {
      hi = mid;
    }
  }
  if (lo < count && table[lo].BeginAddress <= rva && rva < table[lo].EndAddress) {
    const uint32_t beg = table[lo].BeginAddress;
    const uint32_t end = table[lo].EndAddress;
    if (end > beg && (end - beg) <= kMaxFunctionSize && pe.IsExecutableRvaRange(beg, end - beg)) {
      outBegin = beg;
      outEnd = end;
      return true;
    }
  }
  return false;
}

bool GetFunctionScanRange(const MappedPeImage& pe, uint32_t targetRva, uint32_t& outBegin, uint32_t& outEnd) {
  if (LookupPdataRange(pe, targetRva, outBegin, outEnd)) return true;
  for (const auto& s : pe.sections) {
    if (!s.executable || targetRva < s.rva || targetRva >= s.rva + s.size) continue;
    const uint32_t rem = (s.rva + s.size) - targetRva;
    outBegin = targetRva;
    outEnd = targetRva + std::min(rem, 4096u);
    return outEnd > outBegin;
  }
  return false;
}

// Follows small tail-call forwarding stubs (e.g., ps_openxr_sdk.dll OpenXRRuntimeImpl / ClientCallback
// NotifyReceiveEvent stubs that load a client_id into edx, move rdx -> r8, and jmp HandleEvent).
uint32_t FollowForwardingTailJump(const MappedPeImage& pe, uint32_t targetRva) {
  uint32_t cur = targetRva;
  for (int hop = 0; hop < 2; ++hop) {
    uint32_t beg = 0;
    uint32_t end = 0;
    if (!GetFunctionScanRange(pe, cur, beg, end) || end <= cur) break;
    const uint32_t rem = end - cur;
    // Only follow short forwarding wrappers (<= 48 bytes; real handlers are much larger).
    const size_t scanLen = std::min<size_t>(rem, 48u);
    const uint8_t* p = pe.base + cur;
    size_t stopPos = scanLen;
    for (size_t i = 0; i + 2 <= scanLen; ++i) {
      if (p[i] == 0xCCu && p[i + 1] == 0xCCu) {
        stopPos = i;
        break;
      }
    }
    if (stopPos < 5u || stopPos > 48u) break;
    // Reject if the wrapper already contains a `call` instruction (not a pure forwarding stub).
    bool hasCall = false;
    for (size_t i = 0; i < stopPos; ++i) {
      if (p[i] == 0xE8u || (p[i] == 0xFFu && i + 1 < stopPos && (p[i + 1] & 0x38u) == 0x10u)) {
        hasCall = true;
        break;
      }
    }
    if (hasCall) break;

    // Look for the trailing `E9 rel32` (optionally followed by a 1-byte `C3` ret).
    size_t jmpOff = SIZE_MAX;
    if (stopPos >= 5u && p[stopPos - 5u] == 0xE9u) {
      jmpOff = stopPos - 5u;
    } else if (stopPos >= 6u && p[stopPos - 1u] == 0xC3u && p[stopPos - 6u] == 0xE9u) {
      jmpOff = stopPos - 6u;
    }
    if (jmpOff == SIZE_MAX) break;

    int32_t rel = 0;
    std::memcpy(&rel, p + jmpOff + 1u, sizeof(rel));
    const int64_t rawNext = static_cast<int64_t>(cur) + static_cast<int64_t>(jmpOff) + 5 + rel;
    if (rawNext <= 0 || rawNext >= static_cast<int64_t>(pe.sizeOfImage)) break;
    const uint32_t nextRva = ResolveThunkRva(pe, static_cast<uint32_t>(rawNext));
    if (nextRva == cur || !pe.IsExecutableRvaRange(nextRva, 16u)) break;
    cur = nextRva;
  }
  return cur;
}

struct StackLeaRdx {
  size_t offset = 0;
  size_t insnLen = 0;
  bool isRsp = false;
  int32_t disp = 0;
};

bool MatchStackLeaRdx(const uint8_t* code, size_t len, size_t i, StackLeaRdx& out) {
  if (i + 4 > len || code[i] != 0x48u || code[i + 1] != 0x8Du) return false;
  const uint8_t modrm = code[i + 2];
  if (modrm == 0x55u) {
    out = StackLeaRdx{i, 4, false, static_cast<int8_t>(code[i + 3])};
    return true;
  }
  if (modrm == 0x95u && i + 7 <= len) {
    int32_t d = 0;
    std::memcpy(&d, code + i + 3, sizeof(d));
    out = StackLeaRdx{i, 7, false, d};
    return true;
  }
  if (modrm == 0x54u && i + 5 <= len && code[i + 3] == 0x24u) {
    out = StackLeaRdx{i, 5, true, static_cast<int8_t>(code[i + 4])};
    return true;
  }
  if (modrm == 0x14u && i + 4 <= len && code[i + 3] == 0x24u) {
    out = StackLeaRdx{i, 4, true, 0};
    return true;
  }
  if (modrm == 0x94u && i + 8 <= len && code[i + 3] == 0x24u) {
    int32_t d = 0;
    std::memcpy(&d, code + i + 4, sizeof(d));
    out = StackLeaRdx{i, 8, true, d};
    return true;
  }
  return false;
}

bool MatchIndirectCallSlot0(const uint8_t* code, size_t len, size_t i, size_t& outLen) {
  auto isSimpleBaseModrm = [](uint8_t m) {
    return m == 0x10u || m == 0x11u || m == 0x12u || m == 0x13u || m == 0x16u || m == 0x17u;
  };
  if (i + 2 <= len && code[i] == 0xFFu && isSimpleBaseModrm(code[i + 1])) {
    outLen = 2;
    return true;
  }
  if (i + 3 <= len && code[i] == 0x41u && code[i + 1] == 0xFFu && isSimpleBaseModrm(code[i + 2])) {
    outLen = 3;
    return true;
  }
  if (i + 4 <= len && code[i] == 0x41u && code[i + 1] == 0xFFu && code[i + 2] == 0x14u && code[i + 3] == 0x24u) {
    outLen = 4;
    return true;
  }
  if (i + 3 <= len && code[i] == 0xFFu && code[i + 1] == 0x55u && code[i + 2] == 0x00u) {
    outLen = 3;
    return true;
  }
  if (i + 4 <= len && code[i] == 0x41u && code[i + 1] == 0xFFu && code[i + 2] == 0x55u && code[i + 3] == 0x00u) {
    outLen = 4;
    return true;
  }
  return false;
}

bool MatchIndirectCallSlot1(const uint8_t* code, size_t len, size_t i, size_t& outLen) {
  auto isDisp8BaseModrm = [](uint8_t m) {
    return m == 0x50u || m == 0x51u || m == 0x52u || m == 0x53u || m == 0x55u || m == 0x56u || m == 0x57u;
  };
  if (i + 3 <= len && code[i] == 0xFFu && isDisp8BaseModrm(code[i + 1]) && code[i + 2] == 0x08u) {
    outLen = 3;
    return true;
  }
  if (i + 4 <= len && code[i] == 0x41u && code[i + 1] == 0xFFu && isDisp8BaseModrm(code[i + 2]) && code[i + 3] == 0x08u) {
    outLen = 4;
    return true;
  }
  if (i + 5 <= len && code[i] == 0x41u && code[i + 1] == 0xFFu && code[i + 2] == 0x54u &&
      code[i + 3] == 0x24u && code[i + 4] == 0x08u) {
    outLen = 5;
    return true;
  }
  return false;
}

bool VerifyEventMessageAbiPrologue(const uint8_t* code, size_t funcSize) {
  const size_t window = std::min<size_t>(funcSize, kPrologueScanWindow);
  if (window < 16) return false;

  std::vector<StackLeaRdx> leas;
  std::vector<std::pair<size_t, size_t>> calls0;
  std::vector<std::pair<size_t, size_t>> calls1;
  size_t firstLockXadd = SIZE_MAX;

  for (size_t i = 0; i < window; ++i) {
    if (firstLockXadd == SIZE_MAX && i + 3 <= window &&
        code[i] == 0xF0u && code[i + 1] == 0x0Fu && code[i + 2] == 0xC1u) {
      firstLockXadd = i;
    }
    StackLeaRdx lea{};
    if (MatchStackLeaRdx(code, window, i, lea)) leas.push_back(lea);
    size_t callLen = 0;
    if (MatchIndirectCallSlot0(code, window, i, callLen)) calls0.emplace_back(i, callLen);
    if (MatchIndirectCallSlot1(code, window, i, callLen)) calls1.emplace_back(i, callLen);
  }

  for (const auto& [c0Off, c0Len] : calls0) {
    if (firstLockXadd < c0Off) continue;
    const StackLeaRdx* lea0 = nullptr;
    for (const auto& lea : leas) {
      if (lea.offset + lea.insnLen <= c0Off && (c0Off - lea.offset) <= 24u) {
        lea0 = &lea;
      }
    }
    if (lea0 == nullptr) continue;

    for (const auto& [c1Off, c1Len] : calls1) {
      (void)c1Len;
      if (c1Off < c0Off + c0Len + 4u || c1Off - c0Off > 80u) continue;
      for (const auto& lea : leas) {
        if (lea.offset >= c0Off + c0Len &&
            lea.offset + lea.insnLen <= c1Off &&
            (c1Off - lea.offset) <= 24u) {
          if (lea.isRsp == lea0->isRsp) {
            const int64_t diff = std::llabs(static_cast<int64_t>(lea.disp) - static_cast<int64_t>(lea0->disp));
            if (diff < 32) continue;
          }
          return true;
        }
      }
    }
  }
  return false;
}

uint32_t CountReleaseStdStringSsoChecks(const uint8_t* code, size_t funcSize) {
  uint32_t count = 0;
  for (size_t i = 0; i + 5 <= funcSize; ++i) {
    if ((code[i] == 0x48u || code[i] == 0x49u) && code[i + 1] == 0x83u) {
      const uint8_t modrm = code[i + 2];
      // cmp qword ptr [reg + 0x18], 0x0F
      if (modrm >= 0x78u && modrm <= 0x7Fu && modrm != 0x7Cu &&
          code[i + 3] == 0x18u && code[i + 4] == 0x0Fu) {
        ++count;
        i += 4;
        continue;
      }
      // cmp qword ptr [rbp + disp8], 0x0F
      if (code[i] == 0x48u && modrm == 0x7Du && code[i + 4] == 0x0Fu) {
        ++count;
        i += 4;
        continue;
      }
      // cmp qword ptr [rbp + disp32], 0x0F
      if (code[i] == 0x48u && modrm == 0xBDu && i + 8 <= funcSize && code[i + 7] == 0x0Fu) {
        ++count;
        i += 7;
        continue;
      }
      // cmp qword ptr [rsp + disp8], 0x0F
      if (code[i] == 0x48u && modrm == 0x7Cu && i + 6 <= funcSize &&
          code[i + 3] == 0x24u && code[i + 5] == 0x0Fu) {
        ++count;
        i += 5;
        continue;
      }
      // cmp qword ptr [rsp + disp32], 0x0F
      if (code[i] == 0x48u && modrm == 0xBCu && i + 9 <= funcSize &&
          code[i + 3] == 0x24u && code[i + 8] == 0x0Fu) {
        ++count;
        i += 8;
        continue;
      }
    }
  }
  return count;
}

uint32_t CountPsRpcEventCallees(const MappedPeImage& pe, uint32_t funcBegin, uint32_t funcEnd) {
  if (funcEnd <= funcBegin || !pe.IsExecutableRvaRange(funcBegin, funcEnd - funcBegin)) return 0;
  const uint8_t* code = pe.base + funcBegin;
  const size_t funcSize = funcEnd - funcBegin;

  std::set<uint32_t> visitedCallees;
  std::set<std::string> distinctPsRpcTypes;

  for (size_t i = 0; i + 5 <= funcSize && visitedCallees.size() < kMaxUniqueCallees; ++i) {
    if (code[i] != 0xE8u) continue;
    int32_t rel = 0;
    std::memcpy(&rel, code + i + 1, sizeof(rel));
    const int64_t rawTarget = static_cast<int64_t>(funcBegin) + static_cast<int64_t>(i) + 5 + rel;
    if (rawTarget <= 0 || rawTarget >= static_cast<int64_t>(pe.sizeOfImage)) continue;
    const uint32_t calleeRva = ResolveThunkRva(pe, static_cast<uint32_t>(rawTarget));
    if (calleeRva == funcBegin || !visitedCallees.insert(calleeRva).second) continue;

    uint32_t cBeg = 0;
    uint32_t cEnd = 0;
    if (!LookupPdataRange(pe, calleeRva, cBeg, cEnd)) continue;
    const size_t scanLen = std::min<size_t>(cEnd - cBeg, kMaxCalleeScanBytes);
    const uint8_t* cCode = pe.base + cBeg;

    for (size_t j = 0; j + 7 <= scanLen; ++j) {
      if ((cCode[j] & 0xF0u) != 0x40u || cCode[j + 1] != 0x8Du || (cCode[j + 2] & 0xC7u) != 0x05u) {
        continue;
      }
      int32_t disp = 0;
      std::memcpy(&disp, cCode + j + 3, sizeof(disp));
      const int64_t ref = static_cast<int64_t>(cBeg) + static_cast<int64_t>(j) + 7 + disp;
      if (ref < 8 || ref >= static_cast<int64_t>(pe.sizeOfImage)) continue;
      const uint32_t metaRva = static_cast<uint32_t>(ref - 8);
      if (!pe.IsReadOnlyDataRvaRange(metaRva, sizeof(uintptr_t))) continue;
      uintptr_t colVa = 0;
      std::memcpy(&colVa, pe.base + metaRva, sizeof(colVa));
      uint32_t colRva = 0;
      RttiCompleteObjectLocator64 col{};
      if (!pe.PtrToRva(colVa, colRva) || !ValidateColRecord(pe, colRva, col)) continue;
      std::string typeName;
      if (pe.ReadAsciiZ(col.pTypeDescriptor + 0x10u, 160, typeName) &&
          typeName.find("@ps_rpc@@") != std::string::npos) {
        distinctPsRpcTypes.insert(std::move(typeName));
      }
    }
  }
  return static_cast<uint32_t>(distinctPsRpcTypes.size());
}

// ---- Active hook runtime state ----

struct InstalledSlot {
  void** slotAddress = nullptr;
  void* hookedEntry = nullptr;
};

std::mutex g_hookMu;
HMODULE g_hookedModule = nullptr;
std::string g_hookedModuleName;
HMODULE g_lastIncompatibleModule = nullptr;
std::string g_lastDiag;
size_t g_installedCount = 0;
InstalledSlot g_installedSlots[kMaxHookedSlots]{};

std::atomic<bool> g_isInstalled{false};
std::atomic<uint64_t> g_hookGeneration{0};
std::atomic<NotifyReceiveEventFn> g_originals[kMaxHookedSlots]{};
std::atomic<CrtFreeFn> g_crtFree{nullptr};
std::atomic<int> g_inFlight{0};
std::atomic<PicoNativeEyeCallback> g_callback{nullptr};
std::atomic<void*> g_callbackUser{nullptr};

struct ScopedInFlight {
  ScopedInFlight() { g_inFlight.fetch_add(1, std::memory_order_acq_rel); }
  ~ScopedInFlight() { g_inFlight.fetch_sub(1, std::memory_order_release); }
};

struct EyeExtractPodCtx {
  void* eventMessage;
  CrtFreeFn freeFn;
  uint8_t payload[kMaxInlineEyePayload];
  size_t payloadLen;
};

int ExtractEyeEventPayloadPod(void* rawCtx) noexcept {
  auto* ctx = static_cast<EyeExtractPodCtx*>(rawCtx);
  if (ctx == nullptr || ctx->eventMessage == nullptr) return 0;

  void** vtbl = *reinterpret_cast<void***>(ctx->eventMessage);
  if (vtbl == nullptr || vtbl[0] == nullptr || vtbl[1] == nullptr) return 0;

  constexpr char kTargetType[] = "EyeTrackingDataEvent";
  constexpr size_t kTargetTypeLen = sizeof(kTargetType) - 1u;
  uint8_t typeBuf[64]{};
  size_t typeLen = 0;
  if (!ReadMsvcEventBufferPod(
          ctx->eventMessage, vtbl[0], ctx->freeFn, typeBuf, sizeof(typeBuf), typeLen)) {
    return 0;
  }
  if (typeLen != kTargetTypeLen || std::memcmp(typeBuf, kTargetType, kTargetTypeLen) != 0) {
    return 0;
  }
  if (!ReadMsvcEventBufferPod(
          ctx->eventMessage,
          vtbl[1],
          ctx->freeFn,
          ctx->payload,
          sizeof(ctx->payload),
          ctx->payloadLen)) {
    return 0;
  }
  return 1;
}

struct CallOrigPodCtx {
  NotifyReceiveEventFn orig;
  void* self;
  void* eventMessage;
};

int CallOriginalSlotPod(void* rawCtx) noexcept {
  auto* ctx = static_cast<CallOrigPodCtx*>(rawCtx);
  if (ctx != nullptr && ctx->orig != nullptr) {
    ctx->orig(ctx->self, ctx->eventMessage);
  }
  return 1;
}

void DispatchEventMessage(void* eventMessage) {
  if (eventMessage == nullptr) return;
  auto cb = g_callback.load(std::memory_order_acquire);
  if (cb == nullptr) return;

  EyeExtractPodCtx extract{};
  extract.eventMessage = eventMessage;
  extract.freeFn = g_crtFree.load(std::memory_order_acquire);
  extract.payloadLen = 0;
  if (PicoSehCallProtected(&ExtractEyeEventPayloadPod, &extract) == 0) {
    return;
  }

  PicoEyeSample sample{};
  if (!ParsePicoEyeTrackingEvent(extract.payload, extract.payloadLen, sample)) {
    return;
  }

  PicoOpenVrGazeSample ovr{};
  const bool hasValidGaze = BuildPurePicoOpenVrGazeSample(sample, ovr);
  if (!hasValidGaze) {
    ovr.active = true;
    ovr.valid = false;
    ovr.tracked = false;
    ovr.origin[0] = 0.0f;
    ovr.origin[1] = 0.0f;
    ovr.origin[2] = 0.0f;
    ovr.target[0] = 0.0f;
    ovr.target[1] = 0.0f;
    ovr.target[2] = -1.0f;
  }
  cb(sample, ovr, hasValidGaze, g_callbackUser.load(std::memory_order_acquire));
}

template <size_t SlotIdx>
void HookedNotifySlot(void* self, void* eventMessage) {
  ScopedInFlight guard;
  try {
    DispatchEventMessage(eventMessage);
  } catch (...) {
    // Never propagate exceptions across PICO's RPC thread.
  }
  NotifyReceiveEventFn orig = g_originals[SlotIdx].load(std::memory_order_acquire);
  if (orig != nullptr) {
    CallOrigPodCtx origCtx{orig, self, eventMessage};
    (void)PicoSehCallProtected(&CallOriginalSlotPod, &origCtx);
  }
}

void* GetHookEntryForSlot(size_t idx) {
  switch (idx) {
    case 0: return reinterpret_cast<void*>(&HookedNotifySlot<0>);
    case 1: return reinterpret_cast<void*>(&HookedNotifySlot<1>);
    case 2: return reinterpret_cast<void*>(&HookedNotifySlot<2>);
    case 3: return reinterpret_cast<void*>(&HookedNotifySlot<3>);
    default: return nullptr;
  }
}

// Pins the target DLL reference count via GetModuleHandleExA (must be paired with FreeLibrary)
// OUTSIDE g_hookMu so we never invert g_hookMu with Windows LdrpLoaderLock or scan an unloading image.
bool PinLoadedCandidateModule(HMODULE& outPinnedMod, std::string& outName) {
  for (const char* name : kCandidateModules) {
    HMODULE h = nullptr;
    if (::GetModuleHandleExA(0, name, &h) != 0 && h != nullptr) {
      outPinnedMod = h;
      outName = name;
      return true;
    }
  }
  outPinnedMod = nullptr;
  outName.clear();
  return false;
}

struct ScopedPinnedModule {
  HMODULE mod = nullptr;
  ~ScopedPinnedModule() {
    if (mod != nullptr) {
      ::FreeLibrary(mod);
    }
  }
};

}  // namespace

bool PicoSdkHook::IsAddressRangeWithinPeImage(const void* moduleBase, const void* address, size_t size) {
  if (moduleBase == nullptr || address == nullptr || size == 0) return false;
  const auto base = reinterpret_cast<uintptr_t>(moduleBase);
  const auto addr = reinterpret_cast<uintptr_t>(address);
  if (addr < base || (addr - base) > (SIZE_MAX - size)) return false;

  MappedPeImage pe{};
  std::string ignored;
  if (!ParseMappedPeImage(moduleBase, pe, ignored)) return false;
  if ((addr - base) + size > pe.sizeOfImage) return false;
  return IsCommittedReadableRange(address, size);
}

bool PicoSdkHook::LocateNotifySlots(
    const void* moduleBase,
    std::vector<PicoNotifyHookSlot>& outSlots,
    void (**outCrtFree)(void*),
    std::string& outReason) {
  outSlots.clear();
  if (outCrtFree) *outCrtFree = nullptr;
  outReason.clear();

  MappedPeImage pe{};
  if (!ParseMappedPeImage(moduleBase, pe, outReason)) return false;

  CrtFreeFn freeFn = nullptr;
  if (!VerifyReleaseSharedCrtAndResolveFree(pe, &freeFn, outReason)) return false;
  if (outCrtFree) *outCrtFree = freeFn;

  std::vector<CandidateVtable> vtables;
  if (!FindStreamingCallbackVtables(pe, vtables, outReason)) return false;

  std::vector<PicoNotifyHookSlot> matches;
  uint32_t totalSlotsInspected = 0;

  for (const auto& vt : vtables) {
    for (uint32_t slotIdx = 0; slotIdx < kMaxVtableSlots; ++slotIdx) {
      const uint32_t slotRva = vt.vtableRva + slotIdx * static_cast<uint32_t>(sizeof(void*));
      if (!pe.IsReadableRvaRange(slotRva, sizeof(void*))) break;

      uintptr_t entryVa = 0;
      std::memcpy(&entryVa, pe.base + slotRva, sizeof(entryVa));
      uint32_t entryRva = 0;
      if (!pe.PtrToRva(entryVa, entryRva) || !pe.IsExecutableRvaRange(entryRva, 1u)) {
        break;
      }
      ++totalSlotsInspected;

      uint32_t targetRva = ResolveThunkRva(pe, entryRva);
      targetRva = FollowForwardingTailJump(pe, targetRva);

      uint32_t funcBegin = 0;
      uint32_t funcEnd = 0;
      if (!GetFunctionScanRange(pe, targetRva, funcBegin, funcEnd) || funcEnd <= targetRva) {
        continue;
      }
      const uint32_t remainingSize = funcEnd - targetRva;
      if (!VerifyEventMessageAbiPrologue(pe.base + targetRva, remainingSize)) {
        continue;
      }

      const uint32_t psRpcCount = CountPsRpcEventCallees(pe, funcBegin, funcEnd);
      const uint32_t ssoCount = CountReleaseStdStringSsoChecks(pe.base + funcBegin, funcEnd - funcBegin);
      if (psRpcCount < 2u && !(ssoCount >= 2u && (funcEnd - funcBegin) >= 256u)) {
        continue;
      }

      PicoNotifyHookSlot cand{};
      cand.slotAddress = reinterpret_cast<void**>(const_cast<uint8_t*>(pe.base + slotRva));
      cand.originalEntry = reinterpret_cast<void*>(entryVa);
      cand.vtableRva = vt.vtableRva;
      cand.slotIndex = slotIdx;
      cand.entryRva = entryRva;
      cand.targetRva = targetRva;
      cand.functionSize = funcEnd - funcBegin;
      cand.psRpcEventCalleeCount = psRpcCount;
      cand.ssoCompareCount = ssoCount;
      cand.ownerClassName = vt.ownerClassName;
      matches.push_back(std::move(cand));
    }
  }

  if (matches.empty()) {
    std::ostringstream oss;
    oss << "No ABI-verified NotifyReceiveEvent slot found across "
        << vtables.size() << " StreamingClientCallback vtable(s) ("
        << totalSlotsInspected << " slot(s) inspected)";
    outReason = oss.str();
    return false;
  }

  // Deduplicate by slotAddress.
  std::vector<PicoNotifyHookSlot> uniqueMatches;
  for (auto& m : matches) {
    const bool dup = std::any_of(uniqueMatches.begin(), uniqueMatches.end(), [&](const PicoNotifyHookSlot& x) {
      return x.slotAddress == m.slotAddress;
    });
    if (!dup) uniqueMatches.push_back(std::move(m));
  }

  if (uniqueMatches.size() == 1u) {
    outSlots = std::move(uniqueMatches);
    return true;
  }

  // If multiple concrete StreamingClientCallback subclasses forward to the SAME verified handler
  // (e.g. ps_openxr_sdk.dll OpenXRRuntimeImpl + ClientCallback -> HandleEvent), hook all of them.
  const uint32_t sharedTarget = uniqueMatches.front().targetRva;
  const bool allSameTarget = std::all_of(uniqueMatches.begin(), uniqueMatches.end(), [&](const PicoNotifyHookSlot& m) {
    return m.targetRva == sharedTarget;
  });
  if (allSameTarget && uniqueMatches.size() <= kMaxHookedSlots) {
    outSlots = std::move(uniqueMatches);
    return true;
  }

  // Otherwise filter to strong ps_rpc callees; allow only a single target RVA.
  std::vector<PicoNotifyHookSlot> strong;
  for (auto& m : uniqueMatches) {
    if (m.psRpcEventCalleeCount >= 2u) strong.push_back(std::move(m));
  }
  if (!strong.empty() && strong.size() <= kMaxHookedSlots) {
    const uint32_t strongTarget = strong.front().targetRva;
    const bool strongSameTarget = std::all_of(strong.begin(), strong.end(), [&](const PicoNotifyHookSlot& m) {
      return m.targetRva == strongTarget;
    });
    if (strongSameTarget) {
      outSlots = std::move(strong);
      return true;
    }
  }

  std::ostringstream oss;
  oss << "Ambiguous NotifyReceiveEvent candidates (" << uniqueMatches.size()
      << " matching slots with distinct targets); refusing to patch";
  outReason = oss.str();
  return false;
}

void PicoSdkHook::SetCallback(PicoNativeEyeCallback cb, void* userData) {
  g_callbackUser.store(userData, std::memory_order_release);
  g_callback.store(cb, std::memory_order_release);
}

PicoSdkHookStatus PicoSdkHook::TryInstall() {
  HMODULE mod = nullptr;
  std::string modName;
  PinLoadedCandidateModule(mod, modName);
  ScopedPinnedModule pinnedGuard{mod};

  {
    std::lock_guard<std::mutex> lock(g_hookMu);
    if (g_installedCount > 0) {
      if (mod != nullptr && mod == g_hookedModule) {
        return PicoSdkHookStatus::Installed;
      }
      // Previously hooked DLL was unloaded or relocated; reset stale state.
      g_hookGeneration.fetch_add(1, std::memory_order_acq_rel);
      g_installedCount = 0;
      g_isInstalled.store(false, std::memory_order_release);
      g_hookedModule = nullptr;
      g_hookedModuleName.clear();
      for (size_t i = 0; i < kMaxHookedSlots; ++i) {
        g_installedSlots[i] = InstalledSlot{};
        g_originals[i].store(nullptr, std::memory_order_release);
      }
    }
    if (mod == nullptr) {
      g_lastDiag =
          "PICO SDK DLL not loaded in process (ps_steamvr_driver_sdk.dll / ps_openxr_sdk.dll)";
      return PicoSdkHookStatus::ModuleNotLoaded;
    }
    if (mod == g_lastIncompatibleModule) {
      return PicoSdkHookStatus::IncompatibleLayout;
    }
  }

  // Heavy PE / RTTI / .pdata / VirtualQuery / GetProcAddress("free") work runs OUTSIDE g_hookMu
  // while `pinnedGuard` keeps `mod` mapped in memory, avoiding lock-order inversion with LoaderLock.
  std::vector<PicoNotifyHookSlot> slots;
  CrtFreeFn freeFn = nullptr;
  std::string reason;
  const bool located =
      LocateNotifySlots(mod, slots, &freeFn, reason) && !slots.empty() &&
      slots.size() <= kMaxHookedSlots;
  if (!located) {
    std::lock_guard<std::mutex> lock(g_hookMu);
    g_lastIncompatibleModule = mod;
    g_lastDiag = modName + ": " + (reason.empty() ? "locator failed" : reason);
    return PicoSdkHookStatus::IncompatibleLayout;
  }
  if (freeFn == nullptr) {
    std::lock_guard<std::mutex> lock(g_hookMu);
    g_lastIncompatibleModule = mod;
    g_lastDiag = modName + ": could not resolve target Release CRT free()";
    return PicoSdkHookStatus::IncompatibleLayout;
  }

  for (const auto& s : slots) {
    if (!IsAddressRangeWithinPeImage(mod, s.slotAddress, sizeof(void*))) {
      std::lock_guard<std::mutex> lock(g_hookMu);
      g_lastIncompatibleModule = mod;
      g_lastDiag = modName + ": resolved vtable slot outside PE image bounds";
      return PicoSdkHookStatus::IncompatibleLayout;
    }
  }

  // Acquire g_hookMu ONLY for the final atomic vtable slot swap.
  std::lock_guard<std::mutex> lock(g_hookMu);
  if (g_installedCount > 0) {
    if (g_hookedModule == mod) {
      return PicoSdkHookStatus::Installed;
    }
    g_hookGeneration.fetch_add(1, std::memory_order_acq_rel);
    g_installedCount = 0;
    g_isInstalled.store(false, std::memory_order_release);
    g_hookedModule = nullptr;
    g_hookedModuleName.clear();
    for (size_t i = 0; i < kMaxHookedSlots; ++i) {
      g_installedSlots[i] = InstalledSlot{};
      g_originals[i].store(nullptr, std::memory_order_release);
    }
  }

  g_crtFree.store(freeFn, std::memory_order_release);

  size_t patched = 0;
  for (size_t i = 0; i < slots.size(); ++i) {
    const auto& s = slots[i];
    void* hookFn = GetHookEntryForSlot(i);
    if (hookFn == nullptr) break;

    DWORD oldProt = 0;
    if (::VirtualProtect(s.slotAddress, sizeof(void*), PAGE_READWRITE, &oldProt) == 0) {
      const DWORD err = ::GetLastError();
      g_lastDiag = modName + ": VirtualProtect failed (err=" + std::to_string(err) + ")";
      break;
    }

    void* current = *s.slotAddress;
    if (current != s.originalEntry) {
      DWORD ignored = 0;
      ::VirtualProtect(s.slotAddress, sizeof(void*), oldProt, &ignored);
      g_lastDiag = modName + ": vtable slot already modified concurrently";
      break;
    }

    g_originals[i].store(reinterpret_cast<NotifyReceiveEventFn>(current), std::memory_order_release);
    ::InterlockedExchangePointer(
        reinterpret_cast<PVOID volatile*>(s.slotAddress),
        reinterpret_cast<PVOID>(hookFn));

    DWORD ignored = 0;
    ::VirtualProtect(s.slotAddress, sizeof(void*), oldProt, &ignored);

    g_installedSlots[i] = InstalledSlot{s.slotAddress, hookFn};
    ++patched;
  }

  if (patched != slots.size()) {
    for (size_t i = 0; i < patched; ++i) {
      auto& ins = g_installedSlots[i];
      NotifyReceiveEventFn orig = g_originals[i].load(std::memory_order_acquire);
      DWORD oldProt = 0;
      if (::VirtualProtect(ins.slotAddress, sizeof(void*), PAGE_READWRITE, &oldProt) != 0) {
        ::InterlockedCompareExchangePointer(
            reinterpret_cast<PVOID volatile*>(ins.slotAddress),
            reinterpret_cast<PVOID>(orig),
            reinterpret_cast<PVOID>(ins.hookedEntry));
        DWORD ignored = 0;
        ::VirtualProtect(ins.slotAddress, sizeof(void*), oldProt, &ignored);
      }
      ins = InstalledSlot{};
      g_originals[i].store(nullptr, std::memory_order_release);
    }
    return PicoSdkHookStatus::PatchFailed;
  }

  g_hookGeneration.fetch_add(1, std::memory_order_acq_rel);
  g_installedCount = patched;
  g_hookedModule = mod;
  g_hookedModuleName = modName;
  g_lastIncompatibleModule = nullptr;
  g_isInstalled.store(true, std::memory_order_release);

  std::ostringstream diag;
  diag << modName << " hooked (" << patched << " slot" << (patched > 1 ? "s" : "")
       << ", target=+0x" << std::hex << slots.front().targetRva << ")";
  g_lastDiag = diag.str();
  return PicoSdkHookStatus::Installed;
}

void PicoSdkHook::Uninstall() {
  SetCallback(nullptr, nullptr);

  std::string targetModName;
  {
    std::lock_guard<std::mutex> lock(g_hookMu);
    g_lastIncompatibleModule = nullptr;
    if (g_installedCount == 0) {
      g_lastDiag.clear();
      return;
    }
    targetModName = g_hookedModuleName;
  }

  // Pin module outside g_hookMu so we never take LoaderLock while holding g_hookMu.
  HMODULE currentMod = nullptr;
  if (!targetModName.empty()) {
    ::GetModuleHandleExA(0, targetModName.c_str(), &currentMod);
  }
  ScopedPinnedModule pinnedGuard{currentMod};

  uint64_t uninstGen = 0;
  {
    std::lock_guard<std::mutex> lock(g_hookMu);
    g_lastIncompatibleModule = nullptr;
    if (g_installedCount == 0) {
      return;
    }
    uninstGen = g_hookGeneration.fetch_add(1, std::memory_order_acq_rel) + 1;
    for (size_t i = 0; i < g_installedCount; ++i) {
      auto& ins = g_installedSlots[i];
      NotifyReceiveEventFn orig = g_originals[i].load(std::memory_order_acquire);
      if (currentMod != nullptr && currentMod == g_hookedModule &&
          IsAddressRangeWithinPeImage(currentMod, ins.slotAddress, sizeof(void*)) &&
          *ins.slotAddress == ins.hookedEntry) {
        DWORD oldProt = 0;
        if (::VirtualProtect(ins.slotAddress, sizeof(void*), PAGE_READWRITE, &oldProt) != 0) {
          ::InterlockedCompareExchangePointer(
              reinterpret_cast<PVOID volatile*>(ins.slotAddress),
              reinterpret_cast<PVOID>(orig),
              reinterpret_cast<PVOID>(ins.hookedEntry));
          DWORD ignored = 0;
          ::VirtualProtect(ins.slotAddress, sizeof(void*), oldProt, &ignored);
        }
      }
      ins = InstalledSlot{};
    }
    g_installedCount = 0;
    g_isInstalled.store(false, std::memory_order_release);
    g_hookedModule = nullptr;
    g_hookedModuleName.clear();
    g_lastDiag.clear();
  }

  // Drain any in-flight RPC callback cleanly before clearing originals.
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(200);
  while (g_inFlight.load(std::memory_order_acquire) > 0 &&
         std::chrono::steady_clock::now() < deadline) {
    std::this_thread::yield();
  }

  // Guard against concurrent TryInstall() during the 200 ms drain window.
  std::lock_guard<std::mutex> lock(g_hookMu);
  if (g_hookGeneration.load(std::memory_order_acquire) == uninstGen &&
      g_installedCount == 0 &&
      g_inFlight.load(std::memory_order_acquire) == 0) {
    for (size_t i = 0; i < kMaxHookedSlots; ++i) {
      g_originals[i].store(nullptr, std::memory_order_release);
    }
  }
}

bool PicoSdkHook::IsInstalled() {
  return g_isInstalled.load(std::memory_order_acquire);
}

std::string PicoSdkHook::HookedModuleName() {
  std::lock_guard<std::mutex> lock(g_hookMu);
  return g_hookedModuleName;
}

std::string PicoSdkHook::LastDiagnostic() {
  std::lock_guard<std::mutex> lock(g_hookMu);
  return g_lastDiag;
}

int PicoSdkHook::RunHardwareFaultProtected(int (*fn)(void*), void* ctx) {
  if (fn == nullptr) return 0;
  return PicoSehCallProtected(fn, ctx);
}

#else

bool PicoSdkHook::IsAddressRangeWithinPeImage(const void*, const void*, size_t) { return false; }

bool PicoSdkHook::LocateNotifySlots(
    const void*,
    std::vector<PicoNotifyHookSlot>& outSlots,
    void (**outCrtFree)(void*),
    std::string& outReason) {
  outSlots.clear();
  if (outCrtFree) *outCrtFree = nullptr;
  outReason = "PicoSdkHook is only supported on Windows x64";
  return false;
}

void PicoSdkHook::SetCallback(PicoNativeEyeCallback, void*) {}
PicoSdkHookStatus PicoSdkHook::TryInstall() { return PicoSdkHookStatus::UnsupportedPlatform; }
void PicoSdkHook::Uninstall() {}
bool PicoSdkHook::IsInstalled() { return false; }
std::string PicoSdkHook::HookedModuleName() { return {}; }
std::string PicoSdkHook::LastDiagnostic() { return "Unsupported platform"; }
int PicoSdkHook::RunHardwareFaultProtected(int (*fn)(void*), void* ctx) {
  return fn != nullptr ? fn(ctx) : 0;
}

#endif

}  // namespace lh::face
