#include "snow_boot.h"
int jit_step(SnowAotState *, uint32_t);
#define SnowAotRun jit_step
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
