"""Promote one locally built, signed APK to the authenticated update channel."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
RELEASES = ROOT / '.aimix-local' / 'android' / 'releases'


def execute(args):
    completed = subprocess.run([str(arg) for arg in args], capture_output=True, text=True, encoding='utf-8', errors='replace')
    if completed.returncode:
        raise RuntimeError('Release verification failed: ' + completed.stderr[-1500:])
    return completed.stdout


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('version')
    args = parser.parse_args()
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?', args.version):
        raise RuntimeError('Invalid version name.')
    apk = RELEASES / ('AImix-' + args.version + '.apk')
    report = json.loads(apk.with_suffix('.json').read_text(encoding='utf-8'))
    digest = hashlib.sha256(apk.read_bytes()).hexdigest()
    if report['sha256'] != digest or report['sizeBytes'] != apk.stat().st_size or report['versionName'] != args.version:
        raise RuntimeError('The build report does not match this APK.')
    sdk = Path(os.environ.get('ANDROID_SDK_ROOT') or Path(os.environ['LOCALAPPDATA']) / 'Android' / 'Sdk')
    java = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Android/Android Studio/jbr/bin/java.exe'
    signed = execute([java, '-jar', sdk / 'build-tools/36.1.0/lib/apksigner.jar', 'verify', '--verbose', '--print-certs', apk])
    certificate = re.search(r'Signer #1 certificate SHA-256 digest: ([a-fA-F0-9]+)', signed)
    if not certificate or certificate.group(1).lower() != report['signingCertificateSha256']:
        raise RuntimeError('Unexpected APK signing identity.')
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes
    pinned = x509.load_pem_x509_certificate((ROOT / '.aimix-local/android/signing/aimix-cert.pem').read_bytes()).fingerprint(hashes.SHA256()).hex()
    if pinned != certificate.group(1).lower():
        raise RuntimeError('APK signer differs from the permanent application identity.')
    badging = execute([sdk / 'build-tools/36.1.0/aapt.exe', 'dump', 'badging', apk])
    package = re.search(r"package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'", badging)
    if not package or package.group(1) != 'com.aimix.mobile' or int(package.group(2)) != report['versionCode'] or package.group(3) != args.version:
        raise RuntimeError('Unexpected application package/version.')
    metadata = {'version': 1, 'packageName': package.group(1), 'versionName': args.version, 'versionCode': int(package.group(2)),
                'filename': apk.name, 'size': apk.stat().st_size, 'sha256': digest, 'signingCertificateSha256': pinned}
    target = RELEASES / 'current.json'
    if target.exists():
        prior = json.loads(target.read_text(encoding='utf-8'))
        if prior['versionCode'] > metadata['versionCode']:
            raise RuntimeError('Refusing a version downgrade.')
        if prior['versionCode'] == metadata['versionCode'] and prior['sha256'] != digest:
            raise RuntimeError('A changed release must have a higher versionCode.')
    with tempfile.NamedTemporaryFile(mode='w', dir=RELEASES, prefix='.current-', suffix='.json', encoding='utf-8', delete=False) as handle:
        json.dump(metadata, handle, ensure_ascii=False, indent=2); handle.flush(); os.fsync(handle.fileno()); temporary = Path(handle.name)
    os.replace(temporary, target)
    print(json.dumps(metadata, ensure_ascii=False))


if __name__ == '__main__':
    main()
