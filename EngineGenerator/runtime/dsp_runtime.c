#include "snow_aot.h"
#ifdef SNOW_DEBUG_TRACE
extern void SnowTraceStore(uint32_t writer, uint32_t address, uint32_t old, uint32_t value);
extern void SnowDebugMismatch(uint32_t pc, uint32_t actual, uint32_t compiled,
                       const char *path, const SnowAotState *s);
static inline void trace_store(uint32_t writer, uint32_t space, uint32_t addr, uint32_t *ptr, uint32_t val) {
    if ((space == 2 || addr >= 0x20000u) && *ptr != val)
        SnowTraceStore(writer, addr, *ptr, val);
    *ptr = val;
}
#define STORE trace_store
#else
#define STORE(writer, space, addr, ptr, val) (*(ptr) = (val))
#endif

uint32_t SnowEaAddress(SnowAotState *state, uint32_t ea, uint32_t *next_rn_out);
int SnowMemoryEa(SnowAotState *state, uint32_t ea, uint32_t space, uint32_t write, uint32_t reg);
static uint64_t scaled_accumulator(SnowAotState *state, uint32_t acc_index);

enum { WORD_MASK = 0xffffff, LOOP_FLAG = 0x8000, COMPATIBILITY = 0x2000 };

void SnowChargeRep(SnowAotState *state, uint32_t count) {
    uint32_t consumed = count < state->instructions_left ? count : state->instructions_left;
    state->instructions_left -= consumed;
    state->rep_cycles_left = count - consumed;
}

void SnowRepeatDiv(SnowAotState *state, unsigned acc, unsigned src, uint32_t count) {
    if (!count) return;
    // Align bit 55 with the host sign bit. A host-word wrap then implements
    // the DSP accumulator wrap, and only the final carry and CCR need stores.
    uint64_t value = state->accumulators[acc] << 8;
    const uint64_t divisor = (uint64_t)(int64_t)((int32_t)(state->registers[src] << 8) >> 8) << 32;
    uint64_t carry = (state->sr & 1u) << 8;
    unsigned overflow = 0, limit = 0;
    for (uint32_t step = 0; step < count; ++step) {
        const uint64_t shifted = (value << 1) | carry;
        const uint64_t adjustment = (value ^ divisor) >> 63 ? divisor : 0u - divisor;
        // DIV sets V on the shift alone, before adding/subtracting the divisor.
        overflow = (unsigned)((shifted ^ value) >> 63);
        value = shifted + adjustment;
        carry = (~value >> 63) << 8;
        limit |= overflow;
    }
    state->accumulators[acc] = value >> 8;
    state->sr = (state->sr & 0xfffffcu) | (uint32_t)(carry >> 8) | (overflow << 1) | (limit << 6);
}

uint32_t SnowBeginRun(SnowAotState *state, uint32_t budget) {
    state->instructions_left = budget;
    if (state->rep_cycles_left) SnowChargeRep(state, state->rep_cycles_left);
    return state->instructions_left;
}

int SnowCallPush(SnowAotState *state, uint32_t return_pc) {
    uint32_t top = state->sp & 15;
    if (top == 15 || state->sc >= 23) return -1;
    state->stack[top + 1] = ((uint64_t)return_pc << 24) | (state->sr & WORD_MASK);
    ++state->sp;
    ++state->sc;
    return 0;
}

uint32_t SnowCallPop(SnowAotState *state) {
    uint32_t top = state->sp & 15;
    if (!top || !state->sc) return UINT32_MAX;
    --state->sp;
    --state->sc;
    return (uint32_t)(state->stack[top] >> 24);
}

int SnowInterruptPush(SnowAotState *state, uint32_t target, unsigned mask) {
    if (SnowCallPush(state, state->pc)) return 0;
    state->sr = (state->sr & ~(LOOP_FLAG | 0xc00u | 0x300u)) | (mask << 8);
    state->pc = target;
    return 1;
}

uint32_t SnowInterruptPop(SnowAotState *state) {
    uint32_t top = state->sp & 15;
    uint32_t pc = SnowCallPop(state);
    if (pc != UINT32_MAX) state->sr = (uint32_t)state->stack[top] & WORD_MASK;
    return pc;
}

