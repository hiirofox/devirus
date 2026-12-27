// Link against runtime/{boot,dsp_runtime,esai}.c. Supply a scripted CPU to
// distinguish native continuations from re-entry through the PC dispatcher.
#include "snow_boot.h"
#include <stdio.h>
#include <stdlib.h>

#define CHECK(x) do { if (!(x)) { fprintf(stderr, "%d: %s\n", __LINE__, #x); exit(1); } } while (0)

uint32_t SnowInterruptPop(SnowAotState *);
enum Scenario { Nested, Redirect, Rep, HostBoundary, EsaiWait };
static enum Scenario scenario;
static unsigned calls, resumed;

static int sync_wait(void *context) {
    SnowBootBus *bus = context;
    CHECK(bus->clock == 200 && bus->cpu_budget == 14);
    bus->esai[0].status = 1u << 13;
    return 1;
}

static uint32_t extend(void *context) {
    uint32_t *left = context;
    uint32_t budget = *left;
    *left = 0;
    return budget;
}

int SnowAotRun(SnowAotState *s, uint32_t budget) {
    SnowBootBus *bus = s->peripheral_context;
    s->instructions_left = budget;
    ++calls;
    if (s->pc == 20) {
        if (scenario == EsaiWait) {
            CHECK(budget == 10);
            --s->instructions_left;
            s->mmio_address = 0xffffb3;
            s->mmio_value = 13;
            s->event_target_pc = 20;
            s->event_next_pc = 21;
            CHECK(s->refill(s, SNOW_AOT_MMIO_BRANCH) == SNOW_REFILLED);
            CHECK(s->pc == 20 && s->instructions_left == 14);
            --s->instructions_left;
            CHECK(s->refill(s, SNOW_AOT_MMIO_BRANCH) == SNOW_REFILLED);
            CHECK(s->pc == 21 && s->instructions_left == 13);
        } else if (scenario == Rep) {
            s->pc = 21;
            s->instructions_left = 0;
            s->rep_cycles_left = 7;
            CHECK(s->refill(s, 0) == SNOW_REFILLED);
            CHECK(!s->rep_cycles_left && s->instructions_left == 3 && bus->clock == 31);
        } else {
            --s->instructions_left;
            bus->dma_interrupt = 1;
            s->mmio_address = 0xfffffb;
            s->mmio_value = 17;
            s->event_next_pc = 21;
            int rc = s->refill(s, SNOW_AOT_MMIO);
            if (rc != SNOW_REFILLED) return rc;
            CHECK(scenario == Nested && s->pc == 21 && !s->sp && !s->sc);
            CHECK(s->instructions_left == 18 && bus->clock == 4);
        }
        ++resumed;
    } else if (s->pc == 0x100) {
        CHECK(bus->irq_depth == 1 && bus->bus_control == 17);
        if (scenario == HostBoundary) {
            s->instructions_left = 0;
            s->pc = 0x101;
            return s->refill(s, 0);
        }
        if (scenario == Nested) {
            --s->instructions_left;
            bus->timer_pending = 1;
            s->event_next_pc = 0x101;
            CHECK(s->refill(s, SNOW_AOT_INTERRUPT_CHECK) == SNOW_REFILLED);
            CHECK(s->pc == 0x101 && bus->irq_depth == 1);
        } else {
            s->stack[s->sp & 15] = (uint64_t)99 << 24;
        }
        --s->instructions_left;
        s->event_next_pc = SnowInterruptPop(s);
        return SNOW_RTI;
    } else if (s->pc == 0x200) {
        CHECK(bus->irq_depth == 2);
        --s->instructions_left;
        s->event_next_pc = SnowInterruptPop(s);
        return SNOW_RTI;
    } else {
        CHECK(scenario == Redirect && s->pc == 99 && bus->irq_depth == 0);
    }
    s->instructions_left = 0;
    return SNOW_AOT_BUDGET;
}

int main(void) {
    uint32_t vectors[128] = {[0x18] = 0xd0100, [0x54] = 0xd0200};
    for (scenario = Nested; scenario <= EsaiWait; ++scenario) {
        SnowAotState s = {.pc = 20, .p_memory = {vectors, 128}};
        SnowBootBus bus = {.priority_peripheral = 3u << 8};
        uint32_t extra = scenario == Rep ? 10 : 0;
        bus.extend_slot = extend;
        bus.slot_context = &extra;
        if (scenario == EsaiWait) {
            bus.clock = 190;
            bus.host_port_control = 64;
            bus.host_control = bus.host_rx_count = 1;
            bus.slot_context = &bus;
            bus.extend_slot = NULL;
            bus.sync_wait = sync_wait;
        }
        calls = resumed = 0;
        CHECK(SnowBootRun(&s, &bus, 24) == SNOW_AOT_BUDGET);
        CHECK(!bus.irq_depth && !s.refill && !s.instructions_left);
        CHECK(calls == (scenario == Rep || scenario == EsaiWait ? 1 : scenario == HostBoundary ? 2 : 3));
        CHECK(resumed == (scenario == Nested || scenario == Rep || scenario == EsaiWait));
        if (scenario == HostBoundary) CHECK(s.pc == 0x101 && s.sc == 1);
    }
    puts("Nested RTI, rewritten return PC, REP, host boundary and ESAI resume OK");
}
