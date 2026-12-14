#include "snow_esai.h"
#include <string.h>

enum {
    TX_EMPTY = 1 << 15, TX_UNDERRUN = 1 << 14, TX_SYNC = 1 << 13,
    RX_FULL = 1 << 8, RX_OVERRUN = 1 << 7, RX_SYNC = 1 << 6,
    PERSONAL_RESET = 1 << 19, EXCEPTION_IRQ = 1 << 20, DATA_IRQ = 1 << 22,
    LAST_IRQ = 1 << 23, WORD_MASK = 0xffffff
};
enum { TX_CONTROL = 1, TX_CLOCK = 2, RX_CONTROL = 3, RX_CLOCK = 4 };

void SnowEsaiReset(SnowEsai *device) {
    memset(device, 0, sizeof(*device));
    device->slot_masks[0] = UINT32_MAX;
    device->slot_masks[1] = UINT32_MAX;
    device->status = TX_EMPTY | TX_SYNC;
}

static uint32_t enabled(uint32_t control, uint32_t mask) {
    return control & PERSONAL_RESET ? 0 : control & mask;
}

int SnowEsaiWrite(SnowEsai *device, uint32_t reg, uint32_t value) {
    value &= WORD_MASK;
    if (reg >= 0xb4 && reg <= 0xb8) {
        uint32_t index = reg - 0xb4;
        uint32_t old = device->control[index];
        device->control[index] = value;
        switch (index) {
        case TX_CONTROL:
            device->status &= ~TX_UNDERRUN;
            if ((value & PERSONAL_RESET) || !enabled(value, 63)) {
                device->tx_ready = 0;
                device->status |= TX_EMPTY;
                device->tx_slot = 0;
                device->requests &= 0x0f;
            }
            break;
        case RX_CONTROL:
            if ((value & PERSONAL_RESET) || !enabled(value, 15)) {
                device->rx_ready = 0;
                device->status &= ~(RX_FULL | RX_OVERRUN);
                device->rx_slot = 0;
                device->requests &= 0xf0;
            }
            break;
        case TX_CLOCK:
            if ((old ^ value) & 0x3e00) device->tx_slot = 0;
            break;
        case RX_CLOCK:
            if ((old ^ value) & 0x3e00) device->rx_slot = 0;
            break;
        }
        return 1;
    }
    if (reg >= 0xb9 && reg <= 0xbc) {
        uint32_t index = (reg - 0xb9) / 2;
        uint32_t shift = ((reg - 0xb9) & 1) * 16;
        device->slot_masks[index] = (device->slot_masks[index] & ~(0xffffu << shift)) |
                                     ((value & 0xffff) << shift);
        return 1;
    }
    if (reg >= 0xa0 && reg <= 0xa5) {
        uint32_t channel = reg - 0xa0;
        ++device->tx_writes[channel];
        device->tx[channel] = value;
        device->tx_ready |= 1u << channel;
        uint32_t active = enabled(device->control[TX_CONTROL], 63);
        if (active && (device->tx_ready & active) == active) {
            device->status &= ~(TX_EMPTY | TX_UNDERRUN);
            device->requests &= ~((1u << 4) | (1u << 6));
        }
        return 1;
    }
    return 0;
}

int SnowEsaiRead(SnowEsai *device, uint32_t reg, uint32_t *value) {
    if (reg >= 0xb4 && reg <= 0xb8) {
        *value = device->control[reg - 0xb4];
        return 1;
    }
    if (reg >= 0xb9 && reg <= 0xbc) {
        uint32_t shift = ((reg - 0xb9) & 1) * 16;
        *value = (device->slot_masks[(reg - 0xb9) / 2] >> shift) & 0xffff;
        return 1;
    }
    if (reg == 0xb3) {
        *value = device->status;
        return 1;
    }
    if (reg >= 0xa8 && reg <= 0xab) {
        uint32_t channel = reg - 0xa8;
        ++device->rx_reads[channel];
        *value = enabled(device->control[RX_CONTROL], 15) & (1u << channel) ?
            device->rx[channel] : 0;
        device->rx_ready &= ~(1u << channel);
        if (!device->rx_ready) {
            device->status &= ~(RX_FULL | RX_OVERRUN);
            device->requests &= ~((1u << 0) | (1u << 2));
        }
        return 1;
    }
    return 0;
}

void SnowEsaiTransmitSlot(SnowEsai *device, SnowEsaiWordSlot *output) {
    uint32_t control = device->control[TX_CONTROL];
    uint32_t active = enabled(control, 63);
    uint32_t slot = device->tx_slot;
    memset(output, 0, sizeof(*output));
    output->tx_slot = slot;
    if (!active) return;
    uint32_t last = (device->control[TX_CLOCK] >> 9) & 31;
    device->tx_slot = slot == last ? 0 : slot + 1;
    device->status = (device->status & ~TX_SYNC) | (slot == 0 ? TX_SYNC : 0);
    if (slot == last && (control & LAST_IRQ)) device->requests |= 1u << 7;
    if (!(device->slot_masks[0] & (1u << slot))) return;
    output->tx_mask = active;
    for (uint32_t channel = 0; channel < 6; ++channel)
        if (active & (1u << channel)) output->words[channel] = device->tx[channel];
    if ((active & device->tx_ready) != active) device->status |= TX_UNDERRUN;
    device->tx_ready &= ~active;
    device->status |= TX_EMPTY;
    if ((control & EXCEPTION_IRQ) && (device->status & TX_UNDERRUN)) device->requests |= 1u << 6;
    else if (control & DATA_IRQ) device->requests |= 1u << 4;
}

void SnowEsaiReceiveSlot(SnowEsai *device, const uint32_t words[4]) {
    uint32_t control = device->control[RX_CONTROL];
    uint32_t active = enabled(control, 15);
    uint32_t slot = device->rx_slot;
    if (!active) return;
    uint32_t last = (device->control[RX_CLOCK] >> 9) & 31;
    device->rx_slot = slot == last ? 0 : slot + 1;
    device->status = (device->status & ~RX_SYNC) | (slot == 0 ? RX_SYNC : 0);
    if (slot == last && (control & LAST_IRQ)) device->requests |= 1u << 3;
    if (!(device->slot_masks[1] & (1u << slot))) return;
    if (device->rx_ready) device->status |= RX_OVERRUN;
    for (uint32_t channel = 0; channel < 4; ++channel)
        if (active & (1u << channel)) device->rx[channel] = words[channel] & WORD_MASK;
    device->rx_ready = active;
    device->status |= RX_FULL;
    if ((control & EXCEPTION_IRQ) && (device->status & RX_OVERRUN)) device->requests |= 1u << 2;
    else if (control & DATA_IRQ) device->requests |= 1u;
}
