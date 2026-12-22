#include "trace.h"
#include <inttypes.h>
#include <stdio.h>

/* The mintest frontend and replay both drive a single DSP on a single thread. */
enum { history_size = 64, word_size = 64 };
static struct {
    uint32_t from, to, budget, left;
    int status;
} history[history_size];
static uint64_t slices, mismatches, sequence, frame;
static const char *operation = "init";
static struct {
    uint32_t pc, actual, compiled;
    uint64_t count;
} words[word_size];
static unsigned word_count;
static struct {
    uint32_t writer, target, old, value;
    uint64_t sequence, slice, changes;
} writes[word_size];
static unsigned write_count;

// Keep the latest shared-bank writer even for large DMA transfers.
static struct { uint32_t writer, old, value, valid; } last_store[0x100000];
void SnowTraceStore(uint32_t writer, uint32_t address, uint32_t old, uint32_t value) {
    if (address >= 0x100000) return;
    last_store[address].writer = writer;
    last_store[address].old = old;
    last_store[address].value = value;
    last_store[address].valid = 1;
}

void SnowDebugProgramWrite(uint32_t writer, uint32_t target, uint32_t old, uint32_t value) {
    unsigned i = 0;
    while (i < write_count && writes[i].target != target) ++i;
    if (i == write_count) {
        if (write_count == word_size) return;
        ++write_count;
    }
    writes[i].writer = writer;
    writes[i].target = target;
    writes[i].old = old;
    writes[i].value = value;
    writes[i].sequence = sequence;
    writes[i].slice = slices;
    ++writes[i].changes;
}

static void print_write(unsigned i) {
    fprintf(stderr, "[p-write] writer=%06x target=%06x %06x->%06x seq=%" PRIu64
        " slice=%" PRIu64 " changes=%" PRIu64 "\n", writes[i].writer, writes[i].target,
        writes[i].old, writes[i].value, writes[i].sequence, writes[i].slice, writes[i].changes);
}

static const char *status_name(int status) {
    static const char *const names[] = {
        "BUDGET", "UNSUPPORTED", "UNMAPPED", "MMIO", "RESET", "MMIO_BIT",
        "MMIO_BRANCH", "INTERRUPT_CHECK", "ESAI_WAIT", "INTERRUPT_PENDING", "MMIO_READ", "MMIO_EA", "DEBUG_TRAP", "CODE_CHANGED"
    };
    return (unsigned)status < sizeof names / sizeof *names ? names[status] : "UNKNOWN";
}

void SnowDebugOperation(const char *kind, uint64_t id, uint64_t audio_frame) {
    operation = kind;
    sequence = id;
    frame = audio_frame;
}

int SnowDebugAotRun(SnowAotState *s, uint32_t budget) {
    const uint32_t from = s->pc;
    const int status = SnowAotRun(s, budget);
    const unsigned slot = (unsigned)(slices++ % history_size);
    history[slot].from = from;
    history[slot].to = s->pc;
    history[slot].budget = budget;
    history[slot].left = s->instructions_left;
    history[slot].status = status;
    return status;
}

void SnowDebugMismatch(uint32_t pc, uint32_t actual, uint32_t compiled,
                       const char *path, const SnowAotState *s) {
    ++mismatches;
    if (pc < 0x100000 && last_store[pc].valid && last_store[pc].value == actual)
        fprintf(stderr, "[store] source=%s writer=%06x target=%06x old=%06x new=%06x\n",
            last_store[pc].writer == UINT32_MAX ? "DMA" : "CPU",
            last_store[pc].writer, pc, last_store[pc].old, actual);
    for (unsigned i = 0; i < word_count; ++i) {
        if (words[i].pc == pc && words[i].actual == actual) {
            ++words[i].count;
            return;
        }
    }
    if (word_count == word_size) return;
    words[word_count].pc = pc;
    words[word_count].actual = actual;
    words[word_count].compiled = compiled;
    words[word_count++].count = 1;
    fprintf(stderr, "[p-word] op=%s seq=%" PRIu64 " frame=%" PRIu64
        " entry=%s pc=%06x actual=%06x compiled=%06x sr=%06x sp=%x sc=%x\n",
        operation, sequence, frame, path, pc, actual, compiled, s->sr, s->sp, s->sc);
    for (unsigned i = 0; i < write_count; ++i)
        if (writes[i].target == pc) print_write(i);
}

void SnowDebugSummary(void) {
    fprintf(stderr, "[summary] aot_slices=%" PRIu64 " p_word_mismatches=%" PRIu64 " (entry observations, not retired instructions)\n", slices, mismatches);
    for (unsigned i = 0; i < word_count; ++i)
        fprintf(stderr, "[p-word-count] pc=%06x actual=%06x compiled=%06x hits=%" PRIu64 "\n",
            words[i].pc, words[i].actual, words[i].compiled, words[i].count);
}

void SnowDebugDump(const char *reason, const SnowAotState *s, const SnowBootBus *bus) {
    if (!s || !bus) return;
    fprintf(stderr, "\n[dsp-stop] %s op=%s seq=%" PRIu64 " frame=%" PRIu64
        " pc=%06x pword=%08x pnext=%08x sr=%06x omr=%06x left=%u\n",
        reason, operation, sequence, frame, s->pc, SnowDebugProgramWord(s, s->pc),
        SnowDebugProgramWord(s, s->pc + 1), s->sr, s->omr, s->instructions_left);
    fprintf(stderr, "[dsp-state] sp=%x sc=%x la=%06x lc=%06x rep=%u event_next=%06x event_target=%06x"
        " scratch_addr=%08x scratch_value=%08x A=%014" PRIx64 " B=%014" PRIx64 "\n",
        s->sp, s->sc, s->la, s->lc, s->rep_cycles_left, s->event_next_pc, s->event_target_pc,
        s->mmio_address, s->mmio_value, s->accumulators[0], s->accumulators[1]);
    for (unsigned i = 0; i < 8; ++i)
        fprintf(stderr, "[agu] R%u=%06x N%u=%06x M%u=%06x\n", i, s->registers[16 + i], i, s->registers[24 + i], i, s->modifiers[i]);
    for (unsigned i = 0; i < 16; ++i)
        fprintf(stderr, "[stack] %2u=%012" PRIx64 "%s\n", i, s->stack[i], i == (s->sp & 15u) ? " top" : "");
    fprintf(stderr, "[bus] clock=%" PRIu64 " vector=%06x timer_pending=%x dma_pending=%x host_rx=%u host_wait=%u\n",
        bus->clock, bus->interrupt_vector_offset, bus->timer_pending, bus->dma_interrupt,
        bus->host_rx_count, bus->host_rx_wait);
    for (unsigned i = 0; i < write_count; ++i) print_write(i);
    for (uint64_t i = slices > history_size ? slices - history_size : 0; i < slices; ++i) {
        const unsigned slot = (unsigned)(i % history_size);
        fprintf(stderr, "[slice] #%-10" PRIu64 " %06x -> %06x budget=%u left=%u status=%d/%s\n", i,
            history[slot].from, history[slot].to, history[slot].budget, history[slot].left,
            history[slot].status, status_name(history[slot].status));
    }
    fflush(stderr);
}
