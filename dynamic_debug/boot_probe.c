#include "trace.h"
/* Redirect calls inside the selected source engine without editing that engine. */
#define SnowAotRun SnowDebugAotRun
#include <boot.c>
