// Compile with -Iengine and link engine/native/lib/virus_abi.lib. Include the
// private ABI implementation to verify the FIFO bound without adding exports.
#include "virus_abi.c"
#include <stdio.h>

#define CHECK(x) do { if (!(x)) { fprintf(stderr, "%d: %s\n", __LINE__, #x); exit(1); } } while (0)
enum { frames = 3 * VIRUS_RING_CAPACITY + 17 };
static float reference[2][frames], actual[2][frames];
static unsigned peak;

static void render(float out[2][frames], const unsigned *blocks, unsigned count) {
    VirusConfig cfg = {VIRUS_ABI_VERSION, 44100, VIRUS_RING_CAPACITY, 0, NULL};
    VirusInstance *v = VirusInit(&cfg);
    CHECK(v);
    const uint8_t note[] = {0x90, 60, 105};
    CHECK(VirusProcessMidi(v, note, sizeof note) == VIRUS_OK);
    for (unsigned pos = 0, i = 0; pos < frames; ++i) {
        unsigned n = blocks[i % count];
        if (n > frames - pos) n = frames - pos;
        CHECK(VirusProcessBlock(v, out[0]+pos, out[1]+pos, n) == VIRUS_OK);
        unsigned queued = ring_count(v->output_write, v->output_read);
        CHECK(queued <= VIRUS_LOOKAHEAD_FRAMES);
        CHECK(!v->state.host_exit_pending && !v->state.irq_depth);
        if (queued > peak) peak = queued;
        pos += n;
    }
    VirusClose(v);
}

int main(void) {
    const unsigned full[] = {VIRUS_RING_CAPACITY};
    const unsigned mixed[] = {1, 2, 3, 32, 441, 7, 64, 255, 128, 512};
    render(reference, full, 1);
    render(actual, mixed, sizeof mixed / sizeof *mixed);
    unsigned active = 0;
    for (unsigned i = 0; i < frames; i++) active += reference[0][i] != 0 || reference[1][i] != 0;
    CHECK(active);
    CHECK(!memcmp(reference, actual, sizeof actual));
    printf("Host yield: %u stereo frames, peak spare frames %u, identical PCM\n", frames, peak);
}
