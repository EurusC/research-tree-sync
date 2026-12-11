#!/bin/sh
# Research Tree: start it and open it in the browser. Keep this terminal open while you work.
cd "$(dirname "$0")" || exit 1
exec python3 rt.py "$@"
