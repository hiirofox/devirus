#ifndef VIRUS_PARAMS_H
#define VIRUS_PARAMS_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct VirusParams VirusParams;

/* Atomically enqueue all 24-bit HDI08 RX words with host flags (0, 1).
 * Return zero on acceptance. A nonzero result must leave the queue unchanged.
 * The callback must consume or copy the words before returning. */
typedef int (*VirusParamsSubmit)(void *context, const uint32_t *words, size_t count);

enum {
    VIRUS_PARAMS_OK = 0,
    VIRUS_PARAMS_ARGUMENT = -1,
    VIRUS_PARAMS_BUFFER = -2,
    VIRUS_PARAMS_TRANSPORT = -3,
    VIRUS_PARAMS_MEMORY = -4,
    VIRUS_PARAMS_FORMAT = -5
};

/* A parameter session tracks successfully submitted edits. Calls on one
 * session must be serialized by the host. */
int VirusParamsCreate(VirusParams **out, VirusParamsSubmit submit, void *context);
void VirusParamsDestroy(VirusParams *params);
void VirusParamsSetRawSingle(VirusParams *params, int raw);

/* Pages 0x6e..0x73, Snow parts 0..3 and single edit buffer 0x40.
 * Parameter number and value are unsigned 7-bit. */
int ChangeParam(VirusParams *params, uint8_t page, uint8_t part, uint8_t number, uint8_t value);

/* Save edits as VSP1 (magic followed by page/part/number/value byte tuples).
 * Set *size to capacity before calling. A NULL output queries required size. */
int SaveParams(const VirusParams *params, uint8_t *output, size_t *size);

/* Apply a VSP1 snapshot as an overlay. Unlisted parameter values are retained. */
int LoadParams(VirusParams *params, const uint8_t *data, size_t size);

#ifdef __cplusplus
}
#endif

#endif

