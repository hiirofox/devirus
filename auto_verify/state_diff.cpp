// Private copy of the adapter. bus.c redirects both boot loops to jit_step.
// Fibers keep independent C call stacks and stop before the next dispatch,
// after MMIO completion and interrupt delivery. No hooks in the native library.
#define STATE_DIFF
#define jit_step reference_step
#include "ref.cpp"
#undef jit_step
#include "virus_presets.h"
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <windows.h>

namespace {
VirusInstance *native;
Ref *jit;
void *driver, *worker;
unsigned lineNo, frames, count, period;
int preset = -1, jitRc;
float jl[441], jr[441];
bool finished = true;
bool alignIdle;
uint64_t aligned;
uint64_t steps, jitUsed;
struct Entry {
  uint64_t clock;
  unsigned pc, op, sp, sr;
  int result;
  unsigned addr, value;
  unsigned target, io, data;
  bool write;
} history[16];

[[noreturn]] void stop(const char *why, int rc = 1) {
  std::cerr << why << " line=" << lineNo << " preset=" << preset
            << " block_start=" << frames << " step=" << steps
            << " last_jit_instructions=" << jitUsed << " debt=" << jit->debt
            << " aligned_waits=" << aligned << "\n";
  for (auto i = steps > 16 ? steps - 16 : 0; i < steps; ++i) {
    auto &e = history[i % 16];
    std::cerr << i << " clock=" << e.clock << std::hex << " pc=" << e.pc
              << " op=" << e.op << " sr=" << e.sr << " sp=" << e.sp
              << " exit=" << e.result;
    if (e.result >= 3 && e.result != 7)
      std::cerr << " event=" << e.addr << "/" << e.value;
    if (e.io)
      std::cerr << (e.write ? " jit_write=" : " jit_read=") << e.io << "/"
                << e.data;
    std::cerr << std::dec << "\n";
  }
  dumpState(std::cerr, native, jit);
  std::exit(rc);
}
bool memoryDiff() {
  auto a = ref_state(native), b = ref_state(jit->v);
  auto check = [](const char *name, SnowAotMemory x, SnowAotMemory y,
                  unsigned base) {
    if (x.count != y.count)
      return true;
    if (!x.count || !memcmp(x.words, y.words, x.count * sizeof(uint32_t)))
      return false;
    for (unsigned i = 0; i < x.count; ++i)
      if (x.words[i] != y.words[i]) {
        std::cerr << std::hex << name << "[" << base + i
                  << "] native=" << x.words[i] << " jit=" << y.words[i]
                  << std::dec << "\n";
        break;
      }
    return true;
  };
  return check("X", a->memory[0], b->memory[0], 0) ||
         check("Y", a->memory[1], b->memory[1], 0) ||
         check("P", a->p_memory, b->p_memory, 0) ||
         check("external", a->memory[2], b->memory[2], 0x20000) ||
         check("extraX", a->extra_x_memory, b->extra_x_memory, a->extra_x_base);
}
void compare(bool full) {
  auto a = ref_state(native), b = ref_state(jit->v);
  auto &r = jit->cpu.regs();
  auto x = ref_bus(native), y = ref_bus(jit->v);
  bool bad = false;
  auto eq = [&](const char *key, uint64_t u, uint64_t v, int index = -1) {
    if (u == v)
      return;
    bad = true;
    std::cerr << key;
    if (index >= 0)
      std::cerr << index;
    std::cerr << std::hex << " native=" << u << " jit=" << v << std::dec
              << "\n";
  };
  eq("clock", x->clock, y->clock);
  eq("rx", x->host_rx_count, y->host_rx_count);
  eq("timer_pending", x->timer_pending, y->timer_pending);
  eq("PC", a->pc, b->pc);
  eq("opcode", SnowProgramWord(a, a->pc), SnowProgramWord(b, b->pc));
  eq("SR", a->sr, b->sr);
  eq("OMR", a->omr, r.omr.var);
  eq("SP", a->sp, b->sp);
  eq("SC", a->sc, b->sc);
  eq("LA", a->la, r.la.var);
  eq("LC", a->lc, r.lc.var);
  eq("A", a->accumulators[0], r.a.var);
  eq("B", a->accumulators[1], r.b.var);
  eq("X", a->registers[4] | (uint64_t(a->registers[5]) << 24), r.x.var);
  eq("Y", a->registers[6] | (uint64_t(a->registers[7]) << 24), r.y.var);
  for (int i = 0; i < 8; ++i) {
    eq("R", a->registers[16 + i], r.r[i].var, i);
    eq("N", a->registers[24 + i], r.n[i].var, i);
    eq("M", a->modifiers[i], r.m[i].var, i);
  }
  for (int i = 0; i < 16; ++i)
    eq("SS", a->stack[i], b->stack[i], i);
  for (int i = 0; i < 6; ++i) {
    eq("dma_src", x->dma_dsr[i], y->dma_dsr[i], i);
    eq("dma_dst", x->dma_ddr[i], y->dma_ddr[i], i);
    eq("dma_count", x->dma_dco[i], y->dma_dco[i], i);
    eq("dma_control", x->dma_dcr[i], y->dma_dcr[i], i);
  }
  if ((bad || full) && memoryDiff())
    stop("MEMORY_DIFF");
  if (bad)
    stop("STATE_DIFF");
}
void WINAPI render(void *) {
  for (;;) {
    jitRc = blockRef(jit, jl, jr, count);
    finished = true;
    SwitchToFiber(driver);
  }
}
} // namespace

