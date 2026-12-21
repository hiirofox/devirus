#pragma once
#include "virus_abi.h"
#include <cstdint>
#include <iosfwd>
struct Ref;
Ref *createRef(const uint8_t *preset);
void closeRef(Ref *);
int midiRef(Ref *, const uint8_t *, unsigned);
int blockRef(Ref *, float *, float *, unsigned);
void dumpState(std::ostream &, VirusInstance *, Ref *);
