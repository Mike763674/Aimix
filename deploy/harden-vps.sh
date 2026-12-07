#!/bin/sh
# Run only after verifying a separate SSH key session on the existing port.
# Pass the current SSH port explicitly, or let sshd -T report a single port.
set -eu
test "$#" -le 1
if test "$#" -eq 1; then
  AIMIX_SSH_PORT=$1
else
  AIMIX_SSH_PORT=$(/usr/sbin/sshd -T | awk '$1 == "port" { print $2 }' | head -n 1)
fi
case "$AIMIX_SSH_PORT" in ''|*[!0-9]*) echo 'Invalid existing SSH port' >&2; exit 2 ;; esac
test "$AIMIX_SSH_PORT" -ge 1 && test "$AIMIX_SSH_PORT" -le 65535
test "$(id -u)" = 0
test -s /root/.ssh/authorized_keys
grep -q 'aimix-vps-local' /root/.ssh/authorized_keys
# Verify before changing SSH or the firewall; never close the management port
# because a copied deployment script still assumed the previous VPS's port.
/usr/sbin/sshd -T | grep -qx "port $AIMIX_SSH_PORT"
if test -n "${SSH_CONNECTION:-}"; then
  test "${SSH_CONNECTION##* }" = "$AIMIX_SSH_PORT"
fi
cat > /etc/ssh/sshd_config.d/00-aimix.conf <<'EOF'
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
X11Forwarding no
AllowAgentForwarding no
AllowTcpForwarding no
PermitTunnel no
MaxAuthTries 3
LoginGraceTime 30
EOF
/usr/sbin/sshd -t
systemctl reload ssh
ufw default deny incoming
ufw default allow outgoing
ufw limit "$AIMIX_SSH_PORT/tcp" comment 'SSH management'
if test "${AIMIX_KEEP_443:-1}" != "0"; then
  ufw allow 443/tcp comment 'Existing site HTTPS'
fi
ufw allow 4443/tcp comment 'AImix end-to-end HTTPS'
ufw allow 80/tcp comment 'HTTP including ACME HTTP-01 challenge'
ufw allow 7000/tcp comment 'AImix mTLS authenticated relay'
ufw deny 47080/tcp comment 'Block external access to internal ACME relay port'
ufw --force enable
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/aimix-size.conf <<'EOF'
[Journal]
SystemMaxUse=100M
RuntimeMaxUse=30M
MaxRetentionSec=14day
EOF
systemctl restart systemd-journald
cat > /etc/apt/apt.conf.d/52aimix-security <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "false";
EOF
systemctl enable unattended-upgrades
ufw status verbose
/usr/sbin/sshd -T | grep -E '^(port|pubkeyauthentication|passwordauthentication|permitrootlogin|allowtcpforwarding) '
