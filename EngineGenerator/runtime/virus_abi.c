#include "virus_abi.h"
#include "snow_boot.h"
#include "virus_params.h"

#include <stdlib.h>
#include <string.h>

extern const uint32_t snow_firmware_words[];
extern const size_t snow_firmware_word_count;

#define VIRUS_RING_CAPACITY 16384u
#define VIRUS_RING_MASK (VIRUS_RING_CAPACITY - 1u)
#define VIRUS_MAX_INIT_INSTRUCTIONS UINT64_C(400000000)
#define VIRUS_MAX_AUDIO_INSTRUCTIONS UINT64_C(4000000000)

struct VirusInstance {
    SnowAotState state;
    SnowBootBus bus;

    uint32_t *p_words;
    uint32_t *x_words;
    uint32_t *y_words;
    uint32_t *external_words;
    uint32_t *startup_words;

    uint32_t sample_rate;
    uint32_t dsp_clock_hz;
    uint32_t cycles_per_slot;
    uint64_t instructions;
    uint64_t next_slot_instruction;
    uint32_t slot_phase;
    int32_t pending_left;
    int32_t pending_left2;
    int32_t pending_input_right;
    uint32_t last_pctl;

    int32_t *input_left;
    int32_t *input_right;
    uint32_t input_read;
    uint32_t input_write;

    int32_t *output_left;
    int32_t *output_right;
    int32_t *output2_left;
    int32_t *output2_right;
    uint32_t output_read;
    uint32_t output_write;
    uint32_t output_source;

    uint32_t max_block_frames;
    uint32_t booted;

    VirusParams *params;
    VirusDiagnostics diagnostics;
    struct BootImage *boot_image;
};

/* A full single replaces the DSP program state. Reusing a fragmented
 * firmware heap can make the allocator walk past its free list at $53add
 * and hand a program address to the DMA clear routine. Keep the warmed
 * state per instance so switching singles never boots or allocates on
 * the audio thread. All pointers remain owned by the live instance. */
struct BootImage {
    VirusInstance core;
    uint32_t words[];
};

static void transfer_banks(VirusInstance *v, int restore) {
    SnowAotMemory banks[] = {v->state.p_memory, v->state.memory[0],
        v->state.memory[1], v->state.memory[2], v->state.extra_x_memory};
    uint32_t *p = v->boot_image->words;
    for (size_t i = 0; i < sizeof banks / sizeof banks[0]; ++i) {
        size_t bytes = banks[i].count * sizeof(*p);
        if (restore) memcpy(banks[i].words, p, bytes);
        else memcpy(p, banks[i].words, bytes);
        p += banks[i].count;
    }
}

static void restore_single(VirusInstance *v) {
    VirusDiagnostics diagnostics = v->diagnostics;
    uint32_t source = v->output_source;
    *v = v->boot_image->core;
    transfer_banks(v, 1);
    v->diagnostics = diagnostics;
    v->output_source = source;
    /* Ring storage is reused and no longer contains the boot samples. */
    v->output_read = v->output_write;
    v->input_read = v->input_write;
}

static uint32_t dsp_clock_from_pctl(uint32_t pctl) {
    if (!pctl) return 131000000u;
    uint32_t pd = ((pctl >> 20) & 15u) + 1u;
    uint32_t df = 1u << ((pctl >> 12) & 3u);
    uint32_t mf = (pctl & 0xfffu) + 1u;
    /* The Snow board feeds the DSP from a 12 MHz oscillator; PCTL multiplies
     * it by mf / (pd * df). */
    return (uint32_t)((uint64_t)12000000u * mf / ((uint64_t)pd * df));
}

static void update_clock(VirusInstance *instance) {
    uint32_t hz = dsp_clock_from_pctl(instance->bus.pll_control);
    uint32_t per_slot;
    if (!hz) hz = 131000000u;
    if (instance->sample_rate) {
        per_slot = hz / (instance->sample_rate * 2u);
        if (!per_slot) per_slot = 1;
    } else {
        per_slot = 0;
    }
    instance->dsp_clock_hz = hz;
    instance->cycles_per_slot = per_slot;
}

