#pragma once

// Compile-time seam for the interpreter/AOT library. The JIT comparison
// instead builds against sd88me's regular Jit and its AsmJit submodule.
#include "dsp56kEmu/types.h"

#ifdef _MSC_VER
#define ASMJIT_FORCE_INLINE __forceinline
#define ASMJIT_NOINLINE __declspec(noinline)
#define ASMJIT_LIKELY(x) (x)
#define ASMJIT_UNLIKELY(x) (x)
#else
#define ASMJIT_FORCE_INLINE inline __attribute__((always_inline))
#define ASMJIT_NOINLINE __attribute__((noinline))
#define ASMJIT_LIKELY(x) __builtin_expect(!!(x), 1)
#define ASMJIT_UNLIKELY(x) __builtin_expect(!!(x), 0)
#endif

namespace dsp56k {
class DSP;
class DebuggerInterface;
struct DspRegs;
using TJitFunc = void (*)(DspRegs*, TWord) noexcept;

class Jit {
public:
    explicit Jit(DSP&) {}
    void resetHW() {}
    void checkModeChange() {}
    void onDebuggerAttached(DebuggerInterface&) {}
    void notifyProgramMemWrite(TWord) {}
};
}
