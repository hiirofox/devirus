#pragma once

#include "virus_abi.h"

#ifdef DSP56K_RECOMP_DISCOVERY
void routeStartDiscovery();
bool routeWriteDiscovery(const char *trace, const char *symbols);
#endif
#ifdef DSP56K_RECOMP_STATS
size_t routeBlocks(const VirusInstance& instance);
uint64_t routeHits(const VirusInstance& instance);
uint64_t routeSkippedPolls(const VirusInstance& instance);
uint64_t routeVersionHits(const VirusInstance& instance);
uint64_t routeVersionMisses(const VirusInstance& instance);
#endif