int SnowDoBegin(SnowAotState *state, uint32_t count, uint32_t first, uint32_t last) {
    if (!(count &= WORD_MASK)) {
        if (!(state->sr & COMPATIBILITY)) return 0;
        count = 65536;
    }
    uint32_t top = state->sp & 15;
    if (top > 13 || state->sc > 21) return -1;
    state->stack[top + 1] = ((uint64_t)(state->la & WORD_MASK) << 24) | (state->lc & WORD_MASK);
    state->stack[top + 2] = ((uint64_t)first << 24) | (state->sr & WORD_MASK);
    state->sp += 2;
    state->sc += 2;
    state->la = last;
    state->lc = count;
    state->sr |= LOOP_FLAG;
    return 1;
}

int SnowEndDo(SnowAotState *state) {
    uint32_t top = state->sp & 15;
    if (!(state->sr & LOOP_FLAG) || top < 2 || state->sc < 2) return -1;
    state->sr = (state->sr & ~LOOP_FLAG) | ((uint32_t)state->stack[top] & LOOP_FLAG);
    state->sp -= 2;
    state->sc -= 2;
    state->lc = (uint32_t)state->stack[top - 1] & WORD_MASK;
    state->la = (uint32_t)(state->stack[top - 1] >> 24);
    return 0;
}

uint32_t SnowDoBoundary(SnowAotState *state, uint32_t last) {
    const uint32_t next = (last + 1) & WORD_MASK;
    if (!(state->sr & LOOP_FLAG) || state->la != last) return next;
    uint32_t top = state->sp & 15;
    if (top < 2 || state->sc < 2 || !state->lc) return UINT32_MAX;
    if (state->lc > 1) {
        --state->lc;
        return (uint32_t)(state->stack[top] >> 24);
    }
    state->sr = (state->sr & ~LOOP_FLAG) | ((uint32_t)state->stack[top] & LOOP_FLAG);
    state->sp -= 2;
    state->sc -= 2;
    state->lc = (uint32_t)state->stack[top - 1] & WORD_MASK;
    state->la = (uint32_t)(state->stack[top - 1] >> 24);
    return next;
}

/* One statically selected memory operation. The caller checks for decoded-code
 * overlap before invoking this helper. */
int SnowStoreAccumulatorPostincrement(SnowAotState *state, uint32_t address_reg,
                                      uint32_t accumulator, uint32_t space) {
    return SnowMemoryEa(state, 0x18 | address_reg, space, 1, 14 + accumulator);
}


uint32_t SnowControlRead(SnowAotState *state, uint32_t control) {
    if (control < 8) return state->modifiers[control] & WORD_MASK;
    switch (control) {
    case 0x19: return state->sr & WORD_MASK;
    case 0x1a: return state->omr & WORD_MASK;
    case 0x1b: return state->sp & WORD_MASK;
    case 0x1c: {
        uint32_t v = SnowCallPop(state);
        return v == UINT32_MAX ? 0 : (v & WORD_MASK);
    }
    case 0x1d: return (uint32_t)(state->stack[state->sp & 15] & WORD_MASK);
    case 0x1e: return state->la & WORD_MASK;
    case 0x1f: return state->lc & WORD_MASK;
    default: return 0;
    }
}

void SnowControlWrite(SnowAotState *state, uint32_t control, uint32_t value) {
    value &= WORD_MASK;
    if (control < 8) { state->modifiers[control] = value; return; }
    switch (control) {
    case 0x19: state->sr = value; break;
    case 0x1a: state->omr = value; break;
    case 0x1b: state->sp = value & 0x3f; state->sc = value & 0x1f; break;
    case 0x1c: {
        uint32_t top = (state->sp & 15) + 1;
        if (top > 15 || state->sc >= 23) break;
        state->stack[top] = ((uint64_t)value << 24) | (state->stack[top] & WORD_MASK);
        ++state->sp;
        ++state->sc;
        break;
    }
    case 0x1d:
        state->stack[state->sp & 15] = (state->stack[state->sp & 15] & ~((uint64_t)WORD_MASK)) | value;
        break;
    case 0x1e: state->la = value; break;
    case 0x1f: state->lc = value; break;
    }
}

