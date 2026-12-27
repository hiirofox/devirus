#ifndef VIRUS_ABI_H
#define VIRUS_ABI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define VIRUS_ABI_VERSION 1u
/* Raw replay: submit immediately without scheduling or automatic All Sound Off. */
#define VIRUS_FLAG_RAW_SINGLE 1u

typedef struct VirusInstance VirusInstance;

/* Creation parameters. abi_version must be VIRUS_ABI_VERSION.
 * sample_rate selects the ESAI word clock (the DSP runs at its firmware PLL
 * rate; the number of instructions per sample period follows from it).
 * max_block_frames is an upper bound accepted by VirusProcessBlock.
 * firmware_path is reserved for ABI compatibility. VirusInit uses the embedded
 * Snow HDI08 command stream. Set firmware_path to NULL. */
typedef struct VirusConfig {
    uint32_t abi_version;
    uint32_t sample_rate;
    uint32_t max_block_frames;
    uint32_t flags;
    const char *firmware_path;
} VirusConfig;

enum {
    VIRUS_OK = 0,
    VIRUS_ERR_ARGUMENT = -1,
    VIRUS_ERR_STATE = -2,
    VIRUS_ERR_MEMORY = -3,
    VIRUS_ERR_FIRMWARE = -4,
    VIRUS_ERR_BLOCK_TOO_LARGE = -5,
    VIRUS_ERR_MIDI_FULL = -6,
    VIRUS_ERR_PARAMS_TRANSPORT = -7,
    VIRUS_ERR_PARAMS_FORMAT = -8,
    VIRUS_ERR_DSP = -9
};

/* Diagnostics filled by the last failed call on this instance. */
typedef struct VirusDiagnostics {
    int32_t code;
    uint32_t pc;           /* DSP program counter at the failure */
    uint32_t address;      /* faulting or last MMIO address, 24-bit word address */
    uint32_t space;        /* 0 = X, 1 = Y, 2 = P, 3 = external */
    uint32_t instruction;  /* opcode or MMIO value when known */
} VirusDiagnostics;

/* Creates an isolated instance. Returns NULL on failure. Instances share no
 * mutable DSP, peripheral or parameter state. */
VirusInstance *VirusInit(const VirusConfig *config);
void VirusClose(VirusInstance *instance);

/* Renders `frames` stereo frames into left/right. Both pointers must be
 * non-NULL and `frames` must not exceed max_block_frames. Audio input is
 * silent; the firmware's DSP sees zero ADC samples. The native engine may
 * retain up to four extra frames to yield at a DSP dispatch boundary.
 * Later MIDI/parameter updates cannot change already rendered samples. */
int VirusProcessBlock(VirusInstance *instance, float *left, float *right, uint32_t frames);

/* Queues MIDI bytes in order for the next available DSP audio frame.
 * A pending Single delays delivery until the DSP reply completes. Returns
 * VIRUS_ERR_MIDI_FULL if the firmware has not drained the queue yet; the call
 * then leaves the queue unchanged and the host should retry later. */
int VirusProcessMidi(VirusInstance *instance, const uint8_t *bytes, uint32_t count);

/* Diagnostic extension: select which ESAI bank's TX0 pair is rendered.
 * 0 = X bank (default), 1 = Y bank. */
int VirusSetOutputSource(VirusInstance *instance, uint32_t source);

/* Parameter snapshot using the firmware's HDI08 parameter protocol.
 * LoadParams applies a VSP1 snapshot, SaveParams writes one, and ChangeParam
 * edits one 7-bit parameter value. A NULL output queries the required size.
 * Full 512-byte Singles (version 8/9) use the live DSP. The controller sends
 * All Sound Off on channel 1, queues the dump ahead of same-frame MIDI and
 * waits for the DSP reply before sending MIDI or another dump. Consecutive pending
 * Singles coalesce. VSP1 edits retain order. Success means queued. */
int VirusLoadParams(VirusInstance *instance, const uint8_t *data, size_t size);
int VirusSaveParams(VirusInstance *instance, uint8_t *output, size_t *size);
int VirusChangeParam(VirusInstance *instance, uint8_t page, uint8_t part, uint8_t number, uint8_t value);

/* Returns the diagnostics of the last call and clears them. */
int VirusGetDiagnostics(VirusInstance *instance, VirusDiagnostics *diagnostics);

#ifdef __cplusplus
}
#endif
#endif
