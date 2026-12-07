"""Read-only process facts about the Claude desktop client (not the CLI).

One operation, "inspect": the exact main process named by the caller, any other
main instance of the same installation, and the direct child processes that
run from the client's own Claude Code folder. It reports identities (PID, image
path, FILETIME creation time), the main process's parent-less argument list and
nothing else. No window, input, UI Automation, file write, network call,
environment read or process creation happens here; policy stays in Node.
"""
import ctypes
import importlib.util
import json
import os
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("aimix_lifecycle", Path(__file__).with_name("lifecycle_bridge.py"))
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)
console = lifecycle.console
BridgeError = console.BridgeError
HANDLE = ctypes.c_void_p
MAX_ARGUMENTS = 64
MAX_REPORTED = 32


class UnicodeString(ctypes.Structure):
    _fields_ = [("length", ctypes.c_ushort), ("maximum", ctypes.c_ushort), ("buffer", ctypes.c_void_p)]


def folded(value):
    return os.path.normcase(os.path.normpath(value))


def inside(path, root):
    path, root = folded(path), folded(root).rstrip("\\/")
    return path.startswith(root + os.sep)


def root_value(request, key):
    value = lifecycle.path_value(request.get(key))
    if len(value) > 1024: raise BridgeError("INVALID_DESKTOP_REQUEST", "目录过长。")
    return value


def arguments(handle):
    """Argument list of a process the caller may query (Windows 8.1+)."""
    ntdll = ctypes.WinDLL("ntdll")
    shell = ctypes.WinDLL("shell32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    ntdll.NtQueryInformationProcess.argtypes = [HANDLE, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong)]
    ntdll.NtQueryInformationProcess.restype = ctypes.c_long
    shell.CommandLineToArgvW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_int)]
    shell.CommandLineToArgvW.restype = ctypes.POINTER(ctypes.c_wchar_p)
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    size = ctypes.c_ulong(0)
    ntdll.NtQueryInformationProcess(handle, 60, None, 0, ctypes.byref(size))
    if not 0 < size.value <= 65536: raise BridgeError("DESKTOP_ARGUMENTS_UNAVAILABLE", "无法读取客户端启动参数。")
    buffer = ctypes.create_string_buffer(size.value)
    if ntdll.NtQueryInformationProcess(handle, 60, buffer, size, ctypes.byref(size)) < 0:
        raise BridgeError("DESKTOP_ARGUMENTS_UNAVAILABLE", "无法读取客户端启动参数。")
    text = UnicodeString.from_buffer(buffer)
    line = ctypes.wstring_at(text.buffer, text.length // 2) if text.buffer else ""
    count = ctypes.c_int(0)
    parsed = shell.CommandLineToArgvW(line, ctypes.byref(count))
    if not parsed: raise BridgeError("DESKTOP_ARGUMENTS_UNAVAILABLE", "无法解析客户端启动参数。")
    try:
        if not 0 < count.value <= MAX_ARGUMENTS: raise BridgeError("DESKTOP_ARGUMENTS_UNAVAILABLE", "客户端启动参数数量超出范围。")
        return [parsed[index] for index in range(1, count.value)]
    finally: kernel.LocalFree(parsed)


def describe(native, pid, with_arguments, root=None):
    opened = native.open(pid)
    if opened is None: return None
    handle, identity = opened
    try:
        # Arguments are read only from processes of the client installation,
        # never from unrelated programs that share an image name (e.g. the CLI).
        if root is not None and not inside(identity["exe"], root): return None
        if with_arguments: identity["arguments"] = [value[:512] for value in arguments(handle)]
        # The identity is read again so a PID reused mid-read is never reported.
        if not lifecycle.same_identity(identity, {"pid": pid, **native.win.identity(handle)}):
            raise BridgeError("DESKTOP_IDENTITY_CHANGED", "客户端进程在核对期间发生变化。")
        return identity
    finally: native.api.CloseHandle(handle)


def inspect(request):
    if set(request) != {"operation", "mainPid", "mainName", "mainRoot", "childName", "childRoot"}:
        raise BridgeError("INVALID_DESKTOP_REQUEST", "客户端核对请求字段无效。")
    main_pid = request["mainPid"]
    if type(main_pid) is not int or not 0 < main_pid < 0xffffffff: raise BridgeError("INVALID_DESKTOP_REQUEST", "客户端进程编号无效。")
    names = [request["mainName"], request["childName"]]
    if not all(isinstance(name, str) and name.lower().endswith(".exe") and 4 < len(name) <= 64 and "\\" not in name and "/" not in name for name in names):
        raise BridgeError("INVALID_DESKTOP_REQUEST", "进程名称无效。")
    main_root, child_root = root_value(request, "mainRoot"), root_value(request, "childRoot")
    native = lifecycle.Native()
    table = native.table()
    entry = table.get(main_pid)
    main = None
    if entry and entry["name"].lower() == names[0].lower():
        main = describe(native, main_pid, True)
    others, children = [], []
    for pid, value in sorted(table.items()):
        if pid == main_pid: continue
        name = value["name"].lower()
        if name == names[0].lower():
            other = describe(native, pid, True, main_root)
            # Chromium helper processes carry --type=...; only main instances count.
            if other and not any(item.startswith("--type=") for item in other["arguments"]):
                if len(others) >= MAX_REPORTED: raise BridgeError("DESKTOP_SCAN_LIMIT", "客户端进程数量超出核对上限。")
                others.append({"pid": other["pid"], "exe": other["exe"], "createdAt": other["createdAt"]})
        if main and value["parentPid"] == main_pid and name == names[1].lower():
            child = describe(native, pid, False, child_root)
            if child:
                if len(children) >= MAX_REPORTED: raise BridgeError("DESKTOP_SCAN_LIMIT", "客户端会话进程数量超出核对上限。")
                children.append(child)
    return {"ok": True, "code": "DESKTOP_INSPECTED", "main": main, "otherMains": others, "children": children}


def main():
    output_fd = os.dup(sys.stdout.fileno())
    result = None
    output_failed = False
    try:
        raw = sys.stdin.buffer.readline(65537)
        if len(raw) > 65536: raise BridgeError("REQUEST_TOO_LARGE", "请求超过上限。")
        request = json.loads(raw.decode("utf-8"))
        if not isinstance(request, dict) or request.get("operation") != "inspect": raise BridgeError("INVALID_OPERATION", "不支持的客户端核对动作。")
        result = inspect(request)
    except BridgeError as failure:
        result = {"ok": False, "code": failure.code, **failure.details}
    except Exception:
        result = {"ok": False, "code": "DESKTOP_NATIVE_ERROR"}
    finally:
        try: console.write_all(output_fd, json.dumps(result, ensure_ascii=True).encode("ascii") + b"\n")
        except (OSError, ValueError, TypeError): output_failed = True
        finally:
            try: os.close(output_fd)
            except OSError: output_failed = True
    return 3 if output_failed else 0 if result and result.get("ok") else 2


if __name__ == "__main__": raise SystemExit(main())
