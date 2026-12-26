#ifndef VIRUS_HOST_H
#define VIRUS_HOST_H

#include <stdint.h>
#include <stddef.h>
#include <string.h>

/* Snow host controller. All calls, including DSP TX and audio callbacks,
 * are serialized on the instance's render thread. No allocation in render.
 * Both transports use HF0=0, HF1=1. The transport accepts a whole packet
 * or leaves its FIFO unchanged. */
typedef int (*VirusHostWrite)(void *, const uint32_t *, size_t);
enum {
    VIRUS_HOST_MIDI = 8192,
    VIRUS_HOST_COMMANDS = 8192,
    VIRUS_HOST_SINGLE = 173,
    VIRUS_HOST_KILL_SINGLE = 176,
    VIRUS_HOST_RX = 512
};

typedef struct VirusHost {
    uint8_t midi[VIRUS_HOST_MIDI];
    uint32_t midi_head, midi_count;
    /* A single edit-buffer target. Adjacent unsent dumps supersede each
     * other. A parameter edit between dumps is an ordering barrier. */
    uint32_t commands[VIRUS_HOST_COMMANDS];
    uint32_t used, last_dump;
    uint32_t status_left, reply_left;
    uint32_t sent, acknowledged;
    int waiting, raw;
} VirusHost;

static inline void VirusHostTx(VirusHost *h, uint32_t word) {
    /* A Single payload is opaque. Snow can interrupt a status report
     * after just one word, so the next header wins over status_left. */
    if (h->reply_left) {
        if (--h->reply_left) return;
    } else if (word == 0xf50000u) {
        h->status_left = 2;
        return;
    } else if (word == 0xf400f4u) {
        /* TI Single upgrade reply. The VSP1 API saves user edits only. */
        h->status_left = 0;
        h->reply_left = (512 + 2) / 3;
        return;
    } else if (word != 0xf4f4f4u) {
        if (h->status_left) --h->status_left;
        return;
    }
    h->status_left = 0;
    if (h->waiting) {
        h->waiting = 0;
        ++h->acknowledged;
    }
}

static inline int VirusHostMidi(VirusHost *h, const uint8_t *bytes, uint32_t count,
                                void *ctx, VirusHostWrite write) {
    if (!count) return 0;
    if (h->raw) {
        uint32_t packet[VIRUS_HOST_RX];
        if (count > VIRUS_HOST_RX) return 1;
        for (uint32_t i = 0; i < count; ++i) packet[i] = ((uint32_t)bytes[i] << 16) | 0xffffu;
        return write(ctx, packet, count);
    }
    if (count > VIRUS_HOST_MIDI - h->midi_count) return 1;
    const uint32_t tail = (h->midi_head + h->midi_count) % VIRUS_HOST_MIDI;
    const uint32_t first = count < VIRUS_HOST_MIDI - tail ? count : VIRUS_HOST_MIDI - tail;
    memcpy(h->midi + tail, bytes, first);
    memcpy(h->midi, bytes + first, count - first);
    h->midi_count += count;
    return 0;
}

static inline unsigned VirusHostDumpSize(uint32_t first) {
    if (first == 0xf47555u) return VIRUS_HOST_SINGLE;
    if (first == 0xb0ffffu) return VIRUS_HOST_KILL_SINGLE;
    return 0; /* VSP1 parameter edits are pairs starting with F4F4xx. */
}

static inline void VirusHostPump(VirusHost *h, void *ctx, VirusHostWrite write,
                                size_t rx, int audio_tick) {
    if (h->raw || rx >= VIRUS_HOST_RX) return;
    if (h->used && !h->waiting && !h->reply_left) {
        const unsigned dump = VirusHostDumpSize(h->commands[0]);
        unsigned n = dump;
        if (dump) {
            if (rx) return;
        } else {
            while (n < h->used && n + 2 <= VIRUS_HOST_RX - rx &&
                   !VirusHostDumpSize(h->commands[n])) n += 2;
        }
        if (!n || write(ctx, h->commands, n)) return;
        if (dump) {
            h->waiting = 1;
            ++h->sent;
        }
        h->used -= n;
        if (!h->used) h->last_dump = 0;
        else memmove(h->commands, h->commands + n, h->used * sizeof(uint32_t));
        rx += n;
    }

    /* ABI calls have no sample offset. MIDI submitted between two audio
     * ticks becomes due at the next tick. A same-frame Single goes first.
     * Keep a byte stream intact across FIFO backpressure. */
    if (!audio_tick || h->waiting || h->reply_left || h->used || !h->midi_count) return;
    uint32_t packet[64];
    while (h->midi_count && rx < VIRUS_HOST_RX) {
        uint32_t n = h->midi_count < 64 ? h->midi_count : 64;
        if (n > VIRUS_HOST_RX - rx) n = (uint32_t)(VIRUS_HOST_RX - rx);
        for (uint32_t i = 0; i < n; ++i)
            packet[i] = ((uint32_t)h->midi[(h->midi_head + i) % VIRUS_HOST_MIDI] << 16) | 0xffffu;
        if (write(ctx, packet, n)) return;
        h->midi_head = (h->midi_head + n) % VIRUS_HOST_MIDI;
        h->midi_count -= n;
        rx += n;
    }
}

static inline int VirusHostParams(VirusHost *h, const uint32_t *words, size_t count,
                                  void *ctx, VirusHostWrite write, size_t rx) {
    if (!count) return 0;
    if (h->raw) return write(ctx, words, count);
    const unsigned dump = VirusHostDumpSize(words[0]);
    if (dump ? count != dump : (count & 1u)) return 1;
    const unsigned keep = h->used - (dump ? h->last_dump : 0);
    if (count > VIRUS_HOST_COMMANDS - keep) return 1;
    memcpy(h->commands + keep, words, count * sizeof(uint32_t));
    h->used = keep + (unsigned)count;
    h->last_dump = dump;
    VirusHostPump(h, ctx, write, rx, 0);
    return 0;
}

#endif
