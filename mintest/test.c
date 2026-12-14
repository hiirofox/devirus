
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmsystem.h>
#include <avrt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdarg.h>
#include <stdlib.h>
#include <math.h>
#include <string.h>
#include "virus_abi.h"
#include "virus_presets.h"
#pragma comment(lib,"winmm.lib")

#define AUDIO_BUFFERS 4
#define BLOCK_FRAMES 441
#define MIDI_VELOCITY 100

typedef struct {
    WAVEHDR hdr;
    int16_t* pcm;
    int busy;
} AudioBuffer;

typedef struct {
    HWAVEOUT wave;
    HANDLE event;
    AudioBuffer buffers[AUDIO_BUFFERS];
    int samplerate;
    int innerbufsize;
    int next;
    int initialized;
    int started;
    unsigned drains;
} MMAudio;

static char lines[128][192];
static volatile LONG head, tail, stopping;
static void LogLine(const char *format, ...) {
    LONG pos = head;
    if ((pos + 1) % 128 == InterlockedCompareExchange(&tail, 0, 0)) return;
    va_list args;
    va_start(args, format);
    vsnprintf(lines[pos], sizeof(lines[pos]), format, args);
    va_end(args);
    InterlockedExchange(&head, (pos + 1) % 128);
}

static DWORD WINAPI Logger(void *arg) {
    (void)arg;
    for (;;) {
        LONG pos = tail;
        if (pos == InterlockedCompareExchange(&head, 0, 0)) {
            if (InterlockedCompareExchange(&stopping, 0, 0)) return 0;
            Sleep(20);
            continue;
        }
        fputs(lines[pos], stdout);
        fflush(stdout);
        InterlockedExchange(&tail, (pos + 1) % 128);
    }
}

void MMAudio_Close(MMAudio* a);
int MMAudio_Init(MMAudio* a, int samplerate, int innerbufsize) {
    memset(a, 0, sizeof(*a));
    a->samplerate = samplerate;
    a->innerbufsize = innerbufsize;
    a->event = CreateEventA(NULL, FALSE, FALSE, NULL);
    if (!a->event) return 0;
    WAVEFORMATEX fmt = { 0 };
    fmt.wFormatTag = WAVE_FORMAT_PCM;
    fmt.nChannels = 2;
    fmt.nSamplesPerSec = samplerate;
    fmt.wBitsPerSample = 16;
    fmt.nBlockAlign = 4;
    fmt.nAvgBytesPerSec = samplerate * 4;
    MMRESULT rc = waveOutOpen(&a->wave, WAVE_MAPPER, &fmt, (DWORD_PTR)a->event, 0, CALLBACK_EVENT);
    if (rc != MMSYSERR_NOERROR) {
        printf("waveOutOpen error=%u\n", rc);
        CloseHandle(a->event);
        a->event = NULL;
        return 0;
    }
    for (int i = 0; i < AUDIO_BUFFERS; i++) {
        AudioBuffer* b = &a->buffers[i];
        b->pcm = (int16_t*)malloc(sizeof(int16_t) * innerbufsize * 2);
        if (!b->pcm) {
            MMAudio_Close(a);
            return 0;
        }
        b->hdr.lpData = (LPSTR)b->pcm;
        b->hdr.dwBufferLength = innerbufsize * 4;
        rc = waveOutPrepareHeader(a->wave, &b->hdr, sizeof(WAVEHDR));
        if (rc != MMSYSERR_NOERROR) {
            printf("waveOutPrepareHeader error=%u\n", rc);
            MMAudio_Close(a);
            return 0;
        }
    }
    if (waveOutPause(a->wave) != MMSYSERR_NOERROR) {
        MMAudio_Close(a);
        return 0;
    }
    a->initialized = 1;
    return 1;
}

int MMAudio_PlayAudio(MMAudio* a, float* bufl, float* bufr, int numSamples) {
    if (!a->initialized || numSamples <= 0 || numSamples > a->innerbufsize) return 0;
    AudioBuffer* b = &a->buffers[a->next];
    while (b->busy && !(b->hdr.dwFlags & WHDR_DONE))
        if (WaitForSingleObject(a->event, 50) == WAIT_FAILED) return 0;
    b->busy = 0;
    for (int i = 0; i < numSamples; i++) {
        float l = bufl[i], r = bufr[i];
        if (!isfinite(l)) l = 0;
        if (!isfinite(r)) r = 0;
        if (l > 1) l = 1;
        if (l < -1) l = -1;
        if (r > 1) r = 1;
        if (r < -1) r = -1;
        b->pcm[i * 2] = (int16_t)(l * 32767.0f);
        b->pcm[i * 2 + 1] = (int16_t)(r * 32767.0f);
    }
    b->hdr.dwBufferLength = numSamples * 4;
    b->hdr.dwFlags &= ~WHDR_DONE;
    if (a->started && (a->buffers[(a->next + AUDIO_BUFFERS - 1) % AUDIO_BUFFERS].hdr.dwFlags & WHDR_DONE)) a->drains++;
    MMRESULT rc = waveOutWrite(a->wave, &b->hdr, sizeof(WAVEHDR));
    if (rc != MMSYSERR_NOERROR) {
        printf("waveOutWrite error=%u\n", rc);
        return 0;
    }
    b->busy = 1;
    a->next = (a->next + 1) % AUDIO_BUFFERS;
    if (!a->started && !a->next) {
        if (waveOutRestart(a->wave) != MMSYSERR_NOERROR) return 0;
        a->started = 1;
    }
    return 1;
}

