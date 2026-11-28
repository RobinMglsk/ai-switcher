#!/usr/bin/env bash
# Makes a small private certificate authority and a server certificate for ai-switch (passkeys need https).
#
#   scripts/make-ca.sh --host ai-switch.home.arpa [--ip 192.0.2.10]... [--out ./tls] [--ca-dir ./tls-ca] [--days 825]
#
#   --out     server.crt, server.key and a copy of ca.crt: this folder goes to the server (data/tls)
#   --ca-dir  ca.key and ca.crt: the key can sign certificates for this host name, keep it OFF the server
#   --ip      extra IP addresses to put in the certificate (repeatable); 127.0.0.1 and localhost are always there
#
# Run it again with the same --ca-dir to renew the server certificate under the same CA: the devices that trust ca.crt
# need nothing new. The CA is limited (name constraints) to the host name, localhost and the --ip addresses it was made
# with, so a stolen CA key cannot be used to impersonate other sites or devices on a device that trusts it. A new --ip needs a
# new CA (use a new --ca-dir). Needs only openssl.
set -euo pipefail

HOST=""; OUT="./tls"; CA_DIR="./tls-ca"; DAYS=825; IPS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="${2:?}"; shift 2 ;;
    --ip) IPS+=("${2:?}"); shift 2 ;;
    --out) OUT="${2:?}"; shift 2 ;;
    --ca-dir) CA_DIR="${2:?}"; shift 2 ;;
    --days) DAYS="${2:?}"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -n "$HOST" ] || { echo "--host is required, e.g. --host ai-switch.home.arpa" >&2; exit 2; }
[[ "$HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || { echo "--host must be a lower-case DNS name (no IP address, no port)" >&2; exit 2; }
[[ "$HOST" =~ ^[0-9.]+$ ]] && { echo "--host must be a name: passkeys do not work on a bare IP address" >&2; exit 2; }
[[ "$DAYS" =~ ^[0-9]+$ ]] && [ "$DAYS" -ge 1 ] && [ "$DAYS" -le 3650 ] || { echo "--days must be 1 to 3650" >&2; exit 2; }
for ip in "${IPS[@]:-}"; do [ -z "$ip" ] || [[ "$ip" =~ ^[0-9a-fA-F:.]+$ ]] || { echo "not an IP address: $ip" >&2; exit 2; }; done
command -v openssl >/dev/null || { echo "openssl is needed" >&2; exit 1; }

umask 077
mkdir -p "$OUT" "$CA_DIR"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

if [ -f "$CA_DIR/ca.key" ] && [ -f "$CA_DIR/ca.crt" ]; then
  echo "==> reusing the CA in $CA_DIR"
else
  echo "==> creating the CA in $CA_DIR (valid 10 years)"
  # IP addresses are a separate name type: without IP subtrees the CA could certify ANY address on the network
  IPC="permitted;IP:127.0.0.1/255.255.255.255, permitted;IP:::1/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"
  for ip in "${IPS[@]:-}"; do
    [ -z "$ip" ] && continue
    if [[ "$ip" == *:* ]]; then IPC="$IPC, permitted;IP:$ip/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"; else IPC="$IPC, permitted;IP:$ip/255.255.255.255"; fi
  done
  cat > "$WORK/ca.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = AI Switch local CA ($HOST)
O = AI Switch
[ext]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;DNS:$HOST, permitted;DNS:localhost, $IPC
CNF
  openssl ecparam -name prime256v1 -genkey -noout -out "$CA_DIR/ca.key" 2>/dev/null
  openssl req -x509 -new -key "$CA_DIR/ca.key" -sha256 -days 3650 -config "$WORK/ca.cnf" -out "$CA_DIR/ca.crt"
fi

echo "==> creating the server certificate for $HOST (valid $DAYS days)"
SAN="DNS:$HOST,DNS:localhost,IP:127.0.0.1"
for ip in "${IPS[@]:-}"; do [ -z "$ip" ] || SAN="$SAN,IP:$ip"; done
cat > "$WORK/srv.cnf" <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = $HOST
[ext]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = $SAN
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
CNF
openssl ecparam -name prime256v1 -genkey -noout -out "$OUT/server.key" 2>/dev/null
openssl req -new -key "$OUT/server.key" -config "$WORK/srv.cnf" -out "$WORK/srv.csr"
openssl x509 -req -in "$WORK/srv.csr" -CA "$CA_DIR/ca.crt" -CAkey "$CA_DIR/ca.key" -CAcreateserial -CAserial "$WORK/ca.srl" \
  -days "$DAYS" -sha256 -extfile "$WORK/srv.cnf" -extensions ext -out "$OUT/server.crt" 2>/dev/null
cp "$CA_DIR/ca.crt" "$OUT/ca.crt"
chmod 600 "$OUT/server.key" "$CA_DIR/ca.key"
chmod 644 "$OUT/server.crt" "$OUT/ca.crt"
openssl verify -CAfile "$CA_DIR/ca.crt" "$OUT/server.crt" >/dev/null 2>&1 || {
  rm -f "$OUT/server.crt" "$OUT/server.key"
  echo "the CA in $CA_DIR does not permit this certificate (a --ip it was not made with?). Use a new --ca-dir for a new CA." >&2
  exit 1
}

echo
echo "done."
echo "  server certificate: $OUT/server.crt  (expires $(openssl x509 -in "$OUT/server.crt" -noout -enddate | cut -d= -f2))"
echo "  names in it:        $SAN"
echo "  CA fingerprint:     $(openssl x509 -in "$CA_DIR/ca.crt" -noout -fingerprint -sha256 | cut -d= -f2)"
echo
echo "next:"
echo "  1. copy $OUT/server.crt and $OUT/server.key to the server's data/tls folder (scripts/deploy.sh does it for TLS_DIR=$OUT)"
echo "  2. install $OUT/ca.crt on every device that opens the site (README: Install the CA); check the fingerprint above on the device"
echo "  3. keep $CA_DIR/ca.key somewhere safe and OFF the server"
