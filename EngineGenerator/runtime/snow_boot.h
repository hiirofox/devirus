#ifndef SNOW_BOOT_H
#define SNOW_BOOT_H
#define SNOW_HOST_CAPACITY 512u

#include "snow_aot.h"
#include "snow_esai.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SnowBootBus {
    uint32_t pll_control;
    uint32_t bus_control;
    uint32_t address_attributes[4];
    uint32_t priority_core;
    uint32_t priority_peripheral;
    uint32_t resets;
    SnowEsai esai[2];
    uint32_t esai_mux;
    uint32_t port_control[2], port_direction[2], port_data[2];
    uint32_t port_d_control;
    uint32_t timer_control[3], timer_load[3], timer_compare[3];
    uint32_t timer_count[3], timer_pending, timer_preload, timer_phase;
    uint32_t shi_clock, shi_control;
    uint32_t shi_tx;
    uint32_t host_control, host_port_control;
    uint32_t host_rx[SNOW_HOST_CAPACITY], host_rx_head, host_rx_count, host_flags;
    uint32_t host_tx, host_tx_full;
    /* HDI08 receive interrupt pacing, matching the DSP56367 host port:
     * at most one receive interrupt per byte, spaced by the rate limit. */
    uint64_t clock;
    uint64_t timer_clock, timer_deadline;
    uint32_t cpu_budget, cpu_slice, irq_depth;
    uint32_t (*extend_slot)(void *context);
    int (*sync_wait)(void *context);
    void *slot_context;
    uint64_t host_rx_clock;
    uint32_t host_rx_wait;
    uint32_t host_tx_pending;
    uint32_t dma_dsr[6], dma_ddr[6], dma_dco[6], dma_dcr[6];
    uint64_t dma_deadline[6];
    uint32_t dma_interrupt;
    uint32_t dma_dstr;
    uint32_t interrupt_vector_offset;
} SnowBootBus;

/* Runs the post-download boot path with a bounded instruction budget.
 * Only initialization registers represented in SnowBootBus are serviced. */
int SnowBootRun(SnowAotState *state, SnowBootBus *bus, uint32_t budget);
/* Advances the peripheral clock by instructions the CPU spends in an ESAI
 * wait loop. The DSP timers keep counting while the core polls the word
 * clock, so callers that fast-forward over the wait must use this. */
void SnowBootSkip(SnowBootBus *bus, uint64_t instructions);
int SnowHostSubmit(SnowBootBus *bus, const uint32_t *words, unsigned count, unsigned flags);
int SnowHostRead(SnowBootBus *bus, uint32_t *word);

#ifdef __cplusplus
}
#endif
#endif
