#ifndef SNOW_SMC_H
#define SNOW_SMC_H
#include <stdint.h>

// OPE retains its bit position, so opc | ope is the exact original word.
// Only strip fields with a corresponding dynamic lowering in c_backend.
// smc.mjs consumes this same list. Keep condition, ALU and register bits.
typedef struct { uint32_t opc, ope; } SnowInstruction;
enum { SNOW_PROGRAM_SIZE = 1u << 20 };
static inline SnowInstruction SnowDecodeWord(uint32_t word) {
    uint32_t operand = 0;
#define SMC_RULE(mask, bits, field) if ((word & (mask)) == (bits)) operand = word & (field); else
    SMC_RULE(0xfff000, 0x0c0000, 0x000fff)
    SMC_RULE(0xfff000, 0x0d0000, 0x000fff)
    SMC_RULE(0xff0000, 0x0e0000, 0x000fff)
    SMC_RULE(0xff0000, 0x0f0000, 0x000fff)
    SMC_RULE(0xffc0f0, 0x014080, 0x003f00)
    SMC_RULE(0xfc0000, 0x240000, 0x00ff00)
    SMC_RULE(0xf80000, 0x280000, 0x00ff00)
    SMC_RULE(0xf00000, 0x300000, 0x00ff00)
    { /* fixed template */ }
#undef SMC_RULE
    SnowInstruction decoded = {word ^ operand, operand};
    return decoded;
}
#endif
