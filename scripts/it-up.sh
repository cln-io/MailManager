#!/bin/sh
# Starts the integration-test Dovecot (docs/TESTING.md) as ONE container named mailmanager-it-dovecot, running
# three Dovecot instances: the main profile (MOVE + UIDPLUS), the poorer profile (neither) and one with a
# certificate from an unrelated CA. Prints ONE line on stdout: the path of an env file (NAME=value lines) that
# scopes the test settings — including NODE_EXTRA_CA_CERTS, the throwaway CA — to the test process only:
#
#   f=$(scripts/it-up.sh) && env $(cat "$f") npm run test:integration; scripts/it-down.sh
#
# Never export NODE_EXTRA_CA_CERTS into your shell: every Node process started from it would trust that CA.
#
# TLS material is made INSIDE the container (tests/integration/dovecot/gen-certs.sh): the server key is 0600 and
# owned by the container user, the CA private keys are never written anywhere. Only the CA certificate is read
# out, into a fresh `mktemp -d` directory (0700) that also holds the env file; scripts/it-down.sh removes both.
# MM_IT_DIR may name another directory: it must not exist yet, or exist, be yours and be empty.
#
# Host ports (127.0.0.1 only) move with MM_IT_PORT_BASE (default 39000: 39993 IMAPS, 39143 STARTTLS, 39994 poor
# IMAPS, 39995 untrusted IMAPS). Test users and passwords are throwaways committed in tests/integration/dovecot/users.
set -eu

NAME=mailmanager-it-dovecot
IMAGE='dovecot/dovecot:2.4.5@sha256:2564985c2ab4ed7e6390256ce6ecbe771c9a346241bc9e56f7d10585c7b51aa4'
ROOT=$(cd "$(dirname "$0")/.." && pwd)
CONF="$ROOT/tests/integration/dovecot"
BASE="${MM_IT_PORT_BASE:-39000}"
P_TLS=$((BASE + 993)); P_STARTTLS=$((BASE + 143)); P_POOR=$((BASE + 994)); P_UNTRUSTED=$((BASE + 995))

say() { printf '%s\n' "it-up: $*" >&2; }
fail() { say "$*"; exit 1; }

if docker container inspect "$NAME" >/dev/null 2>&1; then
  say "removing the previous $NAME"
  "$ROOT/scripts/it-down.sh"
fi

umask 077
if [ -n "${MM_IT_DIR:-}" ]; then
  DIR="${MM_IT_DIR%/}"
  if [ -e "$DIR" ] || [ -L "$DIR" ]; then
    [ -d "$DIR" ] && [ ! -L "$DIR" ] || fail "MM_IT_DIR is not a directory"
    [ -O "$DIR" ] || fail "MM_IT_DIR exists and is not owned by you: refusing to use it"
    [ -z "$(ls -A "$DIR")" ] || fail "MM_IT_DIR is not empty: refusing to use it"
    chmod 0700 "$DIR"
  else
    mkdir -m 0700 "$DIR"
  fi
else
  DIR=$(mktemp -d "${TMPDIR:-/tmp}/mailmanager-it.XXXXXXXX")
fi
DIR=$(cd "$DIR" && pwd -P)

say "starting $NAME"
# tini is pid 1 (the extra instances log to /proc/1/fd/1); the shell makes the TLS material, then becomes Dovecot.
docker run -d --name "$NAME" --label "mailmanager.it.dir=$DIR" \
  -p "127.0.0.1:$P_TLS:31993" -p "127.0.0.1:$P_STARTTLS:31143" \
  -p "127.0.0.1:$P_POOR:31994" -p "127.0.0.1:$P_UNTRUSTED:31995" \
  --tmpfs /srv/vmail:rw,mode=1777 \
  -v "$CONF:/it:ro" \
  --entrypoint /usr/bin/tini "$IMAGE" -- \
  /bin/sh -c 'sh /it/gen-certs.sh /srv/vmail && exec /dovecot/sbin/dovecot -F -c /it/dovecot.conf' >/dev/null

# Wait until the main instance answers, then start the two extra instances.
i=0
until docker exec "$NAME" /dovecot/bin/doveadm who >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -gt 120 ] && { docker logs "$NAME" >&2; fail "Dovecot did not start"; }
  sleep 0.5
done
docker exec "$NAME" /dovecot/sbin/dovecot -c /it/poor.conf
docker exec "$NAME" /dovecot/sbin/dovecot -c /it/untrusted.conf
# The CA certificate only (docker cp cannot read a tmpfs; openssl prints the certificate, never a key).
docker exec "$NAME" openssl x509 -in /srv/vmail/tls-ca.crt > "$DIR/ca.crt"

# Wait for every published port to accept a TLS handshake (any certificate: this only checks the listener).
for p in "$P_TLS" "$P_POOR" "$P_UNTRUSTED"; do
  i=0
  until echo | openssl s_client -connect "127.0.0.1:$p" >/dev/null 2>&1; do
    i=$((i + 1)); [ "$i" -gt 60 ] && { docker logs "$NAME" >&2; fail "port $p does not answer"; }
    sleep 0.5
  done
done

# NAME=value lines, no quotes and no spaces in any value: `env $(cat file)` and $GITHUB_ENV read them as is.
cat > "$DIR/it.env" <<ENV
MM_IT_IMAP_HOST=localhost
MM_IT_IMAP_PORT=$P_TLS
MM_IT_IMAP_STARTTLS_PORT=$P_STARTTLS
MM_IT_IMAP_POOR_PORT=$P_POOR
MM_IT_IMAP_UNTRUSTED_PORT=$P_UNTRUSTED
MM_IT_USERS={"alice@it.example.test":"it-throwaway-alice-7Qm2","bob@it.example.test":"it-throwaway-bob-4Zx9","carol@it.example.test":"it-throwaway-carol-8Wv3"}
MM_IT_CA_FILE=$DIR/ca.crt
MM_IT_CONTAINER=$NAME
NODE_EXTRA_CA_CERTS=$DIR/ca.crt
ENV
say "ready (env file below; run: env \$(cat <file>) npm run test:integration)"
printf '%s\n' "$DIR/it.env"