static uint32_t displaced_address(uint32_t base, uint32_t modifier, int32_t delta) {
    uint32_t updated = (base + (uint32_t)delta) & WORD_MASK;
    if (!delta || modifier == WORD_MASK) return updated;
    if (!modifier || modifier > 0x7fff) return UINT32_MAX;
    const uint32_t mask = UINT32_MAX >> __builtin_clz(modifier);
    if (!((uint32_t)delta & mask)) return updated;
    uint32_t lower = base & ~mask;
    uint32_t next = base + (uint32_t)delta;
    if (next < lower) next += modifier + 1;
    if (next > lower + modifier) next -= modifier + 1;
    return next & WORD_MASK;
}

uint32_t SnowDisplacedAddress(SnowAotState *state, uint32_t address_reg, int32_t displacement) {
    uint32_t base = state->registers[16 + address_reg] & WORD_MASK;
    uint32_t modifier = state->modifiers[address_reg] & WORD_MASK;
    if (state->sr & (COMPATIBILITY | 0x20000)) return UINT32_MAX;
    return displaced_address(base, modifier, displacement);
}

static inline __attribute__((always_inline)) uint32_t *find_data_cell(
    SnowAotState *state, uint32_t space, uint32_t address) {
    uint32_t *result = 0;
#ifdef SNOW_FIXED_ABI_MEMORY
    /* VirusInit owns these complete banks for the lifetime of the engine. */
    if (address < 0x020000)
        return (space == 2 ? state->p_memory.words : state->memory[space].words) + address;
    if (address < 0x100000)
        return state->memory[2].words + (address - 0x020000);
#endif
    if (address >= 0x100000) {
        uint32_t index = address >= 0xfc0000 ? 0x1000 + address - 0xfc0000 : address - state->extra_x_base;
        SnowAotMemory *view = &state->extra_x_memory;
        /* The high external bank at extra_x_base is shared by the X and Y
         * buses, matching the bridged external memory of the DSP56367. */
        result = space <= 1 && address < 0xffff80 && (address >= 0xfc0000 || index < 0x1000) && view->words && index < view->count ? &view->words[index] : 0;
    } else if (address >= 0x020000) {
        uint32_t index = address - 0x020000;
        result = state->memory[2].words && index < state->memory[2].count ? &state->memory[2].words[index] : 0;
    } else {
        SnowAotMemory *view = (space == 2) ? &state->p_memory : &state->memory[space];
        result = view->words && address < view->count ? &view->words[address] : 0;
    }
    return result;
}

static uint32_t *data_cell(SnowAotState *state, uint32_t space, uint32_t address) {
    uint32_t *result = find_data_cell(state, space, address);
    if (!result) {
        /* Diagnostic only: report the failing access through the scratch fields. */
        state->mmio_address = address;
        state->mmio_value = space & 3;
    }
    return result;
}

uint32_t *SnowDataEaCell(SnowAotState *state, uint32_t ea, uint32_t space, uint32_t *next_rn) {
    return data_cell(state, space, SnowEaAddress(state, ea, next_rn));
}

int SnowDmaCopy(SnowAotState *state, uint32_t src_space, uint32_t src, uint32_t dst_space,
                uint32_t dst, uint32_t count, uint32_t mode) {
    if (src_space > 2 || dst_space > 2 || !count) return 0;
    if (mode > 2 || src >= 0x100000 || dst >= 0x100000 ||
        (mode != 0 && count > 0x100000 - src) ||
        (mode != 2 && count > 0x100000 - dst)) return 0;
    for (uint32_t i = 0; i < count; ++i) {
        uint32_t s = mode == 0 ? src : src + i;
        uint32_t d = mode == 2 ? dst : dst + i;
        uint32_t *sp = data_cell(state, src_space, s);
        uint32_t *dp = data_cell(state, dst_space, d);
        if (!sp || !dp) return 0;
        STORE(UINT32_MAX, dst_space, d, dp, *sp & WORD_MASK);
        if (state->program && (dst_space == 2 || d >= 0x20000))
            state->program[d] = SnowDecodeWord(*dp);
    }
    return 1;
}

