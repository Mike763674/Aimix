#!/bin/sh
# Run only on the explicitly selected AImix VPS. The bundle contains relay
# credentials only: no website TLS key, device records, AI credentials or code.
set -eu
umask 077
test "$(id -u)" = 0
test -d /root/aimix-relay-deploy
cd /root/aimix-relay-deploy
test -f frps.toml
test -f server.crt
test -f server.key
test -f ca.crt
test -f aimix-frps.service
version=0.71.1
archive=frp_0.71.1_linux_amd64.tar.gz
curl --fail --location --silent --show-error --max-time 180 \
  "https://github.com/fatedier/frp/releases/download/v${version}/${archive}" -o "$archive"
printf '%s  %s\n' '1d9875210972a5d1a62b2dc4c48df45ab0af05d3ca1b5e494a014428259df803' "$archive" | sha256sum -c -
tar -xzf "$archive" "frp_${version}_linux_amd64/frps"
id aimix-frp >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin aimix-frp
install -d -m 0755 "/opt/aimix-frp/$version"
install -m 0755 "frp_${version}_linux_amd64/frps" "/opt/aimix-frp/$version/frps"
install -d -m 0750 -o root -g aimix-frp /etc/aimix-frp
stage_dir=$(mktemp -d /tmp/aimix-frp-verify.XXXXXX)
trap 'rm -rf "$stage_dir"' EXIT
for file in ca.crt server.crt server.key; do
  install -m 0600 "$file" "$stage_dir/$file"
done
sed "s#/etc/aimix-frp/#$stage_dir/#g" frps.toml > "$stage_dir/frps.toml"
"/opt/aimix-frp/$version/frps" verify -c "$stage_dir/frps.toml"
for file in frps.toml ca.crt server.crt server.key; do
  install -m 0640 -o root -g aimix-frp "$file" "/etc/aimix-frp/$file"
done
"/opt/aimix-frp/$version/frps" verify -c /etc/aimix-frp/frps.toml
install -m 0644 aimix-frps.service /etc/systemd/system/aimix-frps.service
systemctl daemon-reload
systemctl enable aimix-frps.service
systemctl restart aimix-frps.service
systemctl is-active aimix-frps.service
