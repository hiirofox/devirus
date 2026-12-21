#include "snow_boot.h"

_Thread_local uint64_t g_snow_boot_clock;

uint32_t SnowAotRunInterruptTarget(uint32_t offset);
uint32_t SnowAotRunTimerTarget(uint32_t offset, uint32_t word);
int SnowInterruptPush(SnowAotState *state, uint32_t target, unsigned mask);
uint32_t *SnowDataEaCell(SnowAotState *state, uint32_t ea, uint32_t space, uint32_t *next_rn);
int SnowDmaFillYToX(SnowAotState *state, uint32_t source, uint32_t destination, uint32_t count);
int SnowDmaCopy(SnowAotState *state, uint32_t src_space, uint32_t src, uint32_t dst_space,
                uint32_t dst, uint32_t count, uint32_t mode);

static void reset_peripherals(SnowBootBus *bus) {
    bus->priority_core = 0;
    bus->priority_peripheral = 0;
    for (unsigned i = 0; i < 2; ++i) {
        SnowEsaiReset(&bus->esai[i]);
        bus->port_control[i] = 0;
        bus->port_direction[i] = 0;
        bus->port_data[i] = 0;
    }
    bus->esai_mux = 0;
    bus->port_d_control = 0;
    for (unsigned i = 0; i < 3; ++i) {
        bus->timer_control[i] = 0;
        bus->timer_load[i] = 0;
        bus->timer_compare[i] = 0;
        bus->timer_count[i] = 0;
    }
    bus->timer_pending = bus->timer_preload = bus->timer_phase = 0;
    bus->shi_clock = bus->shi_control = 0;
    bus->shi_tx = 0;
    bus->host_control = 0;
    bus->host_port_control = 0;
    bus->host_rx_head = bus->host_rx_count = bus->host_flags = bus->host_tx_full = 0;
    bus->host_rx_wait = 0;
    bus->host_rx_clock = bus->clock;
    bus->host_tx_pending = 0;
    bus->dma_interrupt = 0;
    bus->dma_dstr = 0x3f;
    for (unsigned i = 0; i < 6; ++i) {
        bus->dma_dsr[i] = bus->dma_ddr[i] = bus->dma_dco[i] = bus->dma_dcr[i] = 0;
        bus->dma_deadline[i] = 0;
    }
    ++bus->resets;
}

static uint32_t esai_register(uint32_t address) {
    uint32_t word = address & 0xffffff;
    return word + ((address & 0x1000000) ? 0x20 : 0) - 0xffff00;
}

