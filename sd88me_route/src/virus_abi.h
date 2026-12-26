#ifndef SD88ME_VIRUS_ABI_H
#define SD88ME_VIRUS_ABI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define VIRUS_ABI_VERSION 1u
/* Raw replay: submit immediately without scheduling or automatic All Sound Off. */
#define VIRUS_FLAG_RAW_SINGLE 1u

typedef struct VirusInstance VirusInstance;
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
    VIRUS_ERR_BLOCK_TOO_LARGE = -5,
    VIRUS_ERR_MIDI_FULL = -6,
    VIRUS_ERR_PARAMS_TRANSPORT = -7,
    VIRUS_ERR_PARAMS_FORMAT = -8,
    VIRUS_ERR_DSP = -9
};

/* Set flags to zero for scheduled delivery or VIRUS_FLAG_RAW_SINGLE for raw
 * replay. Set firmware_path to NULL. The Snow firmware is embedded.
 * Serialize calls on each instance. Distinct instances can render independently. */
VirusInstance *VirusInit(const VirusConfig *config);
void VirusClose(VirusInstance *instance);

/* Renders planar stereo with silent inputs. */
int VirusProcessBlock(VirusInstance *instance, float *left, float *right, uint32_t frames);
int VirusProcessMidi(VirusInstance *instance, const uint8_t *bytes, uint32_t count);
int VirusLoadParams(VirusInstance *instance, const uint8_t *data, size_t size);
int VirusSaveParams(VirusInstance *instance, uint8_t *data, size_t *size);
int VirusChangeParam(VirusInstance *instance, uint8_t page, uint8_t part, uint8_t number, uint8_t value);

#ifdef __cplusplus
}
#endif
#endif
