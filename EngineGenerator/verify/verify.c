#define _POSIX_C_SOURCE 200809L
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <time.h>
#endif
#include "../workload.h"

static double wall_now(void) {
#ifdef _WIN32
    LARGE_INTEGER count, freq;
    if (!QueryPerformanceCounter(&count) || !QueryPerformanceFrequency(&freq)) return -1;
    return (double)count.QuadPart / freq.QuadPart;
#else
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t) != 0) return -1;
    return t.tv_sec + t.tv_nsec * 1e-9;
#endif
}

static double cpu_now(void) {
#ifdef _WIN32
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user)) return -1;
    const uint64_t kernel_ticks = ((uint64_t)kernel.dwHighDateTime << 32) | kernel.dwLowDateTime;
    const uint64_t user_ticks = ((uint64_t)user.dwHighDateTime << 32) | user.dwLowDateTime;
    return (kernel_ticks + user_ticks) * 1e-7;
#else
    struct timespec t;
    if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &t) != 0) return -1;
    return t.tv_sec + t.tv_nsec * 1e-9;
#endif
}

static void collect_pcm(void *context, const float *left, const float *right) {
    float **next = context;
    memcpy(*next, left, snow_block * sizeof(float));
    memcpy(*next + snow_block, right, snow_block * sizeof(float));
    *next += 2 * snow_block;
}

int main(int argc, char **argv) {
    if (argc > 2) {
        fprintf(stderr, "Usage: %s [pcm-output.f32 or -]\n", argv[0]);
        return 1;
    }
    const size_t samples = 2u * snow_frames;
    float *pcm = malloc(samples * sizeof(float));
    if (!pcm) {
        fprintf(stderr, "PCM buffer allocation failed\n");
        return 1;
    }
    const VirusConfig cfg = {VIRUS_ABI_VERSION, snow_rate, snow_block, 0, NULL};
    const double init_start = wall_now();
    VirusInstance *virus = VirusInit(&cfg);
    const double init_end = wall_now();
    if (!virus) {
        fprintf(stderr, "VirusInit failed\n");
        free(pcm);
        return 1;
    }
    float *next = pcm;
    const double cpu_start = cpu_now();
    const double wall_start = wall_now();
    const int rc = SnowRenderWorkload(virus, collect_pcm, &next);
    const double wall_end = wall_now();
    const double cpu_end = cpu_now();
    if (rc != VIRUS_OK) {
#ifdef SNOW_VERIFY_NO_DIAGNOSTICS
        fprintf(stderr, "render failed rc=%d\n", rc);
#else
        VirusDiagnostics diag = {0};
        VirusGetDiagnostics(virus, &diag);
        fprintf(stderr, "render failed rc=%d pc=%06x address=%06x word=%06x\n",
                rc, diag.pc, diag.address, diag.instruction);
#endif
    }
    VirusClose(virus);
    if (rc != VIRUS_OK) { free(pcm); return 1; }
    if (init_start < 0 || init_end < init_start || wall_start < 0 || wall_end < wall_start ||
        cpu_start < 0 || cpu_end < cpu_start || next != pcm + samples) {
        fprintf(stderr, "invalid clock readings or PCM length\n");
        free(pcm);
        return 1;
    }
    unsigned nonzero = 0;
    for (size_t offset = 0; offset < samples; offset += 2u * snow_block) {
        for (unsigned j = 0; j < snow_block; ++j) {
            const float left = pcm[offset + j], right = pcm[offset + snow_block + j];
            if (!isfinite(left) || !isfinite(right)) {
                fprintf(stderr, "non-finite PCM at frame %zu\n", offset / 2 + j);
                free(pcm);
                return 1;
            }
            nonzero += left != 0 || right != 0;
        }
    }
    if (!nonzero) {
        fprintf(stderr, "silent PCM\n");
        free(pcm);
        return 1;
    }
    if (argc == 2 && strcmp(argv[1], "-") != 0) {
        FILE *out = fopen(argv[1], "wb");
        int ok = 0;
        if (out) {
            ok = fwrite(pcm, sizeof(float), samples, out) == samples;
            if (fclose(out) != 0) ok = 0;
        }
        if (!ok) {
            fprintf(stderr, "could not write PCM: %s\n", argv[1]);
            free(pcm);
            return 1;
        }
    }
    free(pcm);
    const double audio = (double)snow_frames / snow_rate;
    const double cpu = cpu_end - cpu_start;
    printf("frames=%u nonzero=%u audio_s=%.3f init_s=%.6f wall_s=%.6f cpu_s=%.6f cpu_percent=%.3f\n",
           (unsigned)snow_frames, nonzero, audio, init_end - init_start, wall_end - wall_start, cpu, 100 * cpu / audio);
    return 0;
}