static uint32_t ring_count(uint32_t write, uint32_t read) {
    return write - read;
}

static int submit_params(void *context, const uint32_t *words, size_t count) {
    VirusInstance *instance = context;
    if (!instance || !words || count > SNOW_HOST_CAPACITY - instance->bus.host_rx_count)
        return 1;
    /* The real STM32 host writes parameter and MIDI data with HF1 set
     * (host flags 0,1), not HF0. */
    return SnowHostSubmit(&instance->bus, words, (unsigned)count, 2) ? 0 : 1;
}

static void drain_host(VirusInstance *instance) {
    uint32_t word;
    while (SnowHostRead(&instance->bus, &word)) {
        /* Host status/parameter channel; consumed and discarded. */
    }
}

static void tick_slot(VirusInstance *instance) {
    SnowEsaiWordSlot slot0, slot1;
    int32_t input[4] = {0, 0, 0, 0};
    uint32_t rx_slot = instance->bus.esai[0].rx_slot;
    int receivers = (instance->bus.esai[0].control[3] & 0xfu) != 0;
    if (receivers && rx_slot == 0) {
        if (ring_count(instance->input_write, instance->input_read)) {
            instance->pending_left = instance->input_left[instance->input_read & VIRUS_RING_MASK];
            instance->pending_input_right = instance->input_right[instance->input_read & VIRUS_RING_MASK];
            ++instance->input_read;
        } else {
            instance->pending_left = 0;
            instance->pending_input_right = 0;
        }
        input[0] = instance->pending_left;
    } else if (receivers && rx_slot == 1) {
        input[0] = instance->pending_input_right;
    }
    SnowEsaiTransmitSlot(&instance->bus.esai[0], &slot0);
    SnowEsaiTransmitSlot(&instance->bus.esai[1], &slot1);
    SnowEsaiReceiveSlot(&instance->bus.esai[0], (const uint32_t *)input);
    SnowEsaiReceiveSlot(&instance->bus.esai[1], (const uint32_t *)input);
    if (slot0.tx_slot == 0) {
        instance->pending_left = (int32_t)(int32_t)(slot0.words[0] << 8) >> 8;
        instance->pending_left2 = (int32_t)(int32_t)(slot1.words[0] << 8) >> 8;
    }
    if (slot0.tx_slot == 1) {
        uint32_t write = instance->output_write;
        instance->output_left[write & VIRUS_RING_MASK] = instance->pending_left;
        instance->output_right[write & VIRUS_RING_MASK] = (int32_t)(int32_t)(slot0.words[0] << 8) >> 8;
        instance->output2_left[write & VIRUS_RING_MASK] = instance->pending_left2;
        instance->output2_right[write & VIRUS_RING_MASK] = (int32_t)(int32_t)(slot1.words[0] << 8) >> 8;
        instance->output_write = write + 1;
    }
    instance->slot_phase = slot0.tx_slot;
}

static int advance(VirusInstance *instance, uint32_t frames, uint64_t max_instructions) {
    uint64_t start_instructions = instance->instructions;
    while (ring_count(instance->output_write, instance->output_read) < frames) {
        while (instance->instructions >= instance->next_slot_instruction) {
            tick_slot(instance);
            instance->next_slot_instruction += instance->cycles_per_slot;
        }
        uint32_t slice = (uint32_t)(instance->next_slot_instruction - instance->instructions);
        if (slice > 200000u) slice = 200000u;
        if (!slice) slice = 1;
        int status = SnowBootRun(&instance->state, &instance->bus, slice);
        uint64_t executed = slice - instance->state.instructions_left;
        instance->instructions += executed;
        drain_host(instance);
        if (instance->bus.pll_control != instance->last_pctl) {
            instance->last_pctl = instance->bus.pll_control;
            update_clock(instance);
            if (instance->next_slot_instruction <= instance->instructions)
                instance->next_slot_instruction = instance->instructions + instance->cycles_per_slot;
        }
        if (status != SNOW_AOT_BUDGET && status != SNOW_AOT_INTERRUPT_CHECK && status != SNOW_AOT_ESAI_WAIT) {
            instance->diagnostics.code = VIRUS_ERR_DSP;
            instance->diagnostics.pc = instance->state.pc;
            instance->diagnostics.address = instance->state.mmio_address & 0xffffff;
            instance->diagnostics.space = (instance->state.mmio_address >> 24) & 3u;
            instance->diagnostics.instruction = instance->state.mmio_value;
            return VIRUS_ERR_DSP;
        }
        if (instance->instructions - start_instructions > max_instructions) {
            instance->diagnostics.code = VIRUS_ERR_DSP;
            instance->diagnostics.pc = instance->state.pc;
            instance->diagnostics.address = instance->state.mmio_address & 0xffffff;
            instance->diagnostics.space = (instance->state.mmio_address >> 24) & 3u;
            instance->diagnostics.instruction = instance->state.mmio_value;
            return VIRUS_ERR_DSP;
        }
    }
    return VIRUS_OK;
}