uint32_t SnowProgramWord(SnowAotState *state, uint32_t address) {
    uint32_t *cell = data_cell(state, 2, address);
    return cell ? *cell & WORD_MASK : UINT32_MAX;
}

int SnowCodeWriteProtected(SnowAotState *state, uint32_t address) {
    return address == UINT32_MAX || state->protect_code_writes;
}

int SnowVerifyInstruction(SnowAotState *state, uint32_t address, uint32_t opcode, uint32_t extension) {
    uint32_t actual = SnowProgramWord(state, address);
    if (actual == opcode) {
        if (extension == UINT32_MAX) return 1;
        actual = SnowProgramWord(state, ++address);
        if (actual == extension) return 1;
        opcode = extension;
    }
#ifdef SNOW_DEBUG_TRACE
    SnowDebugMismatch(address, actual, opcode, "fetch", state);
#endif
    return 0;
}

int SnowModifierMemory(SnowAotState *state, uint32_t address, uint32_t space,
                       uint32_t write, uint32_t reg) {
    uint32_t *cell = data_cell(state, space, address);
    if (!cell) return SNOW_AOT_UNMAPPED;
    uint32_t ctrl = reg >= 32 ? reg - 32 : reg;
    if (write) STORE(state->pc, space, address, cell, SnowControlRead(state, ctrl));
    else SnowControlWrite(state, ctrl, *cell);
    return SNOW_AOT_BUDGET;
}

int SnowStoreAccumulator(SnowAotState *state, uint32_t address,
                         uint32_t space, uint32_t accumulator) {
    if (space > 1 || accumulator > 1 ||
        (state->sr & (COMPATIBILITY | 0x20000))) return SNOW_AOT_UNSUPPORTED;
    uint32_t *cell = data_cell(state, space, address);
    if (!cell) return SNOW_AOT_UNMAPPED;
    uint32_t shifted = (uint32_t)(scaled_accumulator(state, accumulator) >> 24);
    uint32_t result = shifted & WORD_MASK;
    uint32_t expected = result & 0x800000 ? 0xff000000 : 0;
    if ((shifted & 0xff000000) != expected) {
        result = shifted & 0x80000000 ? 0x800000 : 0x7fffff;
        state->sr |= 0x40;
    }
    STORE(state->pc, space, address, cell, result);
    return SNOW_AOT_BUDGET;
}

int SnowLoadDisplaced(SnowAotState *state, uint32_t address_reg, int32_t displacement,
                     uint32_t space, uint32_t destination) {
    uint32_t address = SnowDisplacedAddress(state, address_reg, displacement);
    if (address == UINT32_MAX) return SNOW_AOT_UNSUPPORTED;
    uint32_t *cell = data_cell(state, space, address);
    if (!cell) return SNOW_AOT_UNMAPPED;
    uint32_t value = *cell & WORD_MASK;
    if (destination >= 32 && destination < 40) {
        state->modifiers[destination & 7] = value;
    } else if (destination >= 8 && destination <= 13) {
        uint32_t acc = destination & 1;
        if (destination < 10) {
            state->accumulators[acc] = (state->accumulators[acc] & UINT64_C(0x00ffffffff000000)) | value;
        } else if (destination < 12) {
            state->accumulators[acc] = (state->accumulators[acc] & UINT64_C(0x0000ffffffffffff)) |
                ((uint64_t)(value & 0xff) << 48);
        } else {
            state->accumulators[acc] = (state->accumulators[acc] & UINT64_C(0x00ff000000ffffff)) |
                ((uint64_t)value << 24);
        }
    } else if (destination == 14 || destination == 15) {
        uint64_t extended = value & 0x800000 ? value | UINT64_C(0xff000000) : value;
        state->accumulators[destination & 1] = extended << 24;
    } else if (destination >= 4 && destination < 32) {
        state->registers[destination] = value;
    } else {
        return SNOW_AOT_UNSUPPORTED;
    }
    return SNOW_AOT_BUDGET;
}

