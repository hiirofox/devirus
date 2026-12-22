#include "virus_params.h"
#include <stdlib.h>
#include <string.h>

enum { PARTS = 5, PAGES = 6, PARAMETERS = 128, SLOTS = PARTS * PAGES * PARAMETERS };
enum { EMPTY = 255, HEADER = 4, TUPLE = 4 };
static const uint8_t magic[HEADER] = {'V', 'S', 'P', '1'};

struct VirusParams {
    VirusParamsSubmit submit;
    void *context;
    int raw_single;
    uint8_t values[SLOTS];
};

static int slot(uint8_t page, uint8_t part, uint8_t number, uint8_t value) {
    if (page < 0x6e || page > 0x73 || (part > 3 && part != 0x40) ||
        number >= PARAMETERS || value >= 128) return -1;
    return ((page - 0x6e) * PARTS + (part == 0x40 ? 4 : part)) * PARAMETERS + number;
}

static void message(uint32_t *words, uint8_t page, uint8_t part, uint8_t number, uint8_t value) {
    words[0] = UINT32_C(0xf4f400) | page;
    words[1] = ((uint32_t)part << 16) | ((uint32_t)number << 8) | value;
}

void VirusParamsSetRawSingle(VirusParams *params, int raw) {
    params->raw_single = raw;
}

int VirusParamsCreate(VirusParams **out, VirusParamsSubmit submit, void *context) {
    if (!out) return VIRUS_PARAMS_ARGUMENT;
    *out = NULL;
    if (!submit) return VIRUS_PARAMS_ARGUMENT;
    VirusParams *params = malloc(sizeof(*params));
    if (!params) return VIRUS_PARAMS_MEMORY;
    params->submit = submit;
    params->context = context;
    params->raw_single = 0;
    memset(params->values, EMPTY, sizeof(params->values));
    *out = params;
    return VIRUS_PARAMS_OK;
}

void VirusParamsDestroy(VirusParams *params) {
    free(params);
}

int ChangeParam(VirusParams *params, uint8_t page, uint8_t part, uint8_t number, uint8_t value) {
    int index = slot(page, part, number, value);
    if (!params || index < 0) return VIRUS_PARAMS_ARGUMENT;
    uint32_t words[2];
    message(words, page, part, number, value);
    if (params->submit(params->context, words, 2)) return VIRUS_PARAMS_TRANSPORT;
    params->values[index] = value;
    return VIRUS_PARAMS_OK;
}

int SaveParams(const VirusParams *params, uint8_t *output, size_t *size) {
    if (!params || !size) return VIRUS_PARAMS_ARGUMENT;
    size_t required = HEADER;
    for (size_t index = 0; index < SLOTS; ++index)
        if (params->values[index] != EMPTY) required += TUPLE;
    size_t capacity = output ? *size : 0;
    *size = required;
    if (!output) return VIRUS_PARAMS_OK;
    if (capacity < required) return VIRUS_PARAMS_BUFFER;

    memcpy(output, magic, HEADER);
    size_t offset = HEADER;
    for (size_t index = 0; index < SLOTS; ++index) {
        if (params->values[index] == EMPTY) continue;
        size_t group = index / PARAMETERS;
        size_t part = group % PARTS;
        output[offset++] = (uint8_t)(0x6e + group / PARTS);
        output[offset++] = (uint8_t)(part == 4 ? 0x40 : part);
        output[offset++] = (uint8_t)(index % PARAMETERS);
        output[offset++] = params->values[index];
    }
    return VIRUS_PARAMS_OK;
}

int LoadParams(VirusParams *params, const uint8_t *data, size_t size) {
    if (!params || !data) return VIRUS_PARAMS_ARGUMENT;
    if (size == 512 && (data[0] == 8 || data[0] == 9)) {
        // Queue channel 1 All Sound Off and single dump atomically.
        uint32_t words[176] = {0xb0ffff, 0x78ffff, 0x00ffff, 0xf47555, 0x104000};
        const unsigned skip = params->raw_single ? 3 : 0;
        for (size_t i = 0; i < size; i++) words[5 + i / 3] |= (uint32_t)data[i] << (16 - 8 * (i % 3));
        if (params->submit(params->context, words + skip, 176 - skip)) return VIRUS_PARAMS_TRANSPORT;
        memset(params->values, EMPTY, sizeof(params->values));
        return VIRUS_PARAMS_OK;
    }
    if (size < HEADER || size > HEADER + TUPLE * SLOTS || (size - HEADER) % TUPLE ||
        memcmp(data, magic, HEADER)) return VIRUS_PARAMS_FORMAT;
    size_t tuples = (size - HEADER) / TUPLE;
    if (!tuples) return VIRUS_PARAMS_OK;

    uint8_t changes[SLOTS];
    memset(changes, EMPTY, sizeof(changes));
    for (size_t offset = HEADER; offset < size; offset += TUPLE) {
        int index = slot(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
        if (index < 0 || changes[index] != EMPTY) return VIRUS_PARAMS_FORMAT;
        changes[index] = data[offset + 3];
    }
    uint32_t *words = malloc(tuples * 2 * sizeof(*words));
    if (!words) return VIRUS_PARAMS_MEMORY;
    for (size_t i = 0; i < tuples; ++i) {
        const uint8_t *tuple = data + HEADER + i * TUPLE;
        message(words + 2 * i, tuple[0], tuple[1], tuple[2], tuple[3]);
    }
    int rejected = params->submit(params->context, words, tuples * 2);
    free(words);
    if (rejected) return VIRUS_PARAMS_TRANSPORT;
    for (size_t index = 0; index < SLOTS; ++index)
        if (changes[index] != EMPTY) params->values[index] = changes[index];
    return VIRUS_PARAMS_OK;
}