/* HDI08 command stream loader, matching the analysis image reconstruction:
 * command 0/1/2 write P/X/Y, command 3 writes Y with each 24-bit word split
 * into two 12-bit values stored in the high half of two words, command 4 is
 * the terminal jump. External addresses are shared across P/X/Y. */
static int load_stream(VirusInstance *instance, uint32_t *entry_out) {
    const uint32_t *words = snow_firmware_words;
    const size_t words_count = snow_firmware_word_count;
    for (size_t offset = 0; words_count - offset >= 3;) {
        uint32_t command = words[offset];
        uint32_t address = words[offset + 1];
        uint32_t count = words[offset + 2];
        size_t payload = offset + 3;
        if (command == 4) {
            if (payload != words_count || address >= 0x100000) break;
            *entry_out = address;
            return 0;
        }
        int split = command == 3;
        if (command > 3 || count > words_count - payload || address >= 0x100000 ||
            count > (0x100000 - address) / (split ? 2u : 1u)) break;
        for (uint32_t i = 0; i < count; i++) {
            uint32_t word = words[payload + i];
            if (split) {
                uint32_t a0 = address + i * 2;
                uint32_t a1 = a0 + 1;
                uint32_t w0 = (word >> 12) << 12;
                uint32_t w1 = (word & 0xfff) << 12;
                if (a0 >= 0x20000) instance->external_words[a0 - 0x20000] = w0;
                else instance->y_words[a0] = w0;
                if (a1 >= 0x20000) instance->external_words[a1 - 0x20000] = w1;
                else instance->y_words[a1] = w1;
            } else {
                uint32_t a = address + i;
                if (a >= 0x20000) instance->external_words[a - 0x20000] = word;
                else if (command == 0) instance->p_words[a] = word;
                else if (command == 1) instance->x_words[a] = word;
                else instance->y_words[a] = word;
            }
        }
        offset = payload + count;
    }
    return -1;
}

static void destroy_instance(VirusInstance *instance) {
    if (!instance) return;
    free(instance->boot_image);
    VirusParamsDestroy(instance->params);
    free(instance->p_words);
    free(instance->x_words);
    free(instance->y_words);
    free(instance->external_words);
    free(instance->startup_words);
    free(instance->input_left);
    free(instance->input_right);
    free(instance->output_left);
    free(instance->output_right);
    free(instance->output2_left);
    free(instance->output2_right);
    free(instance);
}

