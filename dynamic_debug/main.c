#include "trace.h"
#include "virus_abi.h"
#include "virus_presets.h"
#include <errno.h>
#include <inttypes.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static FILE *tape;
static uint64_t sequence, audio_frame;
static int tape_error;

static void record(const char *format, ...) {
    if (!tape || tape_error) return;
    va_list args;
    va_start(args, format);
    const int written = vfprintf(tape, format, args);
    va_end(args);
    if (written < 0 || fflush(tape) != 0) {
        tape_error = 1;
        fprintf(stderr, "could not write replay file\n");
    }
}

static int debug_midi(VirusInstance *v, const uint8_t *bytes, uint32_t count) {
    SnowDebugOperation("midi", ++sequence, audio_frame);
    const int rc = VirusProcessMidi(v, bytes, count);
    if (count == 3) record("M %u %u %u %d\n", (unsigned)bytes[0], (unsigned)bytes[1], (unsigned)bytes[2], rc);
    else tape_error = 1;
    return rc;
}

static int debug_preset(VirusInstance *v, const uint8_t *data, size_t size) {
    unsigned index = 0;
    while (index < VIRUS_PRESET_COUNT && virus_presets[index].data != data) ++index;
    SnowDebugOperation("preset", ++sequence, audio_frame);
    const int rc = VirusLoadParams(v, data, size);
    if (index < VIRUS_PRESET_COUNT) {
        fprintf(stderr, "[preset] seq=%" PRIu64 " frame=%" PRIu64 " index=%u rc=%d %s\n",
                sequence, audio_frame, index, rc, virus_presets[index].name);
        record("P %u %d\n", index, rc);
    } else tape_error = 1;
    return rc;
}

static int debug_block(VirusInstance *v, float *left, float *right, uint32_t frames) {
    SnowDebugOperation("render", ++sequence, audio_frame);
    const int rc = VirusProcessBlock(v, left, right, frames);
    record("B %u %d\n", frames, rc);
    if (rc == VIRUS_OK) audio_frame += frames;
    return rc;
}

/* Same keyboard, preset picker and audio frontend as mintest. Wrap only the
 * host operations that must be captured in their original order. */
#define SNOW_DYNAMIC_DEBUG 1
#define VirusLoadParams debug_preset
#define VirusProcessMidi debug_midi
#define VirusProcessBlock debug_block
#define main MintestMain
#include "../mintest/test.c"
#undef main
#undef VirusLoadParams
#undef VirusProcessMidi
#undef VirusProcessBlock

static int parse_args(long *values, unsigned count) {
    for (unsigned i = 0; i < count; ++i) {
        const char *token = strtok(NULL, " \t\r\n");
        if (!token) return 0;
        char *end;
        errno = 0;
        values[i] = strtol(token, &end, 10);
        if (errno || *end) return 0;
    }
    return !strtok(NULL, " \t\r\n");
}

static int replay(FILE *input, int regression) {
    int recovered = 0;
    char line[128];
    long args[4];
    if (!fgets(line, sizeof line, input) || !strchr(line, '\n')) {
        fprintf(stderr, "missing replay header\n");
        return 2;
    }
    const char *kind = strtok(line, " \t\r\n");
    if (!kind || strcmp(kind, "SNOW_DEBUG_V1") || !parse_args(args, 2) ||
        args[0] != 44100 || args[1] != BLOCK_FRAMES) {
        fprintf(stderr, "unsupported replay header\n");
        return 2;
    }
    uint32_t flags = 0;
#ifdef VIRUS_FLAG_RAW_SINGLE
    if (getenv("SNOW_RAW_SINGLE") && !strcmp(getenv("SNOW_RAW_SINGLE"), "1")) flags = VIRUS_FLAG_RAW_SINGLE;
#endif
    const VirusConfig cfg = {VIRUS_ABI_VERSION, 44100, BLOCK_FRAMES, flags, NULL};
    VirusInstance *v = VirusInit(&cfg);
    if (!v) { fprintf(stderr, "replay: VirusInit failed\n"); return 1; }
    float left[BLOCK_FRAMES], right[BLOCK_FRAMES];
    int result = 2;
    unsigned line_number = 1;
    while (fgets(line, sizeof line, input)) {
        ++line_number;
        if (!strchr(line, '\n')) break;
        kind = strtok(line, " \t\r\n");
        if (!kind) continue;
        if (recovered && strcmp(kind, "END")) break;
        int rc;
        long expected;
        int render = 0;
        if (!strcmp(kind, "END") && parse_args(args, 1) && args[0] >= 0 && args[0] <= 2) {
            if (regression) {
                if (!recovered || args[0] != 1) break;
                fprintf(stderr, "regression passed: frames=%" PRIu64 "\n", audio_frame);
                result = 0;
                break;
            }
            const char *end_reason = args[0] == 2 ? "recorded audio-device failure (not replayed)" :
                args[0] == 1 ? "recorded session failure" : "normal stop";
            fprintf(stderr, "replay complete: frames=%" PRIu64 " (%s)\n", audio_frame, end_reason);
            result = args[0] == 2 ? 4 : (int)args[0];
            break;
        } else if (!strcmp(kind, "P") && parse_args(args, 2) && args[0] >= 0 && args[0] < VIRUS_PRESET_COUNT) {
            const VirusPreset *p = &virus_presets[args[0]];
            rc = debug_preset(v, p->data, p->size);
            expected = args[1];
        } else if (!strcmp(kind, "M") && parse_args(args, 4) && args[0] >= 0 && args[0] <= 255 &&
                   args[1] >= 0 && args[1] <= 127 && args[2] >= 0 && args[2] <= 127) {
            const uint8_t bytes[] = {(uint8_t)args[0], (uint8_t)args[1], (uint8_t)args[2]};
            rc = debug_midi(v, bytes, sizeof bytes);
            expected = args[3];
        } else if (!strcmp(kind, "B") && parse_args(args, 2) && args[0] >= 0 && args[0] <= BLOCK_FRAMES) {
            render = 1;
            rc = debug_block(v, left, right, (uint32_t)args[0]);
            expected = args[1];
        } else break;
        if (regression && render && expected == VIRUS_ERR_DSP && rc == VIRUS_OK) {
            recovered = 1;
            continue;
        }
        if (rc != expected) {
            fprintf(stderr, "replay diverged: line=%u seq=%" PRIu64 " recorded_rc=%ld actual_rc=%d\n",
                    line_number, sequence, expected, rc);
            result = 1;
            break;
        }
        if (render && rc != VIRUS_OK) {
            fprintf(stderr, "replay reproduced render error rc=%d at seq=%" PRIu64 " frame=%" PRIu64 "\n",
                    rc, sequence, audio_frame);
            result = 3;
            break;
        }
    }
    if (result == 2) fprintf(stderr, "replay incomplete or invalid near line %u\n", line_number);
    VirusClose(v);
    return result;
}

