#include "virus_host.h"
#include <stdio.h>

#define CHECK(x) do { if (!(x)) { fprintf(stderr, "line %d: %s\n", __LINE__, #x); return 1; } } while (0)

typedef struct {
    uint32_t words[VIRUS_HOST_RX];
    unsigned count, reject;
} Sink;

static int send_words(void *ctx, const uint32_t *words, size_t count) {
    Sink *s = ctx;
    if (s->reject || count > VIRUS_HOST_RX - s->count) return 1;
    memcpy(s->words + s->count, words, count * sizeof(*words));
    s->count += (unsigned)count;
    return 0;
}

int main(void) {
    VirusHost h = {0};
    Sink s = {0};
    uint32_t single[VIRUS_HOST_KILL_SINGLE] = {0xb0ffff,0x78ffff,0x00ffff,0xf47555,0x104000};
    const uint32_t edit[] = {0xf4f470,0x400101};
    const uint8_t midi[] = {0x80,60,0,0x90,60,120};
    h.midi_head = VIRUS_HOST_MIDI - 2;
    CHECK(!VirusHostMidi(&h, midi, 6, &s, send_words));
    CHECK(VirusHostMidi(&h, midi, VIRUS_HOST_MIDI, &s, send_words));
    CHECK(h.midi_count == 6 && s.count == 0);
    CHECK(!VirusHostParams(&h, single, VIRUS_HOST_KILL_SINGLE, &s, send_words, 0));
    CHECK(h.waiting && h.sent == 1 && s.count == VIRUS_HOST_KILL_SINGLE);
    s.count = 0;
    VirusHostPump(&h, &s, send_words, 0, 1);
    CHECK(!s.count && h.midi_count == 6);

    /* Captured Snow sequence: preset header interrupts a two-word report. */
    VirusHostTx(&h, 0xf50000);
    VirusHostTx(&h, 0);
    VirusHostTx(&h, 0xf400f4);
    for (unsigned n = 0; n < 170; ++n) VirusHostTx(&h, n ? 0xf4f4f4 : 0xf400f4);
    CHECK(h.waiting && h.reply_left == 1);
    VirusHostTx(&h, 0);
    CHECK(!h.waiting && h.acknowledged == 1);
    s.reject = 1;
    VirusHostPump(&h, &s, send_words, 0, 1);
    CHECK(h.midi_count == 6);
    s.reject = 0;
    VirusHostPump(&h, &s, send_words, 0, 1);
    CHECK(s.count == 6 && !h.midi_count);
    for (unsigned i = 0; i < 6; ++i)
        CHECK(s.words[i] == (((uint32_t)midi[i] << 16) | 0xffffu));

    CHECK(!VirusHostParams(&h, single, VIRUS_HOST_KILL_SINGLE, &s, send_words, s.count));
    single[5] = 123;
    CHECK(!VirusHostParams(&h, single, VIRUS_HOST_KILL_SINGLE, &s, send_words, s.count));
    CHECK(h.used == VIRUS_HOST_KILL_SINGLE && h.sent == 1);
    CHECK(!VirusHostParams(&h, edit, 2, &s, send_words, s.count));
    CHECK(!VirusHostParams(&h, single, VIRUS_HOST_KILL_SINGLE, &s, send_words, s.count));
    s.count = 0;
    VirusHostPump(&h, &s, send_words, 0, 1);
    CHECK(s.words[5] == 123 && h.sent == 2);
    VirusHostTx(&h, 0xf50000);
    VirusHostTx(&h, 0xf4f4f4);
    s.count = 0;
    VirusHostPump(&h, &s, send_words, 0, 1);
    CHECK(s.count == 2 && s.words[0] == edit[0]);
    s.count = 0;
    VirusHostPump(&h, &s, send_words, 0, 1);
    VirusHostTx(&h, 0xf4f4f4);
    CHECK(!h.used && h.sent == 3 && h.acknowledged == 3);
    h.raw = 1;
    s.count = 0;
    CHECK(!VirusHostMidi(&h, midi, 6, &s, send_words) && s.count == 6);
    CHECK(!VirusHostParams(&h, single + 3, VIRUS_HOST_SINGLE, &s, send_words, s.count));
    CHECK(s.words[6] == 0xf47555 && !h.waiting);
    puts("Snow host protocol OK");
    return 0;
}