extern "C" int jit_step(SnowAotState *s, uint32_t budget) {
  if (!budget) {
    // IRQ entry can consume the final cycle before BootRun dispatches.
    s->instructions_left = 0;
    return SNOW_AOT_BUDGET;
  }
  if (s == ref_state(jit->v)) {
    if (jit->debt) {
      // No new opcode until the previous block has paid its full cost.
      auto paid = std::min(budget, jit->debt);
      int rc = reference_step(s, paid);
      s->instructions_left += budget - paid;
      return rc;
    }
    SwitchToFiber(driver);
    auto start = jit->cpu.getInstructionCounter();
    int rc = reference_step(s, budget);
    jitUsed = jit->cpu.getInstructionCounter() - start;
    // Optional experiment: both CPUs took the same ESAI polling back edge.
    // Charge the rest of this slice, as boot.c does for an idle branch.
    auto &e = history[(steps - 1) % 16];
    auto &port = jit->x.touched ? jit->x : jit->y;
    if (port.touched) {
      e.io = port.lastAddress;
      e.data = port.lastValue;
      e.write = port.lastWrite;
    }
    if (alignIdle && rc == SNOW_AOT_INTERRUPT_CHECK &&
        jit->x.touched && s->pc == e.pc && e.result == SNOW_AOT_MMIO_BRANCH &&
        e.addr == 0xffffb3 && ((e.value & 31) == 13 || (e.value & 31) == 6) &&
        e.io == e.addr && !e.write && e.target == e.pc) {
      s->instructions_left = 0;
      ++aligned;
      return SNOW_AOT_ESAI_WAIT;
    }
    return rc;
  }
  // REP updates registers in one dispatch. BootRun caps subsequent slices
  // at rep_cycles_left; these are clock advances, not instruction boundaries.
  if (s->rep_cycles_left && budget <= s->rep_cycles_left)
    return SnowAotRun(s, budget);
  SwitchToFiber(worker);
  if (finished)
    stop("JIT_ENDED_EARLY");
  compare(period && steps % period == 0);
  auto &e = history[steps++ % 16];
  e = {ref_bus(native)->clock, s->pc, SnowProgramWord(s, s->pc), s->sp, s->sr};
  int rc = SnowAotRun(s, 1);
  e.result = rc;
  e.addr = s->mmio_address;
  e.value = s->mmio_value;
  e.target = s->event_target_pc;
  s->instructions_left += budget - 1;
  return rc;
}

int main(int argc, char **argv) {
  if (argc > 2 && !strcmp(argv[argc - 1], "--align-idle")) {
    alignIdle = true;
    --argc;
  }
  if (argc < 2 || argc > 3) {
    std::cerr << "state_diff recording.events.txt [memory_check_interval] "
                 "[--align-idle]\n";
    return 2;
  }
  if (argc == 3) {
    char *end;
    auto n = std::strtoull(argv[2], &end, 10);
    if (*end || !n || n > UINT32_MAX)
      return 2;
    period = unsigned(n);
  }
  std::ifstream in(argv[1]);
  std::string token;
  int rate, block;
  if (!(in >> token >> rate >> block) || token != "SNOW_DEBUG_V1" ||
      rate != 44100 || block != 441)
    return 2;
  driver = ConvertThreadToFiberEx(nullptr, FIBER_FLAG_FLOAT_SWITCH);
  worker = CreateFiberEx(0, 4 << 20, FIBER_FLAG_FLOAT_SWITCH, render, nullptr);
  if (!driver || !worker)
    return 2;
  lineNo = 1;
  while (in >> token) {
    ++lineNo;
    int expected, a = 0, b = 0;
    if (token == "P") {
      if (!(in >> preset >> expected) || preset < 0 ||
          preset >= VIRUS_PRESET_COUNT)
        return 2;
      auto &p = virus_presets[preset];
      if (!native) {
        VirusConfig cfg = {VIRUS_ABI_VERSION, 44100, 441, 0, nullptr};
        native = VirusInit(&cfg);
        jit = createRef(p.data);
        if (!native || !jit)
          return 2;
      } else {
        bool restored = false;
        b = loadRef(jit, p.data, restored);
        if (restored)
          stop("SNAPSHOT_RESTORE_UNSUPPORTED", 2);
      }
      a = VirusLoadParams(native, p.data, p.size);
      compare(true);
    } else if (!native)
      return 2;
    else if (token == "M") {
      unsigned x, y, z;
      if (!(in >> x >> y >> z >> expected) || x < 128 || x > 239 || y > 127 ||
          z > 127)
        return 2;
      uint8_t bytes[] = {uint8_t(x), uint8_t(y), uint8_t(z)};
      a = VirusProcessMidi(native, bytes, 3);
      b = midiRef(jit, bytes, 3);
    } else if (token == "B") {
      if (!(in >> count >> expected) || !count || count > 441)
        return 2;
      float l[441], r[441];
      finished = false;
      a = RefProcess(native, l, r, count);
      if (!finished)
        SwitchToFiber(worker);
      if (!finished)
        stop("NATIVE_ENDED_EARLY");
      b = jitRc;
      compare(true);
      if (!a && !b)
        for (unsigned i = 0; i < count; ++i)
          if (memcmp(l + i, jl + i, 4) || memcmp(r + i, jr + i, 4)) {
            std::cerr << "pcm_frame=" << frames + i << "\n";
            stop("PCM_DIFF");
          }
      frames += count;
    } else if (token == "END") {
      if (!(in >> expected) || expected || !steps)
        return 2;
      std::cout << "MATCH frames=" << frames << " steps=" << steps
                << " aligned_waits=" << aligned << "\n";
      DeleteFiber(worker);
      ConvertFiberToThread();
      closeRef(jit);
      VirusClose(native);
      return 0;
    } else
      return 2;
    if (a || b || expected) {
      std::cerr << "native_rc=" << a << " jit_rc=" << b
                << " recorded=" << expected << "\n";
      stop("REPLAY_ERROR", 2);
    }
  }
  return 2;
}
