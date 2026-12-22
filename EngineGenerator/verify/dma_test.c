#include "snow_aot.h"
#include <stdio.h>

int SnowDmaCopy(SnowAotState *, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
int SnowVerifyInstruction(SnowAotState *, uint32_t, uint32_t, uint32_t);

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "Failed: %s\n", #expr); return 1; } } while (0)

int main(void) {
    uint32_t x[] = {0xff123456, 0x987654}, p[2] = {0}, shared[2] = {0};
    SnowAotState s = {0};
    s.memory[0] = (SnowAotMemory){x, 2};
    s.memory[2] = (SnowAotMemory){shared, 2};
    s.p_memory = (SnowAotMemory){p, 2};
    CHECK(SnowDmaCopy(&s, 0, 0, 2, 0, 2, 1));
    CHECK(SnowVerifyInstruction(&s, 0, 0x123456, 0x987654));
    CHECK(SnowDmaCopy(&s, 2, 0, 1, 0x20000, 2, 0));
    CHECK(SnowVerifyInstruction(&s, 0x20000, 0x123456, 0x123456));
    CHECK(SnowDmaCopy(&s, 0, 0, 2, 1, 2, 2));
    CHECK(p[1] == 0x987654);
    CHECK(SnowDmaCopy(&s, 0, 0, 2, 1, 1, 1));
    CHECK(!SnowVerifyInstruction(&s, 0, 0x123456, 0x987654));
    CHECK(!SnowDmaCopy(&s, 0, 0, 2, 0xfffff, 2, 1));
    CHECK(!SnowDmaCopy(&s, 0, 0, 2, 0, 2, 3));
    puts("DMA P and shared memory OK");
    return 0;
}
