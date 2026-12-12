#!/bin/sh
# ZCode plugin entry point for hooks: runs the copy of amem that ships with this plugin.
# Invoked through `sh`, so no executable bit is needed on the vendored launcher.
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec sh "$root/runtime/bin/amem" "$@"
