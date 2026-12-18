#ifndef SNOW_DYNAMIC_TRACE_H
#define SNOW_DYNAMIC_TRACE_H
#include "snow_boot.h"

static inline uint32_t SnowDebugProgramWord(const SnowAotState *s, uint32_t pc) {
    /* Like find_data_cell for space P: the high bank is X/Y only. */
    if (pc >= 0x100000u) return UINT32_MAX;
    const SnowAotMemory *bank = pc < 0x020000u ? &s->p_memory : &s->memory[2];
    const uint32_t index = pc < 0x020000u ? pc : pc - 0x020000u;
    if (!bank->words || index >= bank->count) return UINT32_MAX;
    return bank->words[index] & 0xffffffu;
}

void SnowDebugProgramWrite(uint32_t writer, uint32_t target, uint32_t old, uint32_t value);
void SnowDebugMismatch(uint32_t pc, uint32_t actual, uint32_t compiled,
                       const char *path, const SnowAotState *s);
void SnowDebugOperation(const char *kind, uint64_t sequence, uint64_t frame);
void SnowDebugDump(const char *reason, const SnowAotState *s, const SnowBootBus *bus);
void SnowDebugSummary(void);
int SnowDebugAotRun(SnowAotState *s, uint32_t budget);
#endif