VirusInstance *VirusInit(const VirusConfig *config) {
    if (!config || config->abi_version != VIRUS_ABI_VERSION) return NULL;
    if (!config->sample_rate || config->sample_rate < 8000 || config->sample_rate > 192000) return NULL;
    uint32_t max_block = config->max_block_frames ? config->max_block_frames : 4096u;
    if (max_block > VIRUS_RING_CAPACITY) max_block = VIRUS_RING_CAPACITY;

    VirusInstance *instance = calloc(1, sizeof(*instance));
    if (!instance) return NULL;
    instance->sample_rate = config->sample_rate;
    instance->max_block_frames = max_block;
    instance->p_words = calloc(0x20000, sizeof(uint32_t));
    instance->x_words = calloc(0x20000, sizeof(uint32_t));
    instance->y_words = calloc(0x20000, sizeof(uint32_t));
    instance->external_words = calloc(0xe0000, sizeof(uint32_t));
    instance->startup_words = calloc(0x41000, sizeof(uint32_t));
    instance->input_left = calloc(VIRUS_RING_CAPACITY, sizeof(int32_t));
    instance->input_right = calloc(VIRUS_RING_CAPACITY, sizeof(int32_t));
    instance->output_left = calloc(VIRUS_RING_CAPACITY, sizeof(int32_t));
    instance->output_right = calloc(VIRUS_RING_CAPACITY, sizeof(int32_t));
    instance->output2_left = calloc(VIRUS_RING_CAPACITY, sizeof(int32_t));
    instance->output2_right = calloc(VIRUS_RING_CAPACITY, sizeof(int32_t));
    if (!instance->p_words || !instance->x_words || !instance->y_words || !instance->external_words ||
        !instance->startup_words || !instance->input_left || !instance->input_right ||
        !instance->output_left || !instance->output_right ||
        !instance->output2_left || !instance->output2_right) {
        destroy_instance(instance);
        return NULL;
    }

    uint32_t entry = 0;
    if (load_stream(instance, &entry) != 0) {
        destroy_instance(instance);
        return NULL;
    }

    SnowAotState *state = &instance->state;
    state->pc = entry;
    state->memory[0].words = instance->x_words;
    state->memory[0].count = 0x20000;
    state->memory[1].words = instance->y_words;
    state->memory[1].count = 0x20000;
    state->memory[2].words = instance->external_words;
    state->memory[2].count = 0xe0000;
    state->p_memory.words = instance->p_words;
    state->p_memory.count = 0x20000;
    state->extra_x_base = 0x8f0000;
    state->extra_x_memory.words = instance->startup_words;
    state->extra_x_memory.count = 0x41000;
    state->verify_program_words = 1;

    update_clock(instance);
    if (!instance->cycles_per_slot) {
        destroy_instance(instance);
        return NULL;
    }
    instance->next_slot_instruction = instance->cycles_per_slot;

    if (VirusParamsCreate(&instance->params, submit_params, instance) != VIRUS_PARAMS_OK) {
        destroy_instance(instance);
        return NULL;
    }

    /* Run the firmware through its initialization until the ESAI path has
     * produced audio frames and the MIDI/HDI08 service is live. */
    int status = advance(instance, 64, VIRUS_MAX_INIT_INSTRUCTIONS);
    if (status != VIRUS_OK) {
        destroy_instance(instance);
        return NULL;
    }
    for (uint32_t remaining = instance->sample_rate / 5; remaining;) {
        uint32_t frames = remaining > 256u ? 256u : remaining;
        if (advance(instance, frames, VIRUS_MAX_INIT_INSTRUCTIONS) != VIRUS_OK) {
            destroy_instance(instance);
            return NULL;
        }
        instance->output_read += frames;
        remaining -= frames;
    }
    instance->booted = 1;
    size_t words = state->p_memory.count + state->memory[0].count +
        state->memory[1].count + state->memory[2].count + state->extra_x_memory.count;
    instance->boot_image = malloc(sizeof(struct BootImage) + words * sizeof(uint32_t));
    if (!instance->boot_image) {
        destroy_instance(instance);
        return NULL;
    }
    instance->boot_image->core = *instance;
    transfer_banks(instance, 0);
    return instance;
}

void VirusClose(VirusInstance *instance) {
    destroy_instance(instance);
}