static uint32_t saturate_acc_24(SnowAotState *state, uint32_t acc_index);
static uint64_t scaled_accumulator(SnowAotState *state, uint32_t acc_index);

int SnowStoreDisplacedWord(SnowAotState *state, uint32_t address,
                          uint32_t space, uint32_t source) {
    uint32_t *cell = data_cell(state, space, address);
    if (!cell) return SNOW_AOT_UNMAPPED;
    uint32_t value;
    if (source >= 32 && source < 40) {
        value = state->modifiers[source & 7] & WORD_MASK;
    } else if (source >= 8 && source <= 13) {
        uint32_t acc = source & 1;
        if (source < 10) value = (uint32_t)(state->accumulators[acc] & WORD_MASK);
        else if (source < 12) {
            int8_t ext = (int8_t)((state->accumulators[acc] >> 48) & 0xff);
            value = (uint32_t)(int32_t)ext & WORD_MASK;
        } else value = (uint32_t)((state->accumulators[acc] >> 24) & WORD_MASK);
    } else if (source == 14 || source == 15) {
        if (state->sr & (COMPATIBILITY | 0x20000)) return SNOW_AOT_UNSUPPORTED;
        value = saturate_acc_24(state, source & 1);
    } else if (source >= 4 && source < 32) {
        value = state->registers[source] & WORD_MASK;
    } else {
        return SNOW_AOT_UNSUPPORTED;
    }
    STORE(state->pc, space, address, cell, value);
    return SNOW_AOT_BUDGET;
}


static uint64_t scaled_accumulator(SnowAotState *state, uint32_t acc_index) {
    uint64_t raw = state->accumulators[acc_index] & UINT64_C(0x00ffffffffffffff);
    if (state->sr & 0x800) {
        /* S1: scale up on accumulator transfers. */
        raw = (raw << 1) & UINT64_C(0x00ffffffffffffff);
    } else if (state->sr & 0x400) {
        /* S0: scale down on accumulator transfers. */
        int64_t signed_value = ((int64_t)(raw << 8)) >> 8;
        raw = (uint64_t)(signed_value >> 1) & UINT64_C(0x00ffffffffffffff);
    }
    return raw;
}

static uint32_t saturate_acc_24(SnowAotState *state, uint32_t acc_index) {
    uint64_t raw = scaled_accumulator(state, acc_index);
    int64_t wide = ((int64_t)(raw << 8)) >> 8;
    int64_t shifted = wide >> 24;
    if (shifted > 0x7fffff) {
        state->sr |= 0x40;
        return 0x7fffff;
    }
    if (shifted < -0x800000) {
        state->sr |= 0x40;
        return 0x800000;
    }
    return (uint32_t)shifted & WORD_MASK;
}

static uint32_t read_reg5(SnowAotState *state, uint32_t code) {
    if (code >= 8 && code <= 13) {
        uint32_t acc = code & 1;
        if (code < 10) return (uint32_t)(state->accumulators[acc] & WORD_MASK);
        if (code < 12) {
            int8_t ext = (int8_t)((state->accumulators[acc] >> 48) & 0xff);
            return (uint32_t)(int32_t)ext & WORD_MASK;
        }
        return (uint32_t)((state->accumulators[acc] >> 24) & WORD_MASK);
    }
    if (code == 14 || code == 15) return saturate_acc_24(state, code & 1);
    return state->registers[code] & WORD_MASK;
}

static void write_reg5(SnowAotState *state, uint32_t code, uint32_t value) {
    value &= WORD_MASK;
    if (code >= 8 && code <= 13) {
        uint32_t acc = code & 1;
        if (code < 10) {
            state->accumulators[acc] = (state->accumulators[acc] & UINT64_C(0x00ffffffff000000)) | value;
        } else if (code < 12) {
            state->accumulators[acc] = (state->accumulators[acc] & UINT64_C(0x0000ffffffffffff)) |
                ((uint64_t)(value & 0xff) << 48);
        } else {
            state->accumulators[acc] = (state->accumulators[acc] & UINT64_C(0x00ff000000ffffff)) |
                ((uint64_t)value << 24);
        }
        return;
    }
    if (code == 14 || code == 15) {
        uint64_t extended = (value & 0x800000) ? (value | UINT64_C(0xff000000)) : value;
        state->accumulators[code & 1] = extended << 24;
        return;
    }
    state->registers[code] = value;
}

