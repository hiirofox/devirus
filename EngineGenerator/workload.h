#ifndef SNOW_WORKLOAD_H
#define SNOW_WORKLOAD_H

#include "virus_abi.h"
#include "virus_presets.h"

enum {
    snow_rate = 44100,
    snow_block = 441,
    snow_preset_runs = 25,
    snow_phase_blocks = 100,
    snow_frames = snow_preset_runs * snow_phase_blocks * snow_block
};
#define SNOW_SEED UINT32_C(0x534e4f57)
#define SNOW_VOICE_COUNT 8
#define SNOW_NOTE_MIN 5
#define SNOW_NOTE_MAX 125
#define SNOW_NOTE_FRAMES (snow_rate * 8 / 10)
typedef void (*SnowPcmSink)(void* context, const float* left, const float* right);
static uint32_t SnowRandom(uint32_t* rng) {
    *rng = *rng * UINT32_C(1664525) + UINT32_C(1013904223);
    return *rng;
}
static unsigned SnowRandomRange(uint32_t* rng, unsigned min, unsigned max) {
    return min + (unsigned)(((uint64_t)SnowRandom(rng) * (max - min + 1)) >> 32);
}
static unsigned SnowRandomPreset(uint32_t* rng) {
    return (unsigned)(((uint64_t)SnowRandom(rng) * VIRUS_PRESET_COUNT) >> 32);
}
static uint8_t SnowNewNote(uint32_t* rng, const uint8_t* active, unsigned skip) {
    for (;;) {
        uint8_t note = (uint8_t)SnowRandomRange(rng, SNOW_NOTE_MIN, SNOW_NOTE_MAX);
        unsigned i;
        for (i = 0; i < SNOW_VOICE_COUNT; ++i)
            if (i != skip && active[i] == note) break;
        if (i == SNOW_VOICE_COUNT) return note;
    }
}
static void SnowMakeIntervals(uint32_t* rng, uint32_t intervals[SNOW_VOICE_COUNT]) {
    for (unsigned i = 0; i < 4; ++i) {
        intervals[i * 2] = SnowRandomRange(rng, 3308, 5512);
        intervals[i * 2 + 1] = 8820 - intervals[i * 2];
    }
    for (unsigned i = SNOW_VOICE_COUNT - 1; i > 0; --i) {
        unsigned j = SnowRandomRange(rng, 0, i);
        uint32_t t = intervals[i];
        intervals[i] = intervals[j];
        intervals[j] = t;
    }
}
static int SnowRenderDiscard(VirusInstance* virus, unsigned frames) {
    float left[snow_block], right[snow_block];
    while (frames) {
        unsigned count = frames > snow_block ? snow_block : frames;
        int rc = VirusProcessBlock(virus, left, right, count);
        if (rc != VIRUS_OK) return rc;
        frames -= count;
    }
    return VIRUS_OK;
}
static int SnowRenderWorkload(VirusInstance* virus, SnowPcmSink sink, void* context) {
    uint32_t rng = SNOW_SEED;
    uint32_t intervals[SNOW_VOICE_COUNT];
    uint32_t starts[SNOW_VOICE_COUNT];
    uint32_t due[SNOW_VOICE_COUNT];
    uint8_t active[SNOW_VOICE_COUNT] = {0};
    float left[snow_block], right[snow_block];
    SnowMakeIntervals(&rng, intervals);
    const VirusPreset* preset = &virus_presets[SnowRandomPreset(&rng)];
    int rc = VirusLoadParams(virus, preset->data, preset->size);
    if (rc != VIRUS_OK) return rc;
    uint32_t frame = 0;
    for (unsigned i = 0; i < SNOW_VOICE_COUNT; ++i) {
        starts[i] = frame;
        active[i] = SnowNewNote(&rng, active, i);
        rc = VirusProcessMidi(virus, (uint8_t[]) { 0x90, active[i], (uint8_t)SnowRandomRange(&rng, 64, 127) }, 3);
        if (rc != VIRUS_OK) return rc;
        if (i < SNOW_VOICE_COUNT - 1) {
            rc = SnowRenderDiscard(virus, intervals[i]);
            if (rc != VIRUS_OK) return rc;
            frame += intervals[i];
        }
    }
    rc = SnowRenderDiscard(virus, SNOW_NOTE_FRAMES - frame);
    if (rc != VIRUS_OK) return rc;
    frame = SNOW_NOTE_FRAMES;
    for (unsigned i = 0; i < SNOW_VOICE_COUNT; ++i)
        due[i] = starts[i] + SNOW_NOTE_FRAMES;
    uint32_t next_preset = frame + snow_rate;
    for (unsigned block = 0; block < snow_preset_runs * snow_phase_blocks; ++block) {
        unsigned offset = 0;
        while (offset < snow_block) {
            for (unsigned i = 0; i < SNOW_VOICE_COUNT; ++i) {
                if (due[i] != frame) continue;
                uint8_t next = SnowNewNote(&rng, active, i);
                uint8_t midi[6] = {
                    0x80, active[i], 0,
                    0x90, next, (uint8_t)SnowRandomRange(&rng, 64, 127)
                };
                rc = VirusProcessMidi(virus, midi, sizeof midi);
                if (rc != VIRUS_OK) return rc;
                active[i] = next;
                due[i] += SNOW_NOTE_FRAMES;
            }
            if (frame == next_preset) {
                preset = &virus_presets[SnowRandomPreset(&rng)];
                rc = VirusLoadParams(virus, preset->data, preset->size);
                if (rc != VIRUS_OK) return rc;
                next_preset += snow_rate;
            }
            unsigned count = snow_block - offset;
            for (unsigned i = 0; i < SNOW_VOICE_COUNT; ++i)
                if (due[i] > frame && count > due[i] - frame)
                    count = due[i] - frame;
            if (next_preset > frame && count > next_preset - frame)
                count = next_preset - frame;
            rc = VirusProcessBlock(virus, left + offset, right + offset, count);
            if (rc != VIRUS_OK) return rc;
            frame += count;
            offset += count;
        }
        if (sink) sink(context, left, right);
    }
    return VIRUS_OK;
}

#endif
