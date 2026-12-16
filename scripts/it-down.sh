#!/bin/sh
# Removes the integration-test Dovecot container (scripts/it-up.sh) and the directory it-up made for it (CA
# certificate + env file), found through the container's label. Touches no other container.
set -eu
NAME=mailmanager-it-dovecot
DIR=''
if docker container inspect "$NAME" >/dev/null 2>&1; then
  DIR=$(docker container inspect -f '{{ index .Config.Labels "mailmanager.it.dir" }}' "$NAME" 2>/dev/null || true)
  docker rm -f "$NAME" >/dev/null
fi
# Only a directory of ours that it-up made (it holds the env file or nothing else of value).
if [ -n "$DIR" ] && [ -d "$DIR" ] && [ ! -L "$DIR" ] && [ -O "$DIR" ]; then
  rm -f "$DIR/ca.crt" "$DIR/it.env"
  rmdir "$DIR" 2>/dev/null || printf '%s\n' "it-down: $DIR is not empty, left in place" >&2
fi
printf '%s\n' "it-down: $NAME removed" >&2
