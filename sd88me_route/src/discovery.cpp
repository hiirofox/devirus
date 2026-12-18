// Snow adaptation of sd88me's gm_probe discovery, GPL-3.0.
#include "route_tools.h"
#include "dsp56kEmu/dsp.h"
#include "dsp56kEmu/opcodeanalysis.h"
#include "dsp56kEmu/opcodecycles.h"

#include <fstream>
#include <map>
#include <vector>

using namespace dsp56k;

namespace {
struct Version {
    uint64_t count = 0;
    TWord a = 0, b = 0, length = 0;
};
struct Entry : Version {
    bool leader = false, loopEnd = false;
};
struct Write {
    uint64_t pCount = 0, aliasCount = 0;
    TWord oldWord = 0, newWord = 0, writer = 0;
};
std::vector<Entry> entries;
std::map<TWord, std::vector<Version>> alternatives;
std::map<TWord, Write> writes;
TWord expected;

Opcodes& opcodes() {
    static Opcodes table;
    return table;
}

void collect(DSP *dsp, TWord pc) {
    if (pc >= entries.size()) return;
    auto& e = entries[pc];
    TWord a, b;
    dsp->memory().getOpcode(pc, a, b);
    auto newVersion = [&]() {
        Instruction alu = Nop, move = Invalid;
        if (a) opcodes().getInstructionTypes(a, alu, move);
        const auto length = std::max<TWord>(1, Opcodes::getOpcodeLength(a, alu, move));
        return Version{1, a, length == 2 ? b : 0, length};
    };
    auto matches = [&](const Version& v) { return a == v.a && (v.length == 1 || b == v.b); };
    TWord length;
    if (!e.count) {
        static_cast<Version&>(e) = newVersion();
        length = e.length;
    } else if (matches(e)) {
        ++e.count;
        length = e.length;
    } else {
        auto& versions = alternatives[pc];
        auto it = std::find_if(versions.begin(), versions.end(), matches);
        if (it == versions.end()) {
            versions.push_back(newVersion());
            length = versions.back().length;
        } else {
            ++it->count;
            length = it->length;
        }
    }
    if (pc != expected) e.leader = true;
    expected = pc + length;
    const auto la = dsp->regs().la.toWord();
    if ((dsp->regs().sr.var & SR_LF) && la < entries.size()) entries[la].loopEnd = true;
}

void collectWrite(DSP* dsp, TWord address, TWord word, bool direct) {
    // Shared SRAM stores also include sample buffers. Record aliases after an
    // address has been fetched, including the extension word of a fetched op.
    if (address >= entries.size()) return;
    if (!direct && !entries[address].count &&
        (!address || entries[address - 1].length != 2)) return;
    const auto old = dsp->memory().get(MemArea_P, address);
    if (old == word) return;
    auto& write = writes[address];
    ++(direct ? write.pCount : write.aliasCount);
    write.oldWord = old;
    write.newWord = word;
    write.writer = dsp->getPC().toWord(); // next fetch; not used to infer the destination
}

bool poll(Instruction i) {
    return i == Jset_pp || i == Jclr_pp || i == Jset_qq || i == Jclr_qq ||
           i == Brset_pp || i == Brclr_pp || i == Brset_qq || i == Brclr_qq;
}
}

void routeStartDiscovery() {
    entries.assign(0x100000, {});
    alternatives.clear();
    writes.clear();
    expected = 0xffffffff;
    DSP::s_recompTraceHook = collect;
    DSP::s_routeWriteHook = collectWrite;
}