/* Resolve relative to the executable, not Explorer's working directory. */
static int open_default_recording(void) {
    static wchar_t dir[32768], events[32768], log[32768];
    const DWORD capacity = (DWORD)(sizeof dir / sizeof *dir);
    DWORD len = GetModuleFileNameW(NULL, dir, capacity);
    if (!len || len >= capacity) return 0;
    wchar_t *end = wcsrchr(dir, L'\\');
    if (!end) return 0;
    const wchar_t subdir[] = L"\\..\\err_report";
    if ((size_t)(end - dir) + sizeof subdir / sizeof *subdir > capacity) return 0;
    wcscpy(end, subdir);
    if (!CreateDirectoryW(dir, NULL) && GetLastError() != ERROR_ALREADY_EXISTS) return 0;

    SYSTEMTIME t;
    GetLocalTime(&t);
    wchar_t stamp[64];
    if (swprintf(stamp, sizeof stamp / sizeof *stamp, L"%04u%02u%02u-%02u%02u%02u-%03u-%lu",
                 (unsigned)t.wYear, (unsigned)t.wMonth, (unsigned)t.wDay,
                 (unsigned)t.wHour, (unsigned)t.wMinute, (unsigned)t.wSecond,
                 (unsigned)t.wMilliseconds, (unsigned long)GetCurrentProcessId()) < 0 ||
        swprintf(events, capacity, L"%ls\\%ls.events.txt", dir, stamp) < 0 ||
        swprintf(log, capacity, L"%ls\\%ls.session.log", dir, stamp) < 0) return 0;
    tape = _wfopen(events, L"wb");
    if (!tape) return 0;
    if (!_wfreopen(log, L"w", stderr)) {
        fclose(tape);
        tape = NULL;
        DeleteFileW(events);
        return 0;
    }
    printf("Recording to ../err_report/ (relative to this executable)\n");
    fprintf(stderr, "recording host operations: %ls\n", events);
    return 1;
}

#if SNOW_PC_HIT_TEST
void snow_pc_hit_start(void);
#endif
int main(int argc, char **argv) {
#if SNOW_PC_HIT_TEST
    snow_pc_hit_start();
#endif
    if (argc == 3 && (!strcmp(argv[1], "--replay") || !strcmp(argv[1], "--regression"))) {
        FILE *input = fopen(argv[2], "rb");
        if (!input) { perror(argv[2]); return 2; }
        const int result = replay(input, !strcmp(argv[1], "--regression"));
        fclose(input);
        SnowDebugSummary();
        return result;
    }
    if (argc != 1 && (argc != 3 || strcmp(argv[1], "--record"))) {
        fprintf(stderr, "Usage: %s [--record events.txt | --replay events.txt | --regression events.txt]\n", argv[0]);
        return 2;
    }
    if (argc == 1) {
        if (!open_default_recording()) {
            puts("Could not open automatic recording in ../err_report/.");
            return 2;
        }
    } else {
        tape = fopen(argv[2], "wb");
        if (!tape) { perror(argv[2]); return 2; }
        fprintf(stderr, "recording host operations: %s\n", argv[2]);
    }
    record("SNOW_DEBUG_V1 44100 %u\n", (unsigned)BLOCK_FRAMES);
    const int result = tape_error ? 1 : MintestMain();
    record("END %d\n", result);
    if (fclose(tape) != 0) tape_error = 1;
    SnowDebugSummary();
    return tape_error ? 1 : result;
}
