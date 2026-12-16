#!/bin/sh
# Makes the THROWAWAY TLS material of the integration Dovecot. Runs INSIDE the container, as its unprivileged
# user, before Dovecot starts (scripts/it-up.sh; the image has openssl but no coreutils), writing into the tmpfs
# directory $1 (default /srv/vmail):
#   tls-ca.crt            the throwaway CA; the ONLY file read out to the host (openssl x509), to be trusted by the
#                         test process alone through NODE_EXTRA_CA_CERTS
#   tls-server.{crt,key}  localhost / 127.0.0.1, signed by that CA (main and poor instances)
#   tls-other.{crt,key}   signed by a second, unrelated CA (the untrusted instance: must fail at stage `tls`)
# Neither CA private key is ever written to a file: each lives in a shell variable and reaches openssl on a file
# descriptor, and is gone when this script ends. Every file is created 0600 (umask), owned by the container user.
set -eu
umask 077
out="${1:-/srv/vmail}"
ext='subjectAltName=DNS:localhost,IP:127.0.0.1'

# make_pair <ca-name> <ca-cert-out-or-empty> <server-prefix> <serial>
make_pair() {
  ca_key=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)
  ca_crt=$(openssl req -x509 -new -key /dev/fd/3 -days 2 -subj "/CN=$1" \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 3<<KEY
$ca_key
KEY
)
  [ -n "$2" ] && printf '%s\n' "$ca_crt" > "$2"
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$3.key" 2>/dev/null
  openssl req -new -key "$3.key" -subj '/CN=localhost' -addext "$ext" 2>/dev/null \
    | openssl x509 -req -in /dev/stdin -CA /dev/fd/4 -CAkey /dev/fd/3 -set_serial "$4" -days 2 \
        -copy_extensions copyall -out "$3.crt" 2>/dev/null 3<<KEY 4<<CRT
$ca_key
KEY
$ca_crt
CRT
  ca_key=''
}

make_pair 'MailManager IT throwaway CA' "$out/tls-ca.crt" "$out/tls-server" 101
make_pair 'MailManager IT unrelated CA' '' "$out/tls-other" 202
