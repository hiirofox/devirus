
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmsystem.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <string.h>
#include "virus_abi.h"
#pragma comment(lib,"winmm.lib")

#define AUDIO_BUFFERS 4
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
} MMAudio;

static MMAudio mmaudio;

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
    MMRESULT rc = waveOutWrite(a->wave, &b->hdr, sizeof(WAVEHDR));
    if (rc != MMSYSERR_NOERROR) {
        printf("waveOutWrite error=%u\n", rc);
        return 0;
    }
    b->busy = 1;
    a->next = (a->next + 1) % AUDIO_BUFFERS;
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
    if (rc != VIRUS_OK) printf("\nMIDI error=%d note=%d\n", rc, note);
    else printf("\nNote %s %d velocity=%u\n", on ? "On" : "Off", note, (unsigned)msg[2]);
    fflush(stdout);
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

static void PrintRMS(void) {
    DWORD now = GetTickCount();
    if (now - rms_time < 500) return;
    rms_time = now;
    double rms = rms_count ? sqrt(rms_sum / (2.0 * rms_count)) : 0;
    double db = rms > 0 ? 20 * log10(rms) : -INFINITY;
    printf("\rRMS=%0.6f dBFS=%7.2f Peak=%0.6f Samples=%llu   ", rms, db, rms_peak, (unsigned long long)rms_count);
    fflush(stdout);
    rms_sum = 0;
    rms_peak = 0;
    rms_count = 0;
}

int main(void) {
    VirusConfig cfg = { 0 };
    cfg.abi_version = VIRUS_ABI_VERSION;
    cfg.sample_rate = 44100;
    cfg.max_block_frames = 256;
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

    MMAudio audio;
    if (!MMAudio_Init(&audio, 44100, 256)) {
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

    float left[256], right[256];
    printf("C3: z s x d c v g b h n j m , l . ; /\n");
    printf("C4: q 2 w 3 e r 5 t 6 y 7 u i 9 o 0 p [\n");
    printf("ESC to exit.\n");

    rms_time = GetTickCount();

    for (;;) {
        if (GetAsyncKeyState(VK_ESCAPE) & 0x8000) break;
        CatchKeyboard(v, keys, nk);
        int rc = VirusProcessBlock(v, left, right, 256);
        if (rc != VIRUS_OK) {
            VirusDiagnostics d = { 0 };
            VirusGetDiagnostics(v, &d);
            printf("\nProcessBlock error=%d pc=%06x addr=%06x space=%u\n", rc, d.pc, d.address, d.space);
            break;
        }
        for (int i = 0; i < 256; i++) {
            double l = left[i], r = right[i];
            if (!isfinite(l)) l = 0;
            if (!isfinite(r)) r = 0;
            double al = fabs(l), ar = fabs(r);
            if (al > rms_peak) rms_peak = al;
            if (ar > rms_peak) rms_peak = ar;
            rms_sum += l * l + r * r;
            rms_count++;
        }
        if (!MMAudio_PlayAudio(&audio, left, right, 256)) {
            printf("\nAudio playback failed\n");
            break;
        }
        PrintRMS();
    }

    ReleaseKeyboard(v, keys, nk);
    for (int i = 0; i < 32; i++) {
        VirusProcessBlock(v, left, right, 256);
        MMAudio_PlayAudio(&audio, left, right, 256);
    }
    MMAudio_Close(&audio);
    VirusClose(v);
    printf("\nStopped.\n");
    return 0;
}