bool routeWriteDiscovery(const char *tracePath, const char *symbolPath) {
    DSP::s_recompTraceHook = nullptr;
    DSP::s_routeWriteHook = nullptr;
    std::ofstream trace(tracePath), symbols(symbolPath);
    const auto emit = [&](char record, TWord pc, const Version& e) {
        Instruction ia = Nop, ib = Invalid;
        if (e.a) opcodes().getInstructionTypes(e.a, ia, ib);
        const bool conditional = ia == Ifcc || ia == Ifcc_U || ib == Ifcc || ib == Ifcc_U;
        const bool parallel = ia != Invalid && ib != Invalid && ib != Move_Nop && !conditional;
        const auto single = ia == Invalid ? ib : ia;
        const auto flags = Opcodes::getFlags(ia, ib);
        RegisterMask written = RegisterMask::None, read = RegisterMask::None;
        Opcodes::getRegisters(written, read, e.a, ia, ib);
        constexpr auto ctrl = RegisterMask::PC | RegisterMask::LA | RegisterMask::LC | RegisterMask::SSH |
                              RegisterMask::SSL | RegisterMask::SP | RegisterMask::SC | RegisterMask::EP |
                              RegisterMask::SZ | RegisterMask::EMR | RegisterMask::MR | RegisterMask::OMR;
        const unsigned op = parallel ? 0 : DSP::routeHandler(single, e.a);
        const unsigned move = parallel ? DSP::routeHandler(ib, e.a) : 0;
        const unsigned alu = parallel ? DSP::routeHandler(ia, e.a) : 0;
        int kind = 0;
        if ((parallel ? !move || !alu : !op) ||
            (flags & (OpFlagLoop | OpFlagRepDynamic | OpFlagRepImmediate)) ||
            ia == Wait || ia == Ifcc || ia == Ifcc_U || ib == Ifcc || ib == Ifcc_U || poll(ia) || poll(ib))
            kind = 2;
        else if ((flags & (OpFlagBranch | OpFlagPopPC)) || (written & ctrl) != RegisterMask::None)
            kind = 1;

        RegisterMask mw = RegisterMask::None, mr = RegisterMask::None;
        RegisterMask aw = RegisterMask::None, ar = RegisterMask::None;
        if (parallel) {
            Opcodes::getRegisters(mw, mr, e.a, ib, Invalid);
            Opcodes::getRegisters(aw, ar, e.a, ia, Invalid);
        }
        const auto touches = [](RegisterMask m, RegisterMask reg) { return (m & reg) != RegisterMask::None; };
        const bool moveAB = (touches(aw, RegisterMask::A) && touches(mw | mr, RegisterMask::A)) ||
                            (touches(aw, RegisterMask::B) && touches(mw | mr, RegisterMask::B));
        const unsigned ccr = touches(read, RegisterMask::CCR) |
                             ((touches(written, RegisterMask::CCR) || (flags & OpFlagCCR)) << 1) |
                             (((flags & OpFlagCondition) != 0) << 2);
        const auto cycle = e.a ? calcCycles(ia, ib, pc, e.a, 0, 1) : 1;
        trace << record << ' ' << std::hex << pc << ' ' << e.a << ' ' << e.b << ' ' << std::dec
              << e.length << ' ' << kind << ' ' << parallel << ' ' << std::hex << op << ' '
              << move << ' ' << alu << ' ' << std::dec << e.count << ' ' << moveAB << ' '
              << touches(read, RegisterMask::PC) << ' ' << ccr << ' ' << std::hex
              << uint64_t(mr) << ' ' << uint64_t(mw) << ' ' << uint64_t(ar) << ' ' << uint64_t(aw)
              << ' ' << std::dec << cycle << '\n';
    };
    for (TWord pc = 0; pc < entries.size(); ++pc) {
        const auto& e = entries[pc];
        if (e.leader) trace << "E " << std::hex << pc << '\n';
        if (e.loopEnd) trace << "L " << std::hex << pc << '\n';
        if (!e.count) continue;
        emit('I', pc, e);
        const auto found = alternatives.find(pc);
        if (found != alternatives.end())
            for (const auto& variant : found->second) emit('V', pc, variant);
    }
    for (const auto& [address, write] : writes)
        trace << "W " << std::hex << address << ' ' << write.writer << ' ' << write.oldWord << ' '
              << write.newWord << ' ' << std::dec << write.pCount << ' ' << write.aliasCount << '\n';
    DSP::routeWriteSymbols(symbols);
    trace.close();
    symbols.close();
    return trace.good() && symbols.good();
}