static int configure_register(SnowBootBus *bus, uint32_t address, uint32_t value) {
    if (address >= 0xffffd8 && address <= 0xffffef) {
        unsigned ch = (0xffffef - address) / 4;
        switch ((0xffffef - address) & 3u) {
        case 0: bus->dma_dsr[ch] = value & 0xffffff; return 1;
        case 1: bus->dma_ddr[ch] = value & 0xffffff; return 1;
        case 2: bus->dma_dco[ch] = value & 0xffffff; return 1;
        case 3:
            bus->dma_dcr[ch] = value & 0xffffff;
            if (value & 0x800000)
                bus->dma_deadline[ch] = bus->clock + 2u * (bus->dma_dco[ch] + 1u);
            else
                bus->dma_deadline[ch] = 0;
            return 1;
        }
    }
    if (address >= 0xffff84 && address <= 0xffff8f) {
        unsigned timer = (0xffff8f - address) / 4;
        switch (address & 3u) {
        case 1: bus->timer_compare[timer] = value & 0xffffff; return 1;
        case 2: bus->timer_load[timer] = value & 0xffffff; return 1;
        case 3: {
            uint32_t old = bus->timer_control[timer];
            if ((value & 1) && (value & 0x80f0) != 0x70) return 0;
            if ((old & 1) && (value & 1) && ((old ^ value) & 0x80f0)) return 0;
            if ((value & 1) && !(old & 1)) {
                bus->timer_count[timer] = 0;
                bus->timer_preload |= 1u << timer;
            }
            unsigned flags = (old & ~value) & 0x300000;
            if (!(value & 1)) {
                bus->timer_pending &= ~(3u << (timer * 2));
                bus->timer_preload &= ~(1u << timer);
                flags = 0;
            }
            bus->timer_control[timer] = (value & 0x008bf7) | flags;
            return 1;
        }
        default: return 0;
        }
    }
    switch (address) {
    case 0xffff90: bus->shi_clock = value; return 1;
    case 0xffff91: bus->shi_control = value; return 1;
    case 0xffff93:
        if (!(bus->shi_control & 1)) return 0;
        bus->shi_tx = value & 0xffffff;
        return 1;
    case 0xffffff: bus->priority_core = value; return 1;
    case 0xfffffe: bus->priority_peripheral = value; return 1;
    case 0xfffffd: bus->pll_control = value; return 1;
    case 0xfffffb: bus->bus_control = value; return 1;
    case 0xffffd7: bus->port_d_control = value & 3; return 1;
    case 0xffffc2: bus->host_control = value; return 1;
    case 0xffffc4: bus->host_port_control = value; return 1;
    case 0xffffc7:
        if (!(bus->host_port_control & 64) || bus->host_tx_full) return 0;
        bus->host_tx = value & 0xffffff;
        bus->host_tx_full = 1;
        return 1;
    case 0x1ffffaf: bus->esai_mux = value; return 1;
    case 0xfffff4:
        bus->dma_dstr = value & 0xffffff; return 1;
    case 0xfffff9:
    case 0xfffff8:
    case 0xfffff7:
    case 0xfffff6:
        bus->address_attributes[0xfffff9 - address] = value;
        return 1;
    case 0xffffbf: bus->port_control[0] = value & 0xfff; return 1;
    case 0xffffbe: bus->port_direction[0] = value & 0xfff; return 1;
    case 0xffffbd: bus->port_data[0] = value & 0xfff; return 1;
    case 0x1ffff9f: bus->port_control[1] = value & 0xfff; return 1;
    case 0x1ffff9e: bus->port_direction[1] = value & 0xfff; return 1;
    case 0x1ffff9d: bus->port_data[1] = value & 0xfff; return 1;
    default:
        return SnowEsaiWrite(&bus->esai[(address >> 24) & 1], esai_register(address), value);
    }
}

static unsigned esai_interrupt(SnowBootBus *bus, uint32_t sr) {
    /* Exception, receive data, receive last, transmit exception/last/data. */
    static const unsigned source_order[] = {2, 1, 0, 3, 6, 7, 5, 4};
    unsigned mask = (sr >> 8) & 3;
    for (unsigned priority = 3; priority > mask; --priority) {
        for (unsigned bank = 0; bank < 2; ++bank) {
            unsigned field = (bus->priority_peripheral >> (bank ? 10 : 0)) & 3;
            if (field != priority) continue;
            for (unsigned i = 0; i < sizeof(source_order) / sizeof(*source_order); ++i) {
                unsigned source = source_order[i];
                if (!(bus->esai[bank].requests & (1u << source))) continue;
                bus->interrupt_vector_offset = 0x30 + bank * 0x40 + source * 2;
                return priority;
            }
        }
    }
    return 0;
}

int SnowHostSubmit(SnowBootBus *bus, const uint32_t *words, unsigned count, unsigned flags) {
    if (!bus || (!words && count) || flags > 3 || count > SNOW_HOST_CAPACITY - bus->host_rx_count ||
        (bus->host_rx_count && flags != bus->host_flags)) return 0;
    if (!count) return 1;
    for (unsigned i = 0; i < count; ++i) {
        unsigned slot = (bus->host_rx_head + bus->host_rx_count + i) & (SNOW_HOST_CAPACITY - 1);
        bus->host_rx[slot] = words[i] & 0xffffff;
    }
    bus->host_rx_count += count;
    bus->host_flags = flags;
    return 1;
}

int SnowHostRead(SnowBootBus *bus, uint32_t *word) {
    if (!bus || !word || !bus->host_tx_full) return 0;
    *word = bus->host_tx;
    bus->host_tx_full = 0;
    return 1;
}

