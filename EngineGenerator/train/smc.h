#include "snow_aot.h"

// Single-threaded offline training. Keep one example per semantic ID except
// control transfers, whose distinct destinations also seed the next CFG.
typedef struct Observation {
    uint32_t word, extension, opc;
    uint64_t count;
    struct Observation *next;
} Observation;

static Observation *sites[SNOW_PROGRAM_SIZE];
static int exhausted;

void SnowTrainFetch(SnowAotState *s, uint32_t pc, uint32_t length) {
    if (pc >= SNOW_PROGRAM_SIZE) return;
    const uint32_t word = SnowProgramWord(s, pc);
    const uint32_t ext = length == 2 ? SnowProgramWord(s, pc + 1) : 0;
    const uint32_t opc = SnowDecodeWord(word).opc;
    const int branch = (word >= 0x0c0000 && word < 0x0c2000) ||
        (word >= 0x0d0000 && word < 0x100000) || word == 0xaf080 || word == 0xbf080;
    Observation **link = &sites[pc];
    while (*link) {
        Observation *o = *link;
        if (opc == o->opc && (!branch || (word == o->word && ext == o->extension))) {
            ++o->count;
            return;
        }
        link = &o->next;
    }
    Observation *o = calloc(1, sizeof(*o));
    if (!o) { exhausted = 1; return; }
    o->word = word;
    o->extension = ext;
    o->opc = opc;
    o->count = 1;
    *link = o;
}

static void dump_smc(void) {
    const char *path = getenv("SNOW_SMC_OUT");
    if (!path) return;
    FILE *out = fopen(path, "w");
    if (!out || exhausted) {
        fprintf(stderr, "Cannot export complete SMC observations\n");
        if (out) fclose(out);
        return;
    }
    for (unsigned pc = 0; pc < SNOW_PROGRAM_SIZE; ++pc) {
        while (sites[pc]) {
            Observation *o = sites[pc];
            fprintf(out, "%u %u %u %u %" PRIu64 "\n", pc, o->word, o->extension, o->opc, o->count);
            sites[pc] = o->next;
            free(o);
        }
    }
    if (ferror(out) || fclose(out)) remove(path);
}
