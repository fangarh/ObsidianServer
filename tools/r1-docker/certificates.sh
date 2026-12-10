#!/bin/sh
set -eu

if [ -s /r1-ca/ca.pem ] && [ -s /r1-tls/server.key ] && [ -s /r1-tls/server.pem ] &&
   openssl verify -CAfile /r1-ca/ca.pem /r1-tls/server.pem >/dev/null 2>&1; then
  exit 0
fi

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -days 365 -sha256 \
  -subj '/CN=Obsidian R1 local fixture CA' -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout ca.key -out ca.pem
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc \
  -subj '/CN=r1-oidc.localhost' -keyout server.key -out server.csr
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' \
  'extendedKeyUsage=serverAuth' 'subjectAltName=IP:127.0.0.1,DNS:r1-oidc.localhost' > server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days 365 -sha256 -extfile server.ext -out server.pem
install -m 0600 -o node -g node server.key /r1-tls/server.key
install -m 0644 server.pem /r1-tls/server.pem
install -m 0644 ca.pem /r1-ca/ca.pem
