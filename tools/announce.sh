#!/bin/sh
# Optional foreground service advertisement for an adapted board with a running gateway.
set -eu
id="$(tr -d '\000\n' < /proc/device-tree/serial-number)"
test -n "$id"
exec avahi-publish-service "LUXI-$id" _luxi-agv._tcp 8091 "id=$id"
