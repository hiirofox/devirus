#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../verify/workload.h"
#ifdef SNOW_TRACK
#include "smc.h"
int snow_new_fetch;
#define TRAIN_FAILURE (snow_new_fetch ? 2 : 1)
#else
#define TRAIN_FAILURE 1
#endif
#ifdef SNOW_TRACK
extern uint64_t snow_hits[1u << 20];
extern uint64_t snow_edge_hits[];
extern const uint32_t snow_edge_pcs[][2];
extern const uint32_t snow_edge_count;
extern uint64_t snow_opcode_hits[];
extern const uint32_t snow_opcode_pcs[][2];
extern const uint32_t snow_opcode_count;

static int dump_hits(void)
{
    const char *path = getenv("SNOW_HITS");
    FILE *f = path ? fopen(path, "w") : NULL;
    if (!f)
        return VIRUS_ERR_ARGUMENT;
    for (unsigned pc = 0; pc < (1u << 20); ++pc)
    {
        if (snow_hits[pc] && fprintf(f, "%u %" PRIu64 "\n", pc, snow_hits[pc]) < 0)
        {
            fclose(f);
            return VIRUS_ERR_STATE;
        }
    }
    for (uint32_t edge = 0; edge < snow_edge_count; ++edge)
    {
        if (snow_edge_hits[edge] && fprintf(f, "edge %u %u %" PRIu64 "\n",
            snow_edge_pcs[edge][0], snow_edge_pcs[edge][1], snow_edge_hits[edge]) < 0)
        {
            fclose(f);
            return VIRUS_ERR_STATE;
        }
    }
    for (uint32_t opcode = 0; opcode < snow_opcode_count; ++opcode)
    {
        if (snow_opcode_hits[opcode] && fprintf(f, "opcode %u %u %" PRIu64 "\n",
            snow_opcode_pcs[opcode][0], snow_opcode_pcs[opcode][1], snow_opcode_hits[opcode]) < 0)
        {
            fclose(f);
            return VIRUS_ERR_STATE;
        }
    }
    return fclose(f) == 0 ? VIRUS_OK : VIRUS_ERR_STATE;
}
#endif

int main(int argc, char **argv)
{
    if (argc != 1)
    {
        fprintf(stderr, "Usage: %s\n", argv[0]);
        return 1;
    }
#ifdef SNOW_TRACK
    if (atexit(dump_smc)) return 1;
#endif
    const VirusConfig cfg = {VIRUS_ABI_VERSION, snow_rate, snow_block, 0, NULL};
    VirusInstance *virus = VirusInit(&cfg);
    if (!virus)
    {
        fprintf(stderr, "VirusInit failed\n");
        return TRAIN_FAILURE;
    }
    const int rc = SnowRenderWorkload(virus, NULL, NULL);
    if (rc != VIRUS_OK)
    {
        VirusDiagnostics diag = {0};
        VirusGetDiagnostics(virus, &diag);
        fprintf(stderr, "training failed rc=%d pc=%06x address=%06x word=%06x\n",
                rc, diag.pc, diag.address, diag.instruction);
    }
    VirusClose(virus);
    if (rc != VIRUS_OK) return TRAIN_FAILURE;
#ifdef SNOW_TRACK
    if (dump_hits() != VIRUS_OK)
    {
        fprintf(stderr, "could not write DSP counters to SNOW_HITS\n");
        return 1;
    }
#endif
    return 0;
}
