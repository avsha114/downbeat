#!/bin/sh
# Runs a hook script beside this file under node. Without node the hook prints nothing and succeeds,
# so a missing runtime never blocks the session.
command -v node >/dev/null 2>&1 || exit 0
exec node "$(dirname "$0")/$1"
