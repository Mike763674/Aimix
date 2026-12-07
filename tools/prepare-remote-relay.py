"""One-time relay credentials; website TLS keys are managed separately by lego.

Requires the deployment machine's Python cryptography package. Never overwrites
an existing relay identity. All generated material stays in .aimix-local/remote.
"""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import ipaddress
import json
import os
import secrets
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

ROOT = Path(__file__).resolve().parents[1]
REMOTE = ROOT / '.aimix-local' / 'remote'
TLS = REMOTE / 'relay-tls'
SERVER = REMOTE / 'server-bundle'
IP = '203.0.113.10'
HTTPS_PORT = 4443
ACME_RELAY_PORT = 47080


def main():
    if TLS.exists() or SERVER.exists() or (REMOTE / 'frpc.toml').exists():
        raise SystemExit('Existing relay identity found; refusing to overwrite.')
    TLS.mkdir(parents=True)
    SERVER.mkdir()
    now = datetime.now(timezone.utc)
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'AImix private relay CA')])
    ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name)
          .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
          .not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=3650))
          .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
          .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), critical=True)
          .sign(ca_key, hashes.SHA256()))

    def restrict(target):
        if os.name != 'nt':
            os.chmod(target, 0o600)
    def write_key(key, target):
        target.write_bytes(key.private_bytes(serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        restrict(target)
    def write_cert(cert, target):
        target.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    write_key(ca_key, TLS / 'ca.key')
    write_cert(ca, TLS / 'ca.crt')
    write_cert(ca, SERVER / 'ca.crt')
    for name, target, usage in [('server', SERVER, ExtendedKeyUsageOID.SERVER_AUTH),
                                ('client', TLS, ExtendedKeyUsageOID.CLIENT_AUTH)]:
        key = ec.generate_private_key(ec.SECP256R1())
        builder = (x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'AImix relay '+name)]))
            .issuer_name(ca.subject).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=1825))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([usage]), critical=True)
            .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), critical=True))
        if name == 'server':
            builder = builder.add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(IP))]), critical=False)
        cert = builder.sign(ca_key, hashes.SHA256())
        write_key(key, target / (name+'.key'))
        write_cert(cert, target / (name+'.crt'))
    token = secrets.token_hex(32)
    (SERVER / 'frps.toml').write_text(f'''bindAddr = "0.0.0.0"
bindPort = 7000
proxyBindAddr = "0.0.0.0"
# Firewall must deny external access to {ACME_RELAY_PORT}/tcp (loopback nginx ACME proxy only).
allowPorts = [{{ single = {HTTPS_PORT} }}, {{ single = {ACME_RELAY_PORT} }}]
maxPortsPerClient = 2
auth.method = "token"
auth.token = "{token}"
auth.additionalScopes = ["HeartBeats", "NewWorkConns"]
transport.tls.force = true
transport.tls.certFile = "/etc/aimix-frp/server.crt"
transport.tls.keyFile = "/etc/aimix-frp/server.key"
transport.tls.trustedCaFile = "/etc/aimix-frp/ca.crt"
log.to = "console"
log.level = "info"
log.disablePrintColor = true
''', encoding='utf-8')
    restrict(SERVER / 'frps.toml')
    local_tls = TLS.as_posix()
    (REMOTE / 'frpc.toml').write_text(f'''serverAddr = "{IP}"
serverPort = 7000
loginFailExit = false
auth.method = "token"
auth.token = "{token}"
auth.additionalScopes = ["HeartBeats", "NewWorkConns"]
transport.tls.enable = true
transport.tls.serverName = "{IP}"
transport.tls.certFile = "{local_tls}/client.crt"
transport.tls.keyFile = "{local_tls}/client.key"
transport.tls.trustedCaFile = "{local_tls}/ca.crt"
transport.tls.disableCustomTLSFirstByte = true
log.to = "console"
log.level = "info"
log.disablePrintColor = true

[[proxies]]
name = "aimix-https"
type = "tcp"
localIP = "127.0.0.1"
localPort = 43181
remotePort = {HTTPS_PORT}

[[proxies]]
name = "aimix-acme-http01"
type = "tcp"
localIP = "127.0.0.1"
localPort = 43182
remotePort = {ACME_RELAY_PORT}
''', encoding='utf-8')
    restrict(REMOTE / 'frpc.toml')
    print(json.dumps({'created': True, 'publicIP': IP, 'allowedRelayPorts': [HTTPS_PORT, ACME_RELAY_PORT],
                      'mutualTLS': True, 'tokenPrinted': False}))


if __name__ == '__main__':
    main()