int SnowReadMoveSource(SnowAotState *state, uint32_t src, uint32_t dst, uint64_t *out) {
    if (src < 4 || src >= 32 || dst < 4 || dst >= 32) return SNOW_AOT_UNSUPPORTED;
    if ((src == 14 || src == 15) && (state->sr & (COMPATIBILITY | 0x20000))) {
        return SNOW_AOT_UNSUPPORTED;
    }
    *out = (uint64_t)read_reg5(state, src);
    return SNOW_AOT_BUDGET;
}

int SnowWriteMoveDest(SnowAotState *state, uint32_t src, uint32_t dst, uint64_t value) {
    if (src < 4 || src >= 32 || dst < 4 || dst >= 32) return SNOW_AOT_UNSUPPORTED;
    write_reg5(state, dst, (uint32_t)value);
    return SNOW_AOT_BUDGET;
}

int SnowMoveRegToReg(SnowAotState *state, uint32_t src, uint32_t dst) {
    uint64_t value;
    int result = SnowReadMoveSource(state, src, dst, &value);
    return result == SNOW_AOT_BUDGET ? SnowWriteMoveDest(state, src, dst, value) : result;
}

void SnowRotateAccumulator(SnowAotState *state, uint32_t accumulator, uint32_t left) {
    uint64_t old = state->accumulators[accumulator];
    uint32_t middle = (uint32_t)(old >> 24) & WORD_MASK;
    uint32_t carry = state->sr & 1;
    uint32_t rotated = left ? ((middle << 1) | carry) & WORD_MASK : (middle >> 1) | (carry << 23);
    state->accumulators[accumulator] = (old & UINT64_C(0x00ff000000ffffff)) | ((uint64_t)rotated << 24);
    state->sr = (state->sr & ~15u) | (left ? middle >> 23 : middle & 1) |
        (rotated ? 0 : 4u) | ((rotated >> 20) & 8u);
}

static inline __attribute__((always_inline)) uint32_t ea_from_values(
    uint32_t ea, uint32_t base, uint32_t index, uint32_t modifier, uint32_t *next_rn_out) {
    uint32_t mode = (ea >> 3) & 7;
    base &= WORD_MASK;
    if (mode == 4) {
        if (next_rn_out) *next_rn_out = base;
        return base;
    }
    modifier &= WORD_MASK;

    int32_t delta = 0;
    if (mode == 0) delta = -((int32_t)(index << 8) >> 8);
    else if (mode == 1 || mode == 5) delta = (int32_t)(index << 8) >> 8;
    else if (mode == 2 || mode == 7) delta = -1;
    else if (mode == 3) delta = 1;
    else return UINT32_MAX;

    uint32_t updated;
    if (!modifier && mode <= 1) {
        uint32_t rev = __builtin_bitreverse32(base);
        uint32_t step = __builtin_bitreverse32(index & WORD_MASK);
        updated = __builtin_bitreverse32(mode ? rev + step : rev - step);
    } else updated = displaced_address(base, modifier, delta);
    if (updated == UINT32_MAX) return UINT32_MAX;
    if (mode == 5) {
        if (next_rn_out) *next_rn_out = base;
        return updated;
    }
    if (next_rn_out) *next_rn_out = updated;
    return mode == 7 ? updated : base;
}

uint32_t SnowEaAddress(SnowAotState *state, uint32_t ea, uint32_t *next_rn_out) {
    if (state->sr & (COMPATIBILITY | 0x20000)) return UINT32_MAX;
    const uint32_t rn = ea & 7u;
    return ea_from_values(ea, state->registers[16 + rn], state->registers[24 + rn],
        state->modifiers[rn], next_rn_out);
}

uint32_t SnowLuaAddress(SnowAotState *state, uint32_t ea) {
    uint32_t next_rn = 0;
    uint32_t address = SnowEaAddress(state, ea, &next_rn);
    if (address == UINT32_MAX) return UINT32_MAX;
    return next_rn;
}