int VirusProcessBlock(VirusInstance *instance, float *left, float *right, uint32_t frames) {
    if (!instance || !left || !right) return VIRUS_ERR_ARGUMENT;
    if (frames > instance->max_block_frames) return VIRUS_ERR_BLOCK_TOO_LARGE;
    if (!instance->booted) return VIRUS_ERR_STATE;
    uint32_t done = 0;
    const int32_t *src_left = instance->output_source ? instance->output2_left : instance->output_left;
    const int32_t *src_right = instance->output_source ? instance->output2_right : instance->output_right;
    while (done < frames) {
        uint32_t available = ring_count(instance->output_write, instance->output_read);
        while (available && done < frames) {
            uint32_t read = instance->output_read & VIRUS_RING_MASK;
            left[done] = (float)src_left[read] / 8388608.0f;
            right[done] = (float)src_right[read] / 8388608.0f;
            ++instance->output_read;
            ++done;
            --available;
        }
        if (done == frames) break;
        uint32_t needed = frames - done;
        for (uint32_t i = 0; i < needed; i++) {
            uint32_t write = instance->input_write & VIRUS_RING_MASK;
            instance->input_left[write] = 0;
            instance->input_right[write] = 0;
            ++instance->input_write;
        }
        int status = advance(instance, needed, VIRUS_MAX_AUDIO_INSTRUCTIONS);
        if (status != VIRUS_OK) return status;
    }
    return VIRUS_OK;
}

int VirusSetOutputSource(VirusInstance *instance, uint32_t source) {
    if (!instance || source > 1) return VIRUS_ERR_ARGUMENT;
    instance->output_source = source;
    return VIRUS_OK;
}

int VirusProcessMidi(VirusInstance *instance, const uint8_t *bytes, uint32_t count) {
    if (!instance || (!bytes && count)) return VIRUS_ERR_ARGUMENT;
    uint32_t words[64];
    uint32_t offset = 0;
    while (offset < count) {
        uint32_t batch = count - offset;
        if (batch > 64) batch = 64;
        if (batch > SNOW_HOST_CAPACITY - instance->bus.host_rx_count) batch = SNOW_HOST_CAPACITY - instance->bus.host_rx_count;
        if (!batch) return VIRUS_ERR_MIDI_FULL;
        for (uint32_t i = 0; i < batch; i++)
            words[i] = ((uint32_t)bytes[offset + i] << 16) | 0xffffu;
        if (!SnowHostSubmit(&instance->bus, words, batch, 2)) return VIRUS_ERR_MIDI_FULL;
        offset += batch;
    }
    return VIRUS_OK;
}

int VirusLoadParams(VirusInstance *instance, const uint8_t *data, size_t size) {
    if (!instance || !instance->params) return VIRUS_ERR_ARGUMENT;
    //if (data && size == 512 && (data[0] == 8 || data[0] == 9))
    //    restore_single(instance);
    int result = LoadParams(instance->params, data, size);
    return result == VIRUS_PARAMS_OK ? VIRUS_OK :
        result == VIRUS_PARAMS_FORMAT ? VIRUS_ERR_PARAMS_FORMAT : VIRUS_ERR_PARAMS_TRANSPORT;
}

int VirusSaveParams(VirusInstance *instance, uint8_t *output, size_t *size) {
    if (!instance || !instance->params) return VIRUS_ERR_ARGUMENT;
    int result = SaveParams(instance->params, output, size);
    return result == VIRUS_PARAMS_OK ? VIRUS_OK :
        result == VIRUS_PARAMS_BUFFER ? VIRUS_ERR_BLOCK_TOO_LARGE : VIRUS_ERR_PARAMS_TRANSPORT;
}

int VirusChangeParam(VirusInstance *instance, uint8_t page, uint8_t part, uint8_t number, uint8_t value) {
    if (!instance || !instance->params) return VIRUS_ERR_ARGUMENT;
    int result = ChangeParam(instance->params, page, part, number, value);
    return result == VIRUS_PARAMS_OK ? VIRUS_OK : VIRUS_ERR_PARAMS_TRANSPORT;
}

int VirusGetDiagnostics(VirusInstance *instance, VirusDiagnostics *diagnostics) {
    if (!instance || !diagnostics) return VIRUS_ERR_ARGUMENT;
    *diagnostics = instance->diagnostics;
    memset(&instance->diagnostics, 0, sizeof(instance->diagnostics));
    return VIRUS_OK;
}
