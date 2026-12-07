"""Build a signed AImix APK using the already-installed official Android SDK.

No Gradle downloads, AI credentials or system environment changes are required.
The signing identity is generated once in .aimix-local/android/signing and must
be kept for every future covering update. Never distribute that directory.
"""
from pathlib import Path
from datetime import datetime, timedelta, timezone
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PRIVATE = ROOT / '.aimix-local' / 'android'
# The version of a release is set once, in release.json (tools/set-release-version.cjs).
RELEASE = json.loads((ROOT / 'release.json').read_text(encoding='utf-8'))


def run(arguments):
    result = subprocess.run([str(value) for value in arguments], cwd=ROOT, text=True,
                            encoding='utf-8', errors='replace', capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr[-6000:] or result.stdout[-6000:] or 'Build command failed')
    return result.stdout


def signing_identity(directory, require_existing=False):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID
    if require_existing and not directory.is_dir():
        raise RuntimeError('The explicitly selected signing directory is missing.')
    if not require_existing:
        directory.mkdir(parents=True, exist_ok=True)
    if os.name == 'nt' and not require_existing:
        run(['icacls', directory, '/inheritance:r', '/grant:r',
             '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'])
    key_file, cert_file = directory / 'aimix.pk8', directory / 'aimix-cert.pem'
    if require_existing and not (key_file.is_file() and cert_file.is_file()):
        raise RuntimeError('The existing signing identity is incomplete; refusing to generate or modify it.')
    if key_file.exists() != cert_file.exists():
        raise RuntimeError('Incomplete signing identity; refusing to rotate the existing key.')
    if not key_file.exists():
        releases = directory.parent / 'releases'
        if any(releases.glob('AImix-*.apk')) or any(releases.glob('AImix-*.json')):
            raise RuntimeError('Signing identity is missing for an existing release. Restore its backup; a new key cannot update the installed app.')
        key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'AImix Personal App')])
        now = datetime.now(timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
                .public_key(key.public_key()).serial_number(x509.random_serial_number())
                .not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=10000))
                .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
                .sign(key, hashes.SHA256()))
        key_file.write_bytes(key.private_bytes(serialization.Encoding.DER,
                             serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key = serialization.load_der_private_key(key_file.read_bytes(), password=None)
    cert = x509.load_pem_x509_certificate(cert_file.read_bytes())
    public = lambda value: value.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    if public(key.public_key()) != public(cert.public_key()):
        raise RuntimeError('Signing key and certificate do not match.')
    return key_file, cert_file, cert.fingerprint(hashes.SHA256()).hex()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--version-code', type=int, default=RELEASE['versionCode'])
    parser.add_argument('--version-name', default=RELEASE['versionName'])
    parser.add_argument('--signing-dir', type=Path, help='Read an existing signing identity without modifying or copying its directory.')
    args = parser.parse_args()
    if args.version_code < 1 or args.version_code > 2147483647 or len(args.version_name) > 40 or not re.fullmatch(r'\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?', args.version_name):
        raise RuntimeError('Invalid application version.')
    if args.signing_dir is not None and not args.signing_dir.is_absolute():
        raise RuntimeError('The explicitly selected signing directory must be absolute.')
    sdk = Path(os.environ.get('ANDROID_SDK_ROOT') or Path(os.environ['LOCALAPPDATA']) / 'Android' / 'Sdk')
    jdk = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Android' / 'Android Studio' / 'jbr'
    tools = sdk / 'build-tools' / '36.1.0'
    platform = sdk / 'platforms' / 'android-36' / 'android.jar'
    java, javac = jdk / 'bin' / 'java.exe', jdk / 'bin' / 'javac.exe'
    for file in [java, javac, platform, tools / 'aapt2.exe', tools / 'zipalign.exe', tools / 'lib' / 'd8.jar', tools / 'lib' / 'apksigner.jar']:
        if not file.is_file():
            raise RuntimeError('Required installed Android build tool is missing: ' + str(file))
    source = ROOT / 'android' / 'app' / 'src' / 'main'
    (PRIVATE / 'builds').mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix='build-', dir=PRIVATE / 'builds'))
    signed_tmp = None
    try:
        generated, classes, dex = work / 'generated', work / 'classes', work / 'dex'
        for folder in [generated, classes, dex]:
            folder.mkdir()
        run([tools / 'aapt2.exe', 'compile', '--dir', source / 'res', '-o', work / 'resources.zip'])
        run([tools / 'aapt2.exe', 'link', '-o', work / 'unsigned.apk', '--manifest', source / 'AndroidManifest.xml',
             '-I', platform, '--java', generated, '--min-sdk-version', '26', '--target-sdk-version', '36',
             '--version-code', str(args.version_code), '--version-name', args.version_name,
             '--replace-version',
             '--auto-add-overlay', work / 'resources.zip'])
        sources = list((source / 'java').rglob('*.java')) + list(generated.rglob('*.java'))
        source_list = work / 'java-sources.txt'
        source_list.write_text('\n'.join('"' + str(file).replace('\\', '/') + '"' for file in sources), encoding='utf-8')
        run([javac, '-encoding', 'UTF-8', '--release', '8', '-classpath', platform,
             '-d', classes, '@' + str(source_list)])
        run([java, '-cp', tools / 'lib' / 'd8.jar', 'com.android.tools.r8.D8', '--release', '--min-api', '26',
             '--lib', platform, '--output', dex, *classes.rglob('*.class')])
        with zipfile.ZipFile(work / 'unsigned.apk', 'a') as apk:
            for file in dex.glob('*.dex'):
                apk.write(file, file.name, compress_type=zipfile.ZIP_DEFLATED)
            if (source / 'assets').exists():
                for file in (source / 'assets').rglob('*'):
                    if file.is_file():
                        apk.write(file, 'assets/' + file.relative_to(source / 'assets').as_posix(), compress_type=zipfile.ZIP_DEFLATED)
            # The offline origin migration uses the same strict draft schema as the
            # workbench. This library never contains credentials or conversations.
            apk.write(ROOT / 'src' / 'session-memory.js', 'assets/migration-session-memory.js', compress_type=zipfile.ZIP_DEFLATED)
        run([tools / 'zipalign.exe', '-f', '-p', '4', work / 'unsigned.apk', work / 'aligned.apk'])
        key, cert, cert_sha = signing_identity(args.signing_dir or PRIVATE / 'signing', require_existing=args.signing_dir is not None)
        output = PRIVATE / 'releases' / ('AImix-' + args.version_name + '.apk')
        output.parent.mkdir(parents=True, exist_ok=True)
        signed_tmp = output.parent / (output.name + '.' + str(os.getpid()) + '.tmp')
        signer = [java, '-jar', tools / 'lib' / 'apksigner.jar']
        run([*signer, 'sign', '--key', key, '--cert', cert,
             '--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true', '--v4-signing-enabled', 'false',
             '--out', signed_tmp, work / 'aligned.apk'])
        verification = run([*signer, 'verify', '--verbose', '--print-certs', signed_tmp])
        run([tools / 'zipalign.exe', '-c', '-p', '4', signed_tmp])
        metadata = run([tools / 'aapt2.exe', 'dump', 'badging', signed_tmp])
        packaged = re.search(r"package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'", metadata)
        if not packaged or packaged.group(1) != 'com.aimix.mobile' or int(packaged.group(2)) != args.version_code or packaged.group(3) != args.version_name:
            raise RuntimeError('Packaged Android version does not match the requested release; refusing to publish metadata.')
        os.replace(signed_tmp, output)
        signed_tmp = None
        report = {'builtAt': datetime.now(timezone.utc).isoformat(), 'apk': str(output), 'versionName': args.version_name,
                  'versionCode': args.version_code, 'sha256': hashlib.sha256(output.read_bytes()).hexdigest(),
                  'sizeBytes': output.stat().st_size, 'signingCertificateSha256': cert_sha,
                  'signatureVerification': verification, 'packageMetadata': metadata}
        report_tmp = output.with_suffix('.json.' + str(os.getpid()) + '.tmp')
        report_tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        os.replace(report_tmp, output.with_suffix('.json'))
        print(json.dumps({key: report[key] for key in ['apk', 'versionName', 'versionCode', 'sha256', 'sizeBytes', 'signingCertificateSha256']}, ensure_ascii=False))
    finally:
        if signed_tmp is not None and signed_tmp.exists():
            signed_tmp.unlink(missing_ok=True)
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    main()
