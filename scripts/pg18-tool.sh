#!/bin/sh
set -eu
export LD_LIBRARY_PATH="/opt/vm2api-pg18/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "/opt/vm2api-pg18/${0##*/}" "$@"
