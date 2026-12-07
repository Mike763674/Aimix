"""One read-only quota GET using the exact live Claude process's account/route.

No login, token refresh, AI process launch, terminal input or configuration write.
The original OAuth token is kept inside this short-lived helper and never returned.
"""
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

_win32_spec = importlib.util.spec_from_file_location("aimix_win32_common", Path(__file__).with_name("win32_common.py"))
win32 = importlib.util.module_from_spec(_win32_spec)
_win32_spec.loader.exec_module(win32)

URL = 'https://api.anthropic.com/api/oauth/usage'
UUID = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
MAX_BYTES = 262144


class UsageError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def same(left, right):
    return os.path.normcase(os.path.abspath(left)) == os.path.normcase(os.path.abspath(right))


def read_json(file, maximum=MAX_BYTES):
    file = Path(file)
    parent = file.parent
    if parent.is_symlink() or not same(parent.resolve(strict=True), parent):
        raise UsageError('USAGE_ACCOUNT_PATH_UNSAFE')
    before = file.lstat()
    if not file.is_file() or file.is_symlink() or before.st_nlink != 1 or before.st_size > maximum or not same(file.resolve(strict=True), file):
        raise UsageError('USAGE_ACCOUNT_PATH_UNSAFE')
    # Shared with delete: the live Claude may atomically replace this file.
    with win32.open_shared_read(file, 'rb') as handle:
        opened = os.fstat(handle.fileno())
        if (before.st_dev, before.st_ino) != (opened.st_dev, opened.st_ino):
            raise UsageError('USAGE_ACCOUNT_CHANGED')
        raw = handle.read(maximum + 1)
        after = file.lstat()
        if len(raw) > maximum or (opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or file.is_symlink() or not same(file.resolve(strict=True), file) or not same(parent.resolve(strict=True), parent):
            raise UsageError('USAGE_ACCOUNT_CHANGED')
    return json.loads(raw.decode('utf-8-sig'))


def selected_route(environment, config_dir):
    if not environment.get('CLAUDE_CONFIG_DIR') or not same(environment['CLAUDE_CONFIG_DIR'], config_dir):
        raise UsageError('USAGE_CONFIG_UNCONFIRMED')
    # Alternate endpoints/auth modes or custom TLS settings must be handled by
    # the original CLI itself. Never substitute AImix's ambient environment.
    forbidden = ('ANTHROPIC_BASE_URL', 'CLAUDE_CODE_CUSTOM_OAUTH_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
                 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
                 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_CUSTOM_HEADERS',
                 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSL_CERT_FILE', 'SSL_CERT_DIR')
    if any(environment.get(key, '').strip() for key in forbidden):
        raise UsageError('USAGE_ROUTE_UNSUPPORTED')
    proxies = [environment.get(key, '').strip() for key in ('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy')]
    present = [value for value in proxies if value]
    if not present or len(set(present)) != 1:
        raise UsageError('USAGE_PROXY_UNCONFIRMED')
    proxy = urllib.parse.urlsplit(present[0])
    if proxy.scheme != 'http' or proxy.hostname not in ('127.0.0.1', 'localhost', '::1') or not proxy.port or proxy.username or proxy.password or proxy.path not in ('', '/') or proxy.query or proxy.fragment:
        raise UsageError('USAGE_PROXY_UNSUPPORTED')
    bypass = [item.strip().lower() for key in ('NO_PROXY', 'no_proxy') for item in environment.get(key, '').split(',') if item.strip()]
    if any(item not in ('localhost', '127.0.0.1', '::1', '[::1]') for item in bypass):
        raise UsageError('USAGE_PROXY_BYPASS_UNCONFIRMED')
    return present[0]


def selected_token(credentials, now_ms):
    oauth = credentials.get('claudeAiOauth') if isinstance(credentials, dict) else None
    if not isinstance(oauth, dict) or not isinstance(oauth.get('accessToken'), str) or not oauth['accessToken'] or len(oauth['accessToken']) > 8192 or any(ord(c) < 33 or ord(c) > 126 for c in oauth['accessToken']):
        raise UsageError('USAGE_TOKEN_UNAVAILABLE')
    expiry = oauth.get('expiresAt')
    if not isinstance(expiry, (int, float)) or isinstance(expiry, bool) or not math.isfinite(expiry) or expiry <= now_ms + 5000:
        raise UsageError('USAGE_TOKEN_EXPIRED')
    if not isinstance(oauth.get('scopes'), list) or 'user:profile' not in oauth['scopes']:
        raise UsageError('USAGE_TOKEN_SCOPE_UNCONFIRMED')
    return oauth['accessToken']


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, new_url):
        raise UsageError('USAGE_REDIRECT_REFUSED')


class FixedProxy(urllib.request.ProxyHandler):
    """Bypass urllib's ambient no_proxy lookup: this route is mandatory."""
    def __init__(self, proxy):
        self.selected = urllib.parse.urlsplit(proxy)
        super().__init__({'https': proxy})

    def proxy_open(self, request, proxy, type):
        if request.full_url != URL or request.type != 'https':
            raise UsageError('USAGE_TARGET_REFUSED')
        request.set_proxy(self.selected.netloc, 'http')
        return None


def fetch_usage(proxy, token):
    opener = urllib.request.build_opener(FixedProxy(proxy), NoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    request = urllib.request.Request(URL, headers={'Authorization': 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'Accept': 'application/json', 'User-Agent': 'AImix-Quota/0.15'}, method='GET')
    try:
        with opener.open(request, timeout=7) as response:
            if response.status != 200 or response.geturl() != URL:
                raise UsageError('USAGE_HTTP_FAILED')
            raw = response.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES:
                raise UsageError('USAGE_RESPONSE_TOO_LARGE')
            value = json.loads(raw.decode('utf-8'))
    except urllib.error.HTTPError as error:
        raise UsageError({401: 'USAGE_TOKEN_REJECTED', 403: 'USAGE_ACCESS_DENIED', 429: 'USAGE_RATE_LIMITED'}.get(error.code, 'USAGE_HTTP_FAILED')) from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise UsageError('USAGE_NETWORK_UNAVAILABLE') from None
    if not isinstance(value, dict):
        raise UsageError('USAGE_RESPONSE_INVALID')
    # Retain only the public numeric/reset fields needed by the parent parser.
    result = {}
    for name in ('five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'):
        item = value.get(name)
        if not isinstance(item, dict):
            continue
        amount = item.get('utilization')
        reset = item.get('resets_at')
        result[name] = {'utilization': amount if isinstance(amount, (int, float)) and not isinstance(amount, bool) and math.isfinite(amount) and 0 <= amount <= 100 else None,
                        'resets_at': reset if isinstance(reset, str) and len(reset) <= 64 else None}
    if not result:
        raise UsageError('USAGE_RESPONSE_INVALID')
    return result


def execute(request):
    if os.name != 'nt' or not isinstance(request, dict) or set(request) != {'pid', 'expectedExe', 'expectedCreatedAt', 'configDir', 'sessionId'}:
        raise UsageError('USAGE_REQUEST_INVALID')
    if type(request['pid']) is not int or request['pid'] <= 0 or not isinstance(request['expectedExe'], str) or Path(request['expectedExe']).name.lower() != 'claude.exe' or not os.path.isabs(request['expectedExe']) or not isinstance(request['expectedCreatedAt'], str) or not request['expectedCreatedAt'].isdigit() or not UUID.fullmatch(request['sessionId'] or '') or not os.path.isabs(request['configDir']):
        raise UsageError('USAGE_REQUEST_INVALID')
    # Import this already installed metadata library only for the bound PID.
    import psutil
    spec = importlib.util.spec_from_file_location('aimix_usage_identity', Path(__file__).with_name('console_bridge.py'))
    native = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(native)
    win = native.Win32()
    handle = win.open_process(request['pid'])
    try:
        def verify():
            native.check_identity(win, handle, request['expectedExe'], request['expectedCreatedAt'])
            registry = read_json(Path(request['configDir']) / 'sessions' / (str(request['pid']) + '.json'), 65536)
            if registry.get('pid') != request['pid'] or str(registry.get('sessionId', '')).lower() != request['sessionId'].lower():
                raise UsageError('USAGE_SESSION_CHANGED')
        verify()
        process = psutil.Process(request['pid'])
        route = selected_route(process.environ(), request['configDir'])
        account = read_json(Path(request['configDir']) / '.claude.json', 2 * 1024 * 1024).get('oauthAccount', {}).get('accountUuid')
        if not UUID.fullmatch(account or ''):
            raise UsageError('USAGE_ACCOUNT_UNCONFIRMED')
        credentials = read_json(Path(request['configDir']) / '.credentials.json', 32768)
        token = selected_token(credentials, time.time() * 1000)
        verify()
        if selected_route(process.environ(), request['configDir']) != route:
            raise UsageError('USAGE_ROUTE_CHANGED')
        usage = fetch_usage(route, token)
        verify()
        current_account = read_json(Path(request['configDir']) / '.claude.json', 2 * 1024 * 1024).get('oauthAccount', {}).get('accountUuid')
        if account != current_account or selected_route(process.environ(), request['configDir']) != route:
            raise UsageError('USAGE_ACCOUNT_CHANGED')
        return {'ok': True, 'code': 'USAGE_READ', 'capturedAt': int(time.time() * 1000), 'utilization': usage}
    finally:
        win.api.CloseHandle(handle)


if __name__ == '__main__':
    try:
        raw = sys.stdin.buffer.readline(16385)
        if len(raw) > 16384:
            raise UsageError('USAGE_REQUEST_INVALID')
        result = execute(json.loads(raw.decode('utf-8')))
    except Exception as error:
        code = getattr(error, 'code', '')
        result = {'ok': False, 'code': code if isinstance(code, str) and re.fullmatch(r'[A-Z][A-Z0-9_]{0,63}', code) else 'USAGE_READ_FAILED'}
    print(json.dumps(result, ensure_ascii=True))
