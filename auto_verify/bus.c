#include "snow_boot.h"
int jit_step(SnowAotState *, uint32_t);

static int ref_run_slice(SnowAotState *state, uint32_t budget) {
    // jit_step owns the whole slice and reports its remaining cycles on exit.
    // A native MMIO callback can otherwise zero cpu_slice while jit_step still
    // uses the original budget, making settle_cpu subtract across the wrap.
    state->refill = 0;
    return jit_step(state, budget);
}

#define SnowAotRun ref_run_slice
#define SnowHostSubmit RefHostSubmit
#define SnowHostRead RefHostRead
#define SnowBootRun RefBootRun
#define SnowBootSkip RefBootSkip
#define g_snow_boot_clock ref_clock
#include "boot.c"
#undef SnowAotRun
#define VirusInit UnusedInit
#define VirusClose UnusedClose
#define VirusProcessMidi UnusedMidi
#define VirusProcessBlock RefProcess
#define VirusLoadParams UnusedLoad
#define VirusSaveParams UnusedSave
#define VirusChangeParam UnusedChange
#define VirusGetDiagnostics UnusedDiagnostics
#define VirusSetOutputSource UnusedSource
#include "virus_abi.c"
SnowAotState *ref_state(VirusInstance *v) { return &v->state; }

SnowBootBus *ref_bus(VirusInstance *v) { return &v->bus; }
