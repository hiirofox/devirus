#include "ref.h"
#include "dsp56kEmu/dsp.h"
#include "snow_boot.h"
#include "virus_abi.h"
#include <cstring>
#include <iomanip>
#include <memory>
#include <ostream>
namespace dsp56k {
thread_local TWord unimplemented = 0;
void reportUnsupported(TWord op) { unimplemented = op; }
} // namespace dsp56k
static_assert(dsp56k::g_useJIT, "AsmJit must be enabled");
extern "C" SnowBootBus *ref_bus(VirusInstance *);
using namespace dsp56k;
extern "C" SnowAotState *ref_state(VirusInstance *);
extern "C" int RefProcess(VirusInstance *, float *, float *, uint32_t);
struct Port final : IPeripherals {
  SnowAotState *s = nullptr;
  unsigned tag;
  bool touched = false;
  bool readEsaiStatus = false;
#ifdef STATE_DIFF
  unsigned lastAddress = 0, lastValue = 0;
  bool lastWrite = false;
#endif
  unsigned invalid = 0;
  Port(unsigned space)
      : IPeripherals(PeripheralType::PeripheralsNop), tag(space << 24) {}
  TWord read(TWord a, Instruction inst) override {
    touched = true;
    readEsaiStatus = a == (tag ? 0xffff93 : 0xffffb3);
    TWord v = 0;
    if (s && !tag && a == 0xffffc6 && (inst == Btst_pp || inst == Btst_qq)) {
      auto b = (SnowBootBus *)s->peripheral_context;
      v = b->host_rx[b->host_rx_head];
    } else if (s && !s->peripheral_read(s, tag | a, &v))
      invalid = tag | a;
#ifdef STATE_DIFF
    lastAddress = tag | a;
    lastValue = v;
    lastWrite = false;
#endif
    return v;
  }
  const TWord *readAsPtr(TWord, Instruction) override { return nullptr; }
  void write(TWord a, TWord v) override {
    touched = true;
    readEsaiStatus = false;
#ifdef STATE_DIFF
    lastAddress = tag | a;
    lastValue = v;
    lastWrite = true;
#endif
    if (s && !s->peripheral_write(s, tag | a, v))
      invalid = tag | a;
  }
  void reset() override {}
  void setSymbols(Disassembler &) const override {}
  void terminate() override {}
};
struct Ref {
  DefaultMemoryValidator validator;
  Memory mem{validator, 0x100000, 0x1000000, 0x20000};
  Port x{0}, y{1};
  DSP cpu{mem, &x, &y};
  VirusInstance *v = nullptr;
  unsigned debt = 0, unsupported = 0;
  ~Ref() { VirusClose(v); }
  void attach() {
    auto s = ref_state(v);
    x.s = y.s = s;
    auto copy = [](SnowAotMemory &b, TWord *ptr) {
      memcpy(ptr, b.words, b.count * sizeof(TWord));
      b.words = ptr;
    };
    copy(s->memory[0], mem.getMemAreaPtr(MemArea_X));
    copy(s->memory[1], mem.getMemAreaPtr(MemArea_Y));
    copy(s->p_memory, mem.getMemAreaPtr(MemArea_P));
    copy(s->memory[2], s->p_memory.words + 0x20000);
    copy(s->extra_x_memory, s->p_memory.words + s->extra_x_base);
    auto &r = cpu.regs();
    r.x.var = s->registers[4] | (uint64_t(s->registers[5]) << 24);
    r.y.var = s->registers[6] | (uint64_t(s->registers[7]) << 24);
    r.a.var = s->accumulators[0];
    r.b.var = s->accumulators[1];
    for (int i = 0; i < 8; i++) {
      r.r[i].var = s->registers[16 + i];
      r.n[i].var = s->registers[24 + i];
      cpu.writeReg(EReg(Reg_M0 + i), TReg24(s->modifiers[i]));
    }
    r.omr.var = s->omr;
    r.la.var = s->la;
    r.lc.var = s->lc;
    JitConfig config = cpu.getJit().getConfig();
    config.aguSupportBitreverse = true;
    config.linkJitBlocks = false;
    config.maxDoIterations = 1;
    // Reference execution must not run a multi-op block past an IRQ or
    // peripheral boundary. The performance benchmark has its own adapter.
    config.maxInstructionsPerBlock = 1;
    config.dynamicPeripheralAddressing = true;
    cpu.getJit().setConfig(config);
    sync(s);
  }
  void sync(SnowAotState *s) {
    auto &r = cpu.regs();
    r.pc.var = s->pc;
    r.sr.var = s->sr;
    r.sp.var = s->sp;
    r.sc.var = s->sc;
    for (int i = 0; i < 16; i++)
      r.ss[i].var = s->stack[i];
    cpu.getJit().checkModeChange();
  }
};
static thread_local Ref *active;
extern "C" int jit_step(SnowAotState *s, uint32_t budget) {
  s->instructions_left = budget;
  auto &j = *active;
  auto &cpu = j.cpu;
  auto &r = cpu.regs();
  if (s->pc != r.pc.var || r.sp.var != s->sp)
    j.sync(s);
  auto start = cpu.getInstructionCounter();
  j.x.touched = j.y.touched = false;
  j.x.readEsaiStatus = j.y.readEsaiStatus = false;
  bool idle = false;
  while (j.debt + cpu.getInstructionCounter() - start < budget) {
    if (r.pc.var >= 0x100000) {
      s->pc = r.pc.var;
      return SNOW_AOT_UNMAPPED;
    }
    auto before = cpu.getInstructionCounter();
    auto prev = r.pc.var;
    cpu.execJit();
    if (cpu.getJit().hasFailed() || cpu.getInstructionCounter() == before ||
        j.x.invalid || j.y.invalid || unimplemented) {
      j.unsupported = unimplemented;
      s->pc = prev;
      return SNOW_AOT_UNSUPPORTED;
    }
    // Match boot.c's ESAI wait exit, including the host drain at the end
    // of the slice. Only a taken single-instruction polling loop qualifies.
    if (prev == r.pc.var && (j.x.readEsaiStatus || j.y.readEsaiStatus) &&
        cpu.getInstructionCounter() - before == 1) {
      const auto op = SnowProgramWord(s, prev);
      const auto bit = op & 31u;
      // BRCLR/BRSET or JCLR/JSET qq, with S and the condition masked out.
      idle = (bit == 13 || bit == 6) &&
             ((op & 0xffc080u) == 0x048000u || (op & 0xffc080u) == 0x018080u);
    }
    if (j.x.touched || j.y.touched || r.sp.var < s->sp)
      break;
#ifdef STATE_DIFF
    // Keep the scheduler's real slice for idle accounting, but yield after
    // one JIT dispatch (a REP may retire more than one instruction).
    break;
#endif
  }
  unsigned used = unsigned(cpu.getInstructionCounter() - start) + j.debt;
  j.debt = used > budget ? used - budget : 0;
  s->instructions_left = !idle && used < budget ? budget - used : 0;
  s->pc = s->event_next_pc = r.pc.var;
  s->sr = cpu.getSR().var;
  s->sp = r.sp.var;
  s->sc = r.sc.var;
  for (int i = 0; i < 16; i++)
    s->stack[i] = r.ss[i].var;
  return idle ? SNOW_AOT_ESAI_WAIT : SNOW_AOT_INTERRUPT_CHECK;
}
Ref *createRef(const uint8_t *data) {
  VirusConfig config = {1, 44100, 441, 0, nullptr};
  auto p = std::make_unique<Ref>();
  p->v = VirusInit(&config);
  if (!p->v || VirusLoadParams(p->v, data, 512))
    return nullptr;
  p->attach();
  return p.release();
}
void closeRef(Ref *p) { delete p; }
int loadRef(Ref *p, const uint8_t *data, bool &restored) {
  // Older packages restore the original P bank from their boot snapshot.
  // A continuous load keeps the attached JIT memory and live registers.
  auto state = ref_state(p->v);
  auto attached = state->p_memory.words;
  int rc = VirusLoadParams(p->v, data, 512);
  restored = state->p_memory.words != attached;
  return rc;
}
int midiRef(Ref *p, const uint8_t *b, unsigned n) {
  return VirusProcessMidi(p->v, b, n);
}