int SnowMemoryAbs(SnowAotState *state, uint32_t address, uint32_t space, uint32_t write, uint32_t reg) {
    /* Dynamic effective-address accesses into the peripheral window are
     * forwarded to the host port model instead of the data memories. */
    if (space <= 1 &&
        ((address >= 0xffff80u && address <= 0xffffffu) ||
         (address >= 0x1ffff80u && address <= 0x1ffffffu)) &&
        state->peripheral_read && state->peripheral_write) {
        if (write) {
            uint32_t value;
            if (reg == 14 || reg == 15) {
                if (state->sr & (COMPATIBILITY | 0x20000)) return SNOW_AOT_UNSUPPORTED;
                value = saturate_acc_24(state, reg & 1);
            } else if (reg >= 8 && reg <= 13) {
                value = read_reg5(state, reg);
            } else if (reg >= 4 && reg < 32) {
                value = state->registers[reg] & WORD_MASK;
            } else {
                return SNOW_AOT_UNSUPPORTED;
            }
            if (!state->peripheral_write(state, address, value)) return SNOW_AOT_UNSUPPORTED;
        } else {
            uint32_t value;
            if (!state->peripheral_read(state, address, &value)) return SNOW_AOT_UNSUPPORTED;
            if (reg >= 4 && reg < 32) write_reg5(state, reg, value & WORD_MASK);
            else return SNOW_AOT_UNSUPPORTED;
        }
        return SNOW_AOT_BUDGET;
    }
    uint32_t *cell = data_cell(state, space, address);
    if (!cell) return SNOW_AOT_UNMAPPED;
    if (write) {
        uint32_t value;
        if (reg >= 32 && reg < 64) {
            value = SnowControlRead(state, reg - 32);
        } else if (reg == 14 || reg == 15) {
            if (state->sr & (COMPATIBILITY | 0x20000)) return SNOW_AOT_UNSUPPORTED;
            value = saturate_acc_24(state, reg & 1);
        } else if (reg >= 8 && reg <= 13) {
            value = read_reg5(state, reg);
        } else if (reg >= 4 && reg < 32) {
            value = state->registers[reg] & WORD_MASK;
        } else {
            return SNOW_AOT_UNSUPPORTED;
        }
        STORE(state->pc, space, address, cell, value);
        if (space == 2 && state->program && address < SNOW_PROGRAM_SIZE)
            state->program[address] = SnowDecodeWord(value);
    } else {
        uint32_t value = *cell & WORD_MASK;
        if (reg >= 32 && reg < 64) {
            SnowControlWrite(state, reg - 32, value);
        } else if (reg >= 4 && reg < 32) {
            write_reg5(state, reg, value);
        } else {
            return SNOW_AOT_UNSUPPORTED;
        }
    }
    return SNOW_AOT_BUDGET;
}

int SnowMemoryEa(SnowAotState *state, uint32_t ea, uint32_t space, uint32_t write, uint32_t reg) {
    uint32_t next_rn = 0;
    uint32_t address = SnowEaAddress(state, ea, &next_rn);
    if (address == UINT32_MAX) return SNOW_AOT_UNSUPPORTED;
    int st = SnowMemoryAbs(state, address, space, write, reg);
    if (st != SNOW_AOT_BUDGET) return st;
    if (write || reg != 16u + (ea & 7u)) state->registers[16 + (ea & 7)] = next_rn;
    return SNOW_AOT_BUDGET;
}