static int read_peripheral(SnowBootBus *bus, uint32_t address, uint32_t *value) {
    if (address >= 0xffffd8 && address <= 0xffffef) {
        unsigned ch = (0xffffef - address) / 4;
        switch ((0xffffef - address) & 3u) {
        case 0: *value = bus->dma_dsr[ch]; return 1;
        case 1: *value = bus->dma_ddr[ch]; return 1;
        case 2: *value = bus->dma_dco[ch]; return 1;
        case 3: *value = bus->dma_dcr[ch]; return 1;
        }
    }
    if (address >= 0xffff84 && address <= 0xffff8f) {
        unsigned timer = (0xffff8f - address) / 4;
        switch (address & 3u) {
        case 0: *value = bus->timer_count[timer]; return 1;
        case 1: *value = bus->timer_compare[timer]; return 1;
        case 2: *value = bus->timer_load[timer]; return 1;
        case 3: *value = bus->timer_control[timer]; return 1;
        }
    }
    switch (address) {
    case 0xffff90: *value = bus->shi_clock; return 1;
    case 0xffff91: *value = bus->shi_control; return 1;
    case 0xffff94:
        if (!(bus->shi_control & 1)) return 0;
        *value = 0;
        return 1;
    case 0xffffc2: *value = bus->host_control; return 1;
    case 0xfffffd: *value = bus->pll_control; return 1;
    case 0xfffffb: *value = bus->bus_control; return 1;
    case 0xfffffe: *value = bus->priority_peripheral; return 1;
    case 0xffffff: *value = bus->priority_core; return 1;
    case 0xfffff4:
        *value = bus->dma_dstr; return 1;
    case 0xfffff9:
    case 0xfffff8:
    case 0xfffff7:
    case 0xfffff6:
        *value = bus->address_attributes[0xfffff9 - address];
        return 1;
    case 0xffffd7: *value = bus->port_d_control; return 1;
    case 0xffffc3:
        *value = (bus->host_rx_count != 0) | (!bus->host_tx_full << 1) | (bus->host_flags << 3);
        return 1;
    case 0xffffc4: *value = bus->host_port_control; return 1;
    case 0xffffbf: *value = bus->port_control[0]; return 1;
    case 0xffffbe: *value = bus->port_direction[0]; return 1;
    case 0xffffbd: *value = bus->port_data[0] & bus->port_direction[0]; return 1;
    case 0x1ffff9f: *value = bus->port_control[1]; return 1;
    case 0x1ffff9e: *value = bus->port_direction[1]; return 1;
    case 0x1ffff9d: *value = bus->port_data[1] & bus->port_direction[1]; return 1;
    case 0xffffc6:
        if (!(bus->host_port_control & 64) || !bus->host_rx_count) return 0;
        *value = bus->host_rx[bus->host_rx_head];
        bus->host_rx_head = (bus->host_rx_head + 1) & (SNOW_HOST_CAPACITY - 1);
        --bus->host_rx_count;
        bus->host_rx_wait = 0;
        return 1;
    }
    return SnowEsaiRead(&bus->esai[(address >> 24) & 1], esai_register(address), value);
}

static int boot_peripheral_read(SnowAotState *state, uint32_t address, uint32_t *value) {
    return read_peripheral((SnowBootBus *)state->peripheral_context, address, value);
}

static int boot_peripheral_write(SnowAotState *state, uint32_t address, uint32_t value) {
    return configure_register((SnowBootBus *)state->peripheral_context, address, value);
}

static void timer_tick(SnowBootBus *bus) {
    bus->timer_phase ^= 1u;
    if (bus->timer_phase) return;
    for (unsigned timer = 0; timer < 3; ++timer) {
        uint32_t control = bus->timer_control[timer];
        if (!(control & 1)) continue;
        uint32_t count;
        if (bus->timer_preload & (1u << timer)) {
            bus->timer_preload &= ~(1u << timer);
            count = bus->timer_load[timer];
        } else {
            count = (bus->timer_count[timer] + 1) & 0xffffff;
            if (!count) {
                bus->timer_control[timer] |= 0x100000;
                if (control & 2) bus->timer_pending |= 2u << (timer * 2);
                if (control & 0x200) bus->timer_preload |= 1u << timer;
            }
        }
        if (count == bus->timer_compare[timer]) {
            bus->timer_control[timer] |= 0x200000;
            if (control & 4) bus->timer_pending |= 1u << (timer * 2);
        }
        bus->timer_count[timer] = count;
    }
}