void MMAudio_Close(MMAudio* a) {
    if (a->wave) {
        waveOutReset(a->wave);
        for (int i = 0; i < AUDIO_BUFFERS; i++) {
            if (a->buffers[i].hdr.dwFlags & WHDR_PREPARED) waveOutUnprepareHeader(a->wave, &a->buffers[i].hdr, sizeof(WAVEHDR));
            free(a->buffers[i].pcm);
            a->buffers[i].pcm = NULL;
        }
        waveOutClose(a->wave);
        a->wave = NULL;
    }
    if (a->event) {
        CloseHandle(a->event);
        a->event = NULL;
    }
    a->initialized = 0;
}

typedef struct {
    int vk;
    int note;
    int down;
} Key;

static int note_count[128] = { 0 };
static double rms_sum = 0;
static double rms_peak = 0;
static uint64_t rms_count = 0;
static DWORD rms_time = 0;

static void VirusMidi(VirusInstance* v, int note, int on) {
    unsigned char msg[3] = { (unsigned char)(on ? 0x90 : 0x80),(unsigned char)note,(unsigned char)(on ? MIDI_VELOCITY : 0) };
    int rc = VirusProcessMidi(v, msg, 3);
    if (rc != VIRUS_OK) LogLine("\nMIDI error=%d note=%d\n", rc, note);
    else LogLine("\nNote %s %d velocity=%u\n", on ? "On" : "Off", note, (unsigned)msg[2]);
}

static void CatchKeyboard(VirusInstance* v, Key* keys, int count) {
    for (int i = 0; i < count; i++) {
        SHORT state = GetAsyncKeyState(keys[i].vk);
        int down = (state & 0x8000) || (!keys[i].down && (state & 1));
        if (down == keys[i].down) continue;
        keys[i].down = down;
        int n = keys[i].note;
        if (down) {
            if (note_count[n]++ == 0) VirusMidi(v, n, 1);
        }
        else {
            if (note_count[n] > 0 && --note_count[n] == 0) VirusMidi(v, n, 0);
        }
    }
}

static void ReleaseKeyboard(VirusInstance* v, Key* keys, int count) {
    for (int i = 0; i < count; i++) {
        if (!keys[i].down) continue;
        keys[i].down = 0;
        int n = keys[i].note;
        if (note_count[n] > 0 && --note_count[n] == 0) VirusMidi(v, n, 0);
    }
}

static int SelectPreset(VirusInstance *v, int index) {
    const VirusPreset *p = &virus_presets[index];
    int rc = VirusLoadParams(v, p->data, p->size);
    if (rc == VIRUS_OK) LogLine("\n[%d/%d] %s  %s / %s  (%s %c%03u)\n", index + 1, VIRUS_PRESET_COUNT, p->name, p->category1, p->category2, p->model, 'A' + p->bank, (unsigned)p->program);
    else LogLine("\nPreset load failed: %s (%d)\n", p->name, rc);
    return rc;
}

static void PrintRMS(unsigned drains) {
    DWORD now = GetTickCount();
    if (now - rms_time < 500) return;
    rms_time = now;
    double rms = rms_count ? sqrt(rms_sum / (2.0 * rms_count)) : 0;
    double db = rms > 0 ? 20 * log10(rms) : -INFINITY;
    LogLine("\rRMS=%0.6f dBFS=%7.2f Peak=%0.6f Samples=%llu QueueEmpty=%u   ", rms, db, rms_peak, (unsigned long long)rms_count, drains);
    rms_sum = 0;
    rms_peak = 0;
    rms_count = 0;
}