static inline __attribute__((always_inline)) int transfer_long(
    SnowAotState *state, uint32_t *xcell, uint32_t *ycell, uint32_t write, uint32_t lll) {
    if (write) {
        uint32_t xval = 0, yval = 0;
        switch (lll) {
        case 0:
            xval = (uint32_t)((state->accumulators[0] >> 24) & WORD_MASK);
            yval = (uint32_t)(state->accumulators[0] & WORD_MASK);
            break;
        case 1:
            xval = (uint32_t)((state->accumulators[1] >> 24) & WORD_MASK);
            yval = (uint32_t)(state->accumulators[1] & WORD_MASK);
            break;
        case 2:
            xval = state->registers[5] & WORD_MASK;
            yval = state->registers[4] & WORD_MASK;
            break;
        case 3:
            xval = state->registers[7] & WORD_MASK;
            yval = state->registers[6] & WORD_MASK;
            break;
        case 4:
            xval = (uint32_t)(state->accumulators[0] >> 24);
            yval = (uint32_t)(state->accumulators[0] & WORD_MASK);
            break;
        case 5:
            xval = (uint32_t)(state->accumulators[1] >> 24);
            yval = (uint32_t)(state->accumulators[1] & WORD_MASK);
            break;
        case 6:
            xval = saturate_acc_24(state, 0);
            yval = saturate_acc_24(state, 1);
            break;
        case 7:
            xval = saturate_acc_24(state, 1);
            yval = saturate_acc_24(state, 0);
            break;
        default:
            return SNOW_AOT_UNSUPPORTED;
        }
        *xcell = xval & WORD_MASK;
        *ycell = yval & WORD_MASK;
        return 0;
    } else {
        uint32_t xval = *xcell & WORD_MASK;
        uint32_t yval = *ycell & WORD_MASK;
        switch (lll) {
        case 0:
            state->accumulators[0] = (state->accumulators[0] & UINT64_C(0x00ff000000000000)) |
                ((uint64_t)xval << 24) | (uint64_t)yval;
            break;
        case 1:
            state->accumulators[1] = (state->accumulators[1] & UINT64_C(0x00ff000000000000)) |
                ((uint64_t)xval << 24) | (uint64_t)yval;
            break;
        case 2:
            state->registers[5] = xval;
            state->registers[4] = yval;
            break;
        case 3:
            state->registers[7] = xval;
            state->registers[6] = yval;
            break;
        case 4: {
            uint64_t sext_top = (xval & 0x800000u) ? UINT64_C(0x00ff000000000000) : 0;
            state->accumulators[0] = sext_top | ((uint64_t)xval << 24) | (uint64_t)yval;
            break;
        }
        case 5: {
            uint64_t sext_top = (xval & 0x800000u) ? UINT64_C(0x00ff000000000000) : 0;
            state->accumulators[1] = sext_top | ((uint64_t)xval << 24) | (uint64_t)yval;
            break;
        }
        case 6: {
            uint64_t s0 = (xval & 0x800000u) ? UINT64_C(0x00ff000000000000) : 0;
            uint64_t s1 = (yval & 0x800000u) ? UINT64_C(0x00ff000000000000) : 0;
            state->accumulators[0] = s0 | ((uint64_t)xval << 24);
            state->accumulators[1] = s1 | ((uint64_t)yval << 24);
            break;
        }
        case 7: {
            uint64_t s1 = (xval & 0x800000u) ? UINT64_C(0x00ff000000000000) : 0;
            uint64_t s0 = (yval & 0x800000u) ? UINT64_C(0x00ff000000000000) : 0;
            state->accumulators[1] = s1 | ((uint64_t)xval << 24);
            state->accumulators[0] = s0 | ((uint64_t)yval << 24);
            break;
        }
        default:
            return SNOW_AOT_UNSUPPORTED;
        }
        return 0;
    }
}

int SnowMemoryLong(SnowAotState *state, uint32_t ea_or_addr, uint32_t is_ea,
                   uint32_t write, uint32_t lll) {
    if (state->sr & (COMPATIBILITY | 0x20000u)) return SNOW_AOT_UNSUPPORTED;
    uint32_t next_rn = 0;
    uint32_t reg = ea_or_addr & 7u;
    uint32_t addr = is_ea ? SnowEaAddress(state, ea_or_addr, &next_rn) : (ea_or_addr & WORD_MASK);
    if (addr == UINT32_MAX) return SNOW_AOT_UNSUPPORTED;
    uint32_t *xcell = data_cell(state, 0, addr);
    uint32_t *ycell = data_cell(state, 1, addr);
    if (!xcell || !ycell) return SNOW_AOT_UNMAPPED;
    if (is_ea && (ea_or_addr >> 3) != 5u) state->registers[16u + reg] = next_rn;
    return transfer_long(state, xcell, ycell, write, lll);
}