int blockRef(Ref *p, float *l, float *r, unsigned n) {
  active = p;
  struct ResetActive {
    ~ResetActive() { active = nullptr; }
  } reset;
  unimplemented = 0;
  return RefProcess(p->v, l, r, n);
}
void dumpState(std::ostream &o, VirusInstance *a, Ref *ref) {
  auto dump = [&](const char *name, VirusInstance *v, Ref *j) {
    if (!v)
      return;
    auto s = ref_state(v);
    auto b = ref_bus(v);
    auto pc = j ? j->cpu.getPC().var : s->pc;
    o << name << " clock=" << std::dec << b->clock << " rx=" << b->host_rx_count
      << " pc=" << std::hex << pc;
    if (pc < 0x100000)
      o << " op="
        << (pc < 0x20000 ? s->p_memory.words[pc]
                         : s->memory[2].words[pc - 0x20000]);
    o << " sr=" << s->sr << " sp=" << s->sp << " mmio=" << s->mmio_address
      << " value=" << s->mmio_value;
    if (j)
      o << " jit_opcode=" << j->unsupported
        << " bad_io=" << (j->x.invalid | j->y.invalid)
        << " instructions=" << std::dec << j->cpu.getInstructionCounter()
        << std::hex;
    o << " A=" << (j ? j->cpu.regs().a.var : s->accumulators[0])
      << " B=" << (j ? j->cpu.regs().b.var : s->accumulators[1]) << "\nR/N/M";
    for (unsigned i = 0; i < 8; i++)
      o << " " << (j ? j->cpu.regs().r[i].var : s->registers[16 + i]) << "/"
        << (j ? j->cpu.regs().n[i].var : s->registers[24 + i]) << "/"
        << (j ? j->cpu.regs().m[i].var : s->modifiers[i]);
    o << "\nstack";
    for (auto x : s->stack)
      o << " " << x;
    o << "\nDMA src/dst/count/control";
    for (int i = 0; i < 6; i++)
      o << " " << b->dma_dsr[i] << "/" << b->dma_ddr[i] << "/" << b->dma_dco[i]
        << "/" << b->dma_dcr[i];
    o << std::dec << "\n";
  };
  dump("native", a, nullptr);
  if (ref)
    dump("asmjit", ref->v, ref);
}



