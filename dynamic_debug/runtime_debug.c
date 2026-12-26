#include "trace.h"
#include <inttypes.h>
#include <stdio.h>

/* Wrap the selected source engine's ABI, not the packaged library. */
static int debug_boot_status;
static uint32_t debug_slice_budget;
static unsigned debug_has_boot_status;
static int normal_boot_status(int status) {
    return status == SNOW_AOT_BUDGET || status == SNOW_AOT_INTERRUPT_CHECK || status == SNOW_AOT_ESAI_WAIT;
}

static int DebugBootRun(SnowAotState *s, SnowBootBus *bus, uint32_t budget) {
    debug_slice_budget = budget;
    debug_has_boot_status = 1;
    debug_boot_status = SnowBootRun(s, bus, budget);
    if (!normal_boot_status(debug_boot_status)) {
        fprintf(stderr, "[boot] raw_status=%d slice_budget=%u\n", debug_boot_status, budget);
        SnowDebugDump("BootRun error", s, bus);
    }
    return debug_boot_status;
}

#include "virus_abi.h"
#define VirusProcessBlock DebugProcessBlockImpl
#define VirusClose DebugCloseImpl
#define SnowBootRun DebugBootRun
#include <virus_abi.c>
#undef SnowBootRun
#undef VirusClose
#undef VirusProcessBlock

void VirusClose(VirusInstance *v) {
#ifdef VIRUS_HOST_H
    if (v) fprintf(stderr, "[host] confirmed=%u/%u reply_left=%u midi=%u commands=%u rx=%u\n",
        v->host.acknowledged, v->host.sent, v->host.reply_left,
        v->host.midi_count, v->host.used, v->bus.host_rx_count);
#endif
    DebugCloseImpl(v);
}

int VirusProcessBlock(VirusInstance *v, float *left, float *right, uint32_t frames) {
    debug_has_boot_status = 0;
    const int rc = DebugProcessBlockImpl(v, left, right, frames);
    if (v && rc == VIRUS_ERR_DSP) {
        fprintf(stderr, "[abi] rc=%d frames=%u boot_status=%d boot_status_valid=%u slice_budget=%u executed_total=%" PRIu64 "\n",
            rc, frames, debug_boot_status, debug_has_boot_status, debug_slice_budget, v->instructions);
        if (!debug_has_boot_status || normal_boot_status(debug_boot_status))
            SnowDebugDump(debug_has_boot_status ? "audio instruction ceiling" : "no BootRun result", &v->state, &v->bus);
    }
    return rc;
}
