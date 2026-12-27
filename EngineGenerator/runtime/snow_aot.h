#ifndef SNOW_AOT_H
#define SNOW_AOT_H

#include <stdint.h>
#include "snow_smc.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SnowAotMemory {
    uint32_t *words;
    uint32_t count;
} SnowAotMemory;

typedef struct SnowAotState {
    uint32_t pc;
    uint32_t registers[32]; /* DSP short MOVE register encoding indexes */
    uint32_t mmio_address;   /* Low 24 bits word address, bit 24 selects Y */
    uint32_t mmio_value;
    uint32_t sr;             /* Input CCR in bits 7..0 for conditional branches */
    uint32_t omr;
    uint32_t modifiers[8];
    SnowAotMemory memory[3]; /* Internal X, internal Y, external P/X/Y from $020000 */
    uint64_t accumulators[2]; /* A/B in the low 56 bits */
    uint32_t sp;
    uint32_t event_next_pc;
    uint32_t instructions_left;
    uint32_t la, lc, sc;
    uint64_t stack[16];
    uint32_t event_target_pc;
    uint32_t event_sr_set;
    SnowAotMemory p_memory;
    SnowInstruction *program; /* per-instance, indexed by the physical P address */
    uint32_t extra_x_base;
    SnowAotMemory extra_x_memory;
    uint32_t protect_code_writes;
    /* Optional peripheral window for dynamic effective-address accesses into
     * the DSP peripheral space (0xFFFF80..0xFFFFFF). */
    int (*peripheral_read)(struct SnowAotState *state, uint32_t address, uint32_t *value);
    int (*peripheral_write)(struct SnowAotState *state, uint32_t address, uint32_t value);
    void *peripheral_context;
    uint32_t rep_cycles_left;
    /* Only installed during a scheduled run. Standalone CPU budgets stay hard. */
    int (*refill)(struct SnowAotState *state, int event);
    /* Host scheduling only. Never unwind a live native ISR for a soft exit. */
    uint32_t host_exit_pending, irq_depth;
} SnowAotState;

uint32_t SnowProgramWord(SnowAotState *state, uint32_t address);

// Lazy boot initialization and coherence for external X/Y aliases. A zero
// slot already describes a NOP. Standalone diagnostic callers may omit RAM.
static inline SnowInstruction SnowFetch(SnowAotState *state, uint32_t pc) {
#ifdef SNOW_FIXED_ABI_MEMORY
    // Only generated constant PCs use this path. Read the live word, including
    // X/Y aliases, even when the decoded slot was populated earlier.
    uint32_t word = pc < SNOW_PROGRAM_SIZE
        ? (pc < 0x20000u ? state->p_memory.words[pc] : state->memory[2].words[pc - 0x20000u]) & 0xffffffu
        : SnowProgramWord(state, pc);
#else
    uint32_t word = SnowProgramWord(state, pc);
#endif
    if (!state->program || pc >= SNOW_PROGRAM_SIZE) return SnowDecodeWord(word);
    SnowInstruction *slot = &state->program[pc];
    if ((slot->opc | slot->ope) != word) *slot = SnowDecodeWord(word);
    return *slot;
}

enum {
    SNOW_HOST_YIELD = -103, SNOW_RTI = -102, SNOW_REFILLED = -101, SNOW_REDISPATCH = -100,
    SNOW_AOT_BUDGET = 0,
    SNOW_AOT_UNSUPPORTED = 1,
    SNOW_AOT_UNMAPPED = 2,
    SNOW_AOT_MMIO = 3,
    SNOW_AOT_RESET = 4,
    SNOW_AOT_MMIO_BIT = 5,
    SNOW_AOT_MMIO_BRANCH = 6,
    SNOW_AOT_INTERRUPT_CHECK = 7,
    SNOW_AOT_ESAI_WAIT = 8,
    SNOW_AOT_INTERRUPT_PENDING = 9,
    SNOW_AOT_MMIO_READ = 10,
    SNOW_AOT_MMIO_EA = 11,
    SNOW_AOT_DEBUG_TRAP = 12,
    SNOW_AOT_CODE_CHANGED = 13
};

/* Diagnostic entry. Initialize state before calling, with pc set to a compiled
 * DSP address. State and the MMIO diagnostic are private to the caller. */
int SnowAotRun(SnowAotState *state, uint32_t budget);
int SnowBootstrapAotRun(SnowAotState *state, uint32_t budget);

#ifdef __cplusplus
}
#endif
#endif