static uint32_t timer_budget(const SnowBootBus *bus, uint32_t limit) {
    for (unsigned i = 0; i < 3; ++i) {
        if (!(bus->timer_control[i] & 1)) continue;
        uint32_t count = bus->timer_count[i];
        uint32_t ticks = bus->timer_compare[i] > count ? bus->timer_compare[i] - count : 0x1000000u - count;
        if (bus->timer_preload & (1u << i)) ticks = 1;
        uint32_t until = 2 * ticks - bus->timer_phase;
        if (until < limit) limit = until;
    }
    return limit;
}

static void advance_timers(SnowBootBus *bus, uint32_t instructions) {
    uint32_t ticks = (bus->timer_phase + instructions) >> 1;
    bus->timer_phase = (bus->timer_phase + instructions) & 1u;
    if (!ticks) return;
    if (ticks > 1) {
        for (unsigned i = 0; i < 3; ++i)
            if (bus->timer_control[i] & 1) bus->timer_count[i] += ticks - 1;
    }
    uint32_t phase = bus->timer_phase;
    bus->timer_phase = 1;
    timer_tick(bus);
    bus->timer_phase = phase;
}

void SnowBootSkip(SnowBootBus *bus, uint64_t instructions) {
    if (!bus || !instructions) return;
    for (uint64_t i = 0; i < instructions; ++i) {
        ++bus->clock;
        timer_tick(bus);
    }
    g_snow_boot_clock = bus->clock;
}

