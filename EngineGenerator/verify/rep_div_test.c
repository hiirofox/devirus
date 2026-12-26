#include "snow_aot.h"
#include <stdio.h>

void SnowRepeatDiv(SnowAotState *, unsigned, unsigned, uint32_t);

int main(void) {
    // Compare the optimized REP path with a literal 56-bit DIV recurrence.
    const uint64_t mask = UINT64_C(0x00ffffffffffffff);
    const uint64_t inputs[] = {0, 1, mask, mask >> 1, UINT64_C(1) << 54,
                               UINT64_C(1) << 55, UINT64_C(0xfff9c2640396c1)};
    const uint32_t divisors[] = {0, 1, 0x7fffff, 0x800000, 0xffffff};
    for (unsigned i = 0; i < sizeof inputs / sizeof *inputs; ++i)
    for (unsigned j = 0; j < sizeof divisors / sizeof *divisors; ++j)
    for (unsigned flags = 0; flags < 8; ++flags) {
        uint64_t a = inputs[i];
        uint32_t sr = 0x880010 | (flags & 3) | ((flags & 4) << 4);
        const uint32_t initial = sr;
        int64_t d = ((int64_t)(divisors[j] ^ 0x800000) - 0x800000) * 0x1000000;
        for (unsigned n = 0; n <= 24; ++n) {
            SnowAotState s = {0};
            s.sr = initial;
            s.registers[4] = divisors[j];
            s.accumulators[0] = inputs[i];
            SnowRepeatDiv(&s, 0, 4, n);
            if (s.accumulators[0] != a || s.sr != sr) {
                fprintf(stderr, "REP DIV input=%u divisor=%u flags=%u count=%u SR=%x expected=%x\n",
                        i, j, flags, n, s.sr, sr);
                return 1;
            }
            int negative = (int)(a >> 55);
            a = ((a << 1) | (sr & 1)) & mask;
            int overflow = (int)(a >> 55) != negative;
            a = (a + (negative != (d < 0) ? d : -d)) & mask;
            sr = (sr & ~3u) | (overflow ? 0x42u : 0) | !(a >> 55);
        }
    }
    return 0;
}
