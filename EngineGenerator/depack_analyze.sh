#!/bin/sh
set -eu
: "${CC:=clang}"
export CC
exec node "$(dirname "$0")/depack_analyze.mjs" "$@"