__attribute__((no_profile_instrument_function)) int main(void) {
    VirusConfig cfg = { 0 };
    cfg.abi_version = VIRUS_ABI_VERSION;
    cfg.sample_rate = 44100;
    cfg.max_block_frames = BLOCK_FRAMES;
    char path[MAX_PATH];
    DWORD len = GetModuleFileNameA(NULL, path, MAX_PATH);
    if (!len || len >= MAX_PATH) return 1;
    char *file = strrchr(path, '\\');
    if (!file || strcpy_s(file + 1, sizeof(path) - (file + 1 - path), "snow_command_stream_be.bin")) return 1;
    cfg.firmware_path = path;
    VirusInstance* v = VirusInit(&cfg);
    if (!v) {
        printf("VirusInit failed\n");
        return 1;
    }

#ifdef SNOW_TRAIN
    float l[BLOCK_FRAMES], r[BLOCK_FRAMES];
    int failed = 0;
    for (int n = 1; n <= 16 && !failed; n *= 2) {
        for (int on = 1; on >= 0 && !failed; --on) {
            for (int i = 0; i < n; ++i) {
                unsigned char msg[] = { on ? 0x90 : 0x80, 48 + i, on ? 100 : 0 };
                if (VirusProcessMidi(v, msg, 3) != VIRUS_OK) failed = 1;
            }
            for (int i = 0; i < (on ? 128 : 64) && !failed; ++i) failed = VirusProcessBlock(v, l, r, BLOCK_FRAMES) != VIRUS_OK;
        }
    }
    VirusClose(v);
    return failed;
#endif
    MMAudio audio;
    if (!MMAudio_Init(&audio, 44100, BLOCK_FRAMES)) {
        printf("MMAudio Init failed\n");
        VirusClose(v);
        return 1;
    }

    const int k3[] = { 'Z','S','X','D','C','V','G','B','H','N','J','M',VK_OEM_COMMA,'L',VK_OEM_PERIOD,VK_OEM_1,VK_OEM_2 };
    const int k4[] = { 'Q','2','W','3','E','R','5','T','6','Y','7','U','I','9','O','0','P',VK_OEM_4 };
    Key keys[35];
    int nk = 0;
    for (int i = 0; i < 17; i++) keys[nk++] = (Key){ k3[i],48 + i,0 };
    for (int i = 0; i < 18; i++) keys[nk++] = (Key){ k4[i],60 + i,0 };
    for (int i = 0; i < nk; i++) GetAsyncKeyState(keys[i].vk);

    float left[BLOCK_FRAMES], right[BLOCK_FRAMES];
    printf("C3: z s x d c v g b h n j m , l . ; /\n");
    printf("C4: q 2 w 3 e r 5 t 6 y 7 u i 9 o 0 p [\n");
    printf("Up / Down: previous / next preset. ESC to exit.\n");

    HANDLE logger = CreateThread(NULL, 0, Logger, NULL, 0, NULL);
    if (!logger) {
        MMAudio_Close(&audio);
        VirusClose(v);
        return 1;
    }
    DWORD task = 0;
    HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task);
    if (!mmcss) printf("MMCSS unavailable (%lu)\n", GetLastError());
    rms_time = GetTickCount();
    int current = -1, previous = 0, settle = 0;

    for (;;) {
        if (GetAsyncKeyState(VK_ESCAPE) & 0x8000) break;
        int arrows = ((GetAsyncKeyState(VK_DOWN) & 0x8000) != 0) - ((GetAsyncKeyState(VK_UP) & 0x8000) != 0);
        if (arrows && arrows != previous) {
            int next = ((current < 0 && arrows < 0 ? 0 : current) + arrows + VIRUS_PRESET_COUNT) % VIRUS_PRESET_COUNT;
            ReleaseKeyboard(v, keys, nk);
            if (SelectPreset(v, next) == VIRUS_OK) {
                current = next;
                settle = 3;
            }
        }
        previous = arrows;
        if (settle) --settle;
        else CatchKeyboard(v, keys, nk);
        int rc = VirusProcessBlock(v, left, right, BLOCK_FRAMES);
        if (rc != VIRUS_OK) {
            VirusDiagnostics d = { 0 };
            VirusGetDiagnostics(v, &d);
            printf("\nProcessBlock error=%d pc=%06x addr=%06x space=%u\n", rc, d.pc, d.address, d.space);
            break;
        }
        for (int i = 0; i < BLOCK_FRAMES; i++) {
            double l = left[i], r = right[i];
            if (!isfinite(l)) l = 0;
            if (!isfinite(r)) r = 0;
            double al = fabs(l), ar = fabs(r);
            if (al > rms_peak) rms_peak = al;
            if (ar > rms_peak) rms_peak = ar;
            rms_sum += l * l + r * r;
            rms_count++;
        }
        if (!MMAudio_PlayAudio(&audio, left, right, BLOCK_FRAMES)) {
            printf("\nAudio playback failed\n");
            break;
        }
        PrintRMS(audio.drains);
    }

    ReleaseKeyboard(v, keys, nk);
    for (int i = 0; audio.started && i < 32; i++) {
        VirusProcessBlock(v, left, right, BLOCK_FRAMES);
        MMAudio_PlayAudio(&audio, left, right, BLOCK_FRAMES);
    }
    if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    InterlockedExchange(&stopping, 1);
    WaitForSingleObject(logger, INFINITE);
    CloseHandle(logger);
    MMAudio_Close(&audio);
    VirusClose(v);
    printf("\nStopped.\n");
    for (;;)Sleep(2000);
    return 0;
}