int SnowBootRun(SnowAotState *state, SnowBootBus *bus, uint32_t budget) {
    state->peripheral_read = boot_peripheral_read;
    state->peripheral_write = boot_peripheral_write;
    state->peripheral_context = bus;
    for (;;) {
        state->instructions_left = budget;
        if (!budget) return SNOW_AOT_BUDGET;
        uint32_t dma_slice = budget;
        const uint64_t *deadlines = bus->dma_deadline;
        /* Avoid walking the channels when there is no armed transfer. */
        const unsigned dma_channels = (deadlines[0] | deadlines[1] | deadlines[2] |
                                       deadlines[3] | deadlines[4] | deadlines[5]) ? 6u : 0u;
        for (unsigned ch = 0; ch < dma_channels; ++ch) {
            const uint64_t deadline = bus->dma_deadline[ch];
            if (!deadline) continue;
            if (deadline > bus->clock) {
                const uint64_t remaining = deadline - bus->clock;
                if (remaining < dma_slice) dma_slice = (uint32_t)remaining;
                continue;
            }
            uint32_t dcr = bus->dma_dcr[ch];
            uint32_t count = bus->dma_dco[ch] + 1;
            unsigned src_space = dcr & 3u;
            unsigned dst_space = (dcr >> 2) & 3u;
            unsigned src_mode = (dcr >> 4) & 7u;
            unsigned dst_mode = (dcr >> 7) & 7u;
            uint32_t mode;
            if (src_mode == 4 && dst_mode == 5) mode = 0;
            else if (src_mode == 5 && dst_mode == 4) mode = 2;
            else if (src_mode == 5 && dst_mode == 5) mode = 1;
            else {
                state->mmio_address = 0xffffd8u + ch * 4u + 3u;
                state->mmio_value = dcr;
                return SNOW_AOT_UNSUPPORTED;
            }
            if (!SnowDmaCopy(state, src_space, bus->dma_dsr[ch], dst_space, bus->dma_ddr[ch], count, mode)) {
                state->mmio_address = bus->dma_ddr[ch];
                return SNOW_AOT_UNMAPPED;
            }
            if (mode != 0) bus->dma_dsr[ch] += count;
            if (mode != 2) bus->dma_ddr[ch] += count;
            if (((dcr >> 19) & 7u) <= 3) bus->dma_dcr[ch] &= ~0x800000u;
            bus->dma_dstr |= 1u << ch;
            if (dcr & 0x400000u) bus->dma_interrupt |= 1u << ch;
            bus->dma_deadline[ch] = 0;
        }
        unsigned priority = esai_interrupt(bus, state->sr);
        unsigned timer_priority = (bus->priority_peripheral >> 8) & 3;
        if (bus->timer_pending && timer_priority > priority && timer_priority > ((state->sr >> 8) & 3)) {
            unsigned source = 0;
            while (!(bus->timer_pending & (1u << source))) ++source;
            bus->interrupt_vector_offset = 0x54 + source * 2;
            priority = timer_priority;
        }
        unsigned host_priority = (bus->priority_peripheral >> 4) & 3;
        if ((bus->host_port_control & 64) && host_priority > priority &&
            host_priority > ((state->sr >> 8) & 3)) {
            if ((bus->host_control & 1) && bus->host_rx_count && !bus->host_rx_wait &&
                bus->clock - bus->host_rx_clock >= 200) {
                bus->interrupt_vector_offset = 0x60;
                priority = host_priority;
            } else if ((bus->host_control & 2) && !bus->host_tx_full) {
                bus->interrupt_vector_offset = 0x62;
                priority = host_priority;
            }
        }
        /* The completed-transfer interrupt is a maskable level-2 request; the
         * DCR priority bits only arbitrate between DMA channels and do not gate
         * the CPU interrupt (matching the DSP56367 core). */
        unsigned pending = bus->dma_interrupt & 0x3fu;
        /* SnowInterruptPush installs mask 2 for this handler. A transfer
         * started by the handler can finish before RTI. Leave it pending
         * until the mask drops, or the second entry clobbers its save area. */
        if (pending && priority < 2 && ((state->sr >> 8) & 3) < 2) {
            unsigned dma_channel = (unsigned)__builtin_ctz(pending);
            unsigned dma_rank = (bus->dma_dcr[dma_channel] >> 17) & 3u;
            /* Visit channels in ascending order; ties keep the first channel. */
            for (pending &= pending - 1; pending; pending &= pending - 1) {
                const unsigned ch = (unsigned)__builtin_ctz(pending);
                const unsigned rank = (bus->dma_dcr[ch] >> 17) & 3u;
                if (rank > dma_rank) { dma_rank = rank; dma_channel = ch; }
            }
            bus->interrupt_vector_offset = 0x18 + 2u * dma_channel;
            priority = 2;
        }
        if (priority && !state->rep_cycles_left) {
            uint32_t offset = bus->interrupt_vector_offset;
            int timer_vector = offset >= 0x54 && offset <= 0x5e;
            uint32_t handler;
            if (offset == 0x18) {
                if (!state->p_memory.words || state->p_memory.count <= 0x18 || state->p_memory.words[0x18] != 0x0d0dc2)
                    return SNOW_AOT_INTERRUPT_PENDING;
                handler = SnowAotRunInterruptTarget(offset);
            } else if (offset >= 0x1a && offset <= 0x22 && !(offset & 1)) {
                handler = SnowAotRunInterruptTarget(offset);
            } else if (timer_vector) {
                if (!state->p_memory.words || offset + 1 >= state->p_memory.count || state->p_memory.words[offset + 1])
                    return SNOW_AOT_INTERRUPT_PENDING;
                handler = SnowAotRunTimerTarget(offset, state->p_memory.words[offset]);
            } else {
                handler = SnowAotRunInterruptTarget(offset);
            }
            if (handler == UINT32_MAX || !SnowInterruptPush(state, handler, priority))
                return SNOW_AOT_INTERRUPT_PENDING;
            if (offset >= 0x18 && offset <= 0x22 && !(offset & 1)) {
                bus->dma_interrupt &= ~(1u << ((offset - 0x18) / 2));
            } else if (timer_vector) {
                bus->timer_pending &= ~(1u << ((offset - 0x54) / 2));
            } else if (offset != 0x60 && offset != 0x62) {
                unsigned bank = offset >= 0x70;
                unsigned source = (offset - (bank ? 0x70 : 0x30)) / 2;
                bus->esai[bank].requests &= ~(1u << source);
            }
            if (offset == 0x60) {
                bus->host_rx_wait = 1;
                bus->host_rx_clock = bus->clock;
            }
            --budget;
        }
        int timer_active = (bus->timer_control[0] | bus->timer_control[1] | bus->timer_control[2]) & 1;
        /* IRQ entry may have consumed one instruction since scanning DMA. */
        uint32_t slice = budget < dma_slice ? budget : dma_slice;
        if (timer_active) slice = timer_budget(bus, slice);
        if (bus->host_rx_count && !bus->host_rx_wait && (bus->host_control & 1)) {
            uint64_t age = bus->clock - bus->host_rx_clock;
            if (age < 200 && 200 - age < slice) slice = (uint32_t)(200 - age);
        }
        if (state->rep_cycles_left && slice > state->rep_cycles_left) slice = state->rep_cycles_left;
        int result = SnowAotRun(state, slice);
        uint32_t executed = slice - state->instructions_left;
        bus->clock += executed;
        g_snow_boot_clock = bus->clock;
        if (timer_active && executed) advance_timers(bus, executed);
        budget -= executed;
        state->instructions_left = budget;
        if (result == SNOW_AOT_BUDGET && budget && slice) continue;
        if (result == SNOW_AOT_RESET) {
            reset_peripherals(bus);
        } else if (result == SNOW_AOT_MMIO) {
            if (!configure_register(bus, state->mmio_address, state->mmio_value)) return result;
            state->sr |= state->event_sr_set;
        } else if (result == SNOW_AOT_MMIO_BIT) {
            uint32_t address = state->mmio_address;
            uint32_t old;
            int test = (state->mmio_value & 64) != 0;
            uint32_t reg = esai_register(address);
            if (test && address == 0xffffc6) {
                if (!bus->host_rx_count || !(bus->host_port_control & 64)) return result;
                old = bus->host_rx[bus->host_rx_head];
            } else if (test) {
                if ((reg >= 0xa8 && reg <= 0xab) || !read_peripheral(bus, address, &old)) return result;
            } else if (address == 0xffffc4) old = bus->host_port_control;
            else if (address == 0xffffc2) old = bus->host_control;
            else if (address >= 0xffffd8 && address <= 0xffffef) {
                if (!read_peripheral(bus, address, &old)) return result;
            }
            else if (address >= 0xffff84 && address <= 0xffff8f) {
                if (!read_peripheral(bus, address, &old)) return result;
            }
            else if ((address >= 0xffffbd && address <= 0xffffbf) || (address >= 0x1ffff9d && address <= 0x1ffff9f)) {
                if (!read_peripheral(bus, address, &old)) return result;
            }
            else if (reg < 0xb4 || reg > 0xbc || !read_peripheral(bus, address, &old)) return result;
            uint32_t mask = 1u << (state->mmio_value & 31);
            uint32_t value = state->mmio_value & 32 ? old | mask : old & ~mask;
            if ((address & 3u) == 3 && address >= 0xffff84 && address <= 0xffff8f)
                value &= ~(0x300000u & ~mask);
            if (!test && !configure_register(bus, address, value)) return result;
            state->sr = (state->sr & ~1u) | ((old & mask) != 0);
        } else if (result == SNOW_AOT_MMIO_BRANCH) {
            uint32_t value;
            if (!read_peripheral(bus, state->mmio_address, &value)) return result;
            unsigned bit = state->mmio_value & 31;
            int set = (value & (1u << bit)) != 0;
            if (set == ((state->mmio_value & 32) != 0)) {
                if (state->event_target_pc == state->pc && (bit == 13 || bit == 6) &&
                    esai_register(state->mmio_address) == 0xb3) {
                    uint32_t idle = slice - executed;
                    bus->clock += idle;
                    g_snow_boot_clock = bus->clock;
                    if (timer_active && idle) advance_timers(bus, idle);
                    state->instructions_left = budget - idle;
                    return SNOW_AOT_ESAI_WAIT;
                }
                state->event_next_pc = state->event_target_pc;
            }
        } else if (result == SNOW_AOT_MMIO_EA) {
            unsigned operand = state->mmio_value;
            uint32_t next_rn;
            uint32_t *cell = SnowDataEaCell(state, operand & 63, (operand >> 6) & 1, &next_rn);
            if (!cell) return result;
            if (operand & 128) {
                if (!configure_register(bus, state->mmio_address, *cell & 0xffffff)) return result;
            } else {
                uint32_t value;
                if (!read_peripheral(bus, state->mmio_address, &value)) return result;
                *cell = value & 0xffffff;
            }
            state->registers[16 + (operand & 7)] = next_rn;
        } else if (result == SNOW_AOT_MMIO_READ) {
            uint32_t value;
            if (!read_peripheral(bus, state->mmio_address, &value)) return result;
            state->registers[state->mmio_value] = value & 0xffffff;
        } else if (result != SNOW_AOT_INTERRUPT_CHECK) {
            return result;
        }
        state->pc = state->event_next_pc;
    }
}
