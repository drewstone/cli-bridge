#!/bin/sh
# The outer jail owns the session. Give each command a nested PID namespace
# so a timeout also ends detached grandchildren, without signalling sibling tools.
export SHELL=/bin/bash
exec bwrap --unshare-user --unshare-pid --die-with-parent \
  --bind / / --proc /proc --dev /dev -- "$SHELL" "$@"
