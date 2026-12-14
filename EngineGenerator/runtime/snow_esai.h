#ifndef SNOW_ESAI_H
#define SNOW_ESAI_H

#include <stdint.h>

typedef struct SnowEsai {
    uint32_t control[5]; /* SAICR, TCR, TCCR, RCR, RCCR */
    uint32_t slot_masks[2];
    uint32_t status;
    uint32_t tx[6], rx[4];
    uint32_t tx_ready, rx_ready;
    uint32_t tx_slot, rx_slot;
    uint32_t requests; /* bit n requests vector offset n * 2 from receive-data */
    uint32_t tx_writes[6];
    uint32_t rx_reads[4];
} SnowEsai;

typedef struct SnowEsaiWordSlot {
    uint32_t tx_mask;
    uint32_t tx_slot;
    uint32_t words[6];
} SnowEsaiWordSlot;

#ifdef __cplusplus
extern "C" {
#endif

void SnowEsaiReset(SnowEsai *device);
int SnowEsaiWrite(SnowEsai *device, uint32_t reg, uint32_t value);
int SnowEsaiRead(SnowEsai *device, uint32_t reg, uint32_t *value);
/* Register numbers use the X bank offsets $A0..$BC. Normalize Y by adding $20.
 * Tick once on each configured word clock edge. RX and TX clocks can differ.
 * Only words in tx_mask are valid output for the current slot. */
void SnowEsaiTransmitSlot(SnowEsai *device, SnowEsaiWordSlot *output);
void SnowEsaiReceiveSlot(SnowEsai *device, const uint32_t words[4]);

#ifdef __cplusplus
}
#endif
#endif
