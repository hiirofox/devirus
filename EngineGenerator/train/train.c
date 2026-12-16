#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <time.h>
#endif
#include "virus_abi.h"
#include "virus_presets.h"

enum
{
    block_size = 441
};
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

static double now(void)
{
#ifdef _WIN32
    LARGE_INTEGER counter, frequency;
    QueryPerformanceCounter(&counter);
    QueryPerformanceFrequency(&frequency);
    return (double)counter.QuadPart / frequency.QuadPart;
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec + ts.tv_nsec * 1e-9;
#endif
}

int main(int argc, char **argv)
{
    if (argc > 3 ||
        (argc == 3 && strcmp(argv[2], "--quick") && strcmp(argv[2], "--default-preset")))
    {
        fprintf(stderr, "Usage: snow_train [raw-float32-output or - [--quick|--default-preset]]\n");
        return 1;
    }
    const int default_only = argc == 3;
    const int quick = default_only && !strcmp(argv[2], "--quick");
    VirusConfig cfg = {VIRUS_ABI_VERSION, 44100, block_size, 0, NULL};
    const double start = now();
    VirusInstance *virus = VirusInit(&cfg);
    const double init = now() - start;
    if (!virus)
    {
        fprintf(stderr, "VirusInit failed\n");
        return 1;
    }
    const int capture = argc >= 2 && strcmp(argv[1], "-");
    FILE *pcm = capture ? fopen(argv[1], "wb") : NULL;
    float l[block_size], r[block_size];
    uint64_t frames = 0, nonzero = 0;
    double seconds = 0;
    int rc = capture && !pcm ? VIRUS_ERR_ARGUMENT : VIRUS_OK;

    for (int preset = -1; preset < (default_only ? 0 : 7) && rc == VIRUS_OK; ++preset)
    {
        if (preset >= 0)
        {
            const VirusPreset *p = &virus_presets[preset];
            rc = VirusLoadParams(virus, p->data, p->size);
        }
        for (int voices = 1; voices <= 27 && rc == VIRUS_OK; voices *= 3)
        {
            double scenario = 0;
            unsigned rendered = 0;
            for (int on = 1; on >= 0 && rc == VIRUS_OK; --on)
            {
                for (int i = 0; i < voices && rc == VIRUS_OK; ++i)
                {
                    // const uint8_t msg[] = {on ? 0x90 : 0x80, (uint8_t)(48 + i), on ? 100 : 0};
                    const uint8_t msg[] = {on ? 0x90 : 0x80, (uint8_t)(12 + i * 5), on ? 100 : 0};
                    rc = VirusProcessMidi(virus, msg, sizeof msg);
                }
                for (int i = 0; i < (quick ? (on ? 32 : 16) : (on ? 128 : 64)) && rc == VIRUS_OK; ++i)
                {
                    unsigned count = i == 0 ? 1 : (i == 1 ? block_size - 1 : block_size);
                    const double before = now();
                    rc = VirusProcessBlock(virus, l, r, count);
                    scenario += now() - before;
                    if (rc != VIRUS_OK)
                        break;
                    rendered += count;
                    for (unsigned j = 0; j < count; ++j)
                        nonzero += l[j] != 0 || r[j] != 0;
                    if (pcm && (fwrite(l, sizeof(float), count, pcm) != count ||
                                fwrite(r, sizeof(float), count, pcm) != count))
                        rc = VIRUS_ERR_STATE;
                }
            }
            printf("preset=%d voices=%d frames=%u seconds=%.6f\n", preset, voices, rendered, scenario);
            seconds += scenario;
            frames += rendered;
        }
    }
    if (pcm && fclose(pcm) != 0)
        rc = VIRUS_ERR_STATE;
#ifdef SNOW_TRACK
    if (rc == VIRUS_OK)
        rc = dump_hits();
#endif
    if (rc != VIRUS_OK || !nonzero)
    {
        VirusDiagnostics diag = {0};
        VirusGetDiagnostics(virus, &diag);
        fprintf(stderr, "render failed rc=%d pc=%06x address=%06x word=%06x nonzero=%" PRIu64 "\n",
                rc, diag.pc, diag.address, diag.instruction, nonzero);
    }
    VirusClose(virus);
    printf("frames=%" PRIu64 " nonzero=%" PRIu64 " init=%.6fs render=%.6fs\n", frames, nonzero, init, seconds);
    return rc != VIRUS_OK || !nonzero;
}
