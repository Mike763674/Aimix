"""Build explicit notification test instrumentation for the owned emulator only.

This does not install anything, mint credentials, change a release pointer or
publish test hooks in AImix. The final app contains no instrumentation code.
"""
from pathlib import Path
import os
import subprocess
import tempfile
import zipfile
import json

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / '.aimix-local/android'


def run(arguments):
    result = subprocess.run([str(v) for v in arguments], cwd=ROOT, capture_output=True, encoding='utf-8', errors='replace')
    if result.returncode:
        raise RuntimeError(result.stderr[-3000:] or result.stdout[-3000:])
    return result.stdout


def main():
    sdk = Path(os.environ['LOCALAPPDATA']) / 'Android/Sdk'
    tools = sdk / 'build-tools/36.1.0'
    platform = sdk / 'platforms/android-36/android.jar'
    jdk = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Android/Android Studio/jbr/bin'
    work = Path(tempfile.mkdtemp(prefix='notification-probe-', dir=OUT / 'builds'))
    classes, dex = work / 'classes', work / 'dex'
    classes.mkdir(); dex.mkdir()
    source = ROOT / 'android/tests/instrumentation'
    run([tools / 'aapt2.exe', 'link', '-o', work / 'probe.apk', '--manifest', source / 'AndroidManifest.xml', '-I', platform])
    run([jdk / 'javac.exe', '-encoding', 'UTF-8', '--release', '8', '-classpath', platform, '-d', classes, *source.glob('*.java')])
    run([jdk / 'java.exe', '-cp', tools / 'lib/d8.jar', 'com.android.tools.r8.D8', '--release', '--min-api', '26', '--lib', platform, '--output', dex, *classes.rglob('*.class')])
    with zipfile.ZipFile(work / 'probe.apk', 'a') as archive:
        archive.write(dex / 'classes.dex', 'classes.dex', compress_type=zipfile.ZIP_DEFLATED)
    run([tools / 'zipalign.exe', '-f', '-p', '4', work / 'probe.apk', work / 'aligned.apk'])
    signing = OUT / 'signing'
    assert (signing / 'aimix.pk8').is_file() and (signing / 'aimix-cert.pem').is_file(), 'Do not generate a new signing identity for a test'
    output = OUT / 'AImix-notification-probe.apk'
    run([jdk / 'java.exe', '-jar', tools / 'lib/apksigner.jar', 'sign', '--key', signing / 'aimix.pk8', '--cert', signing / 'aimix-cert.pem', '--out', output, work / 'aligned.apk'])
    run([jdk / 'java.exe', '-jar', tools / 'lib/apksigner.jar', 'verify', output])
    print(json.dumps({'apk': str(output), 'installed': False, 'published': False}))


if __name__ == '__main__':
    main()
