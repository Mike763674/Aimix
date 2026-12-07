"""Fixed Windows application lifecycle; no network, shell text or environment edits."""
import ctypes
import hashlib
import importlib.util
import json
import os
import re
from pathlib import Path
import sys
import subprocess
import time
import unicodedata

spec = importlib.util.spec_from_file_location("aimix_console", Path(__file__).with_name("console_bridge.py"))
console = importlib.util.module_from_spec(spec)
spec.loader.exec_module(console)
BridgeError = console.BridgeError
trust_spec = importlib.util.spec_from_file_location("aimix_trust", Path(__file__).with_name("claude_trust.py"))
trust_layout = importlib.util.module_from_spec(trust_spec)
trust_spec.loader.exec_module(trust_layout)
project_trust_choice = trust_layout.project_trust_choice
project_trust_prompt = trust_layout.project_trust_prompt
DWORD, HANDLE = ctypes.c_uint32, ctypes.c_void_p
INVALID_HANDLE = ctypes.c_void_p(-1).value
DENIED_NAMES = {"mihomo.exe", "sing-box.exe", "clash.exe", "clash-verge.exe", "xray.exe", "v2ray.exe", "v2rayn.exe", "wireguard.exe", "tailscale.exe", "svchost.exe", "services.exe", "lsass.exe", "csrss.exe", "wininit.exe", "winlogon.exe"}
NETWORK_PATHS = ("\\claudenetwork\\", "\\gptproxy\\", "\\claudestrictlocal\\network\\",
                 "\\chromeproxyprofile\\network\\", "\\claudecode-xx-independent\\network\\",
                 "\\claudecode-line02-independent\\network\\")


class ProcessEntry(ctypes.Structure):
    _fields_ = [("size", DWORD), ("usage", DWORD), ("pid", DWORD), ("heap", ctypes.c_size_t),
                ("module", DWORD), ("threads", DWORD), ("parent", DWORD), ("priority", ctypes.c_long),
                ("flags", DWORD), ("exe", ctypes.c_wchar * 260)]


class ShellInfo(ctypes.Structure):
    _fields_ = [("size", DWORD), ("mask", ctypes.c_ulong), ("window", HANDLE), ("verb", ctypes.c_wchar_p),
                ("file", ctypes.c_wchar_p), ("parameters", ctypes.c_wchar_p), ("directory", ctypes.c_wchar_p),
                ("show", ctypes.c_int), ("instance", HANDLE), ("idList", HANDLE), ("className", ctypes.c_wchar_p),
                ("classKey", HANDLE), ("hotKey", DWORD), ("icon", HANDLE), ("process", HANDLE)]


class Rect(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long), ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


def folded(value):
    return os.path.normcase(os.path.normpath(value))


def path_value(value):
    if not isinstance(value, str) or not os.path.isabs(value) or value.startswith("\\\\") or any(ord(c) < 32 for c in value):
        raise BridgeError("INVALID_LIFECYCLE_PATH", "需要明确的本机路径。")
    return value


class Native:
    def __init__(self):
        self.win = console.Win32()
        self.api = self.win.api
        signatures = {
            "CreateToolhelp32Snapshot": ([DWORD, DWORD], HANDLE),
            "Process32FirstW": ([HANDLE, ctypes.POINTER(ProcessEntry)], ctypes.c_int),
            "Process32NextW": ([HANDLE, ctypes.POINTER(ProcessEntry)], ctypes.c_int),
            "TerminateProcess": ([HANDLE, ctypes.c_uint], ctypes.c_int),
            "GetProcessId": ([HANDLE], DWORD),
        }
        for name, (args, result) in signatures.items():
            fn = getattr(self.api, name); fn.argtypes = args; fn.restype = result

    def table(self):
        handle = self.api.CreateToolhelp32Snapshot(2, 0)
        if handle == INVALID_HANDLE:
            raise BridgeError("PROCESS_SNAPSHOT_FAILED", "无法读取进程身份快照。")
        try:
            entry = ProcessEntry(); entry.size = ctypes.sizeof(entry)
            more = self.api.Process32FirstW(handle, ctypes.byref(entry))
            result = {}
            while more:
                if len(result) >= 20000: raise BridgeError("PROCESS_SNAPSHOT_LIMIT", "进程快照超过上限。")
                result[int(entry.pid)] = {"pid": int(entry.pid), "parentPid": int(entry.parent), "name": entry.exe}
                more = self.api.Process32NextW(handle, ctypes.byref(entry))
            return result
        finally:
            self.api.CloseHandle(handle)

    def open(self, pid, terminate=False):
        handle = self.api.OpenProcess(0x1000 | 0x00100000 | (1 if terminate else 0), False, pid)
        if not handle:
            code = ctypes.get_last_error()
            if code == 87: return None  # No process with this PID.
            # Access denied is not evidence that a process exited. In
            # particular, never report an unkillable launcher as closed.
            if terminate:
                query = self.api.OpenProcess(0x1000 | 0x00100000, False, pid)
                if query:
                    try:
                        if self.api.WaitForSingleObject(query, 0) == 0: return None
                    finally: self.api.CloseHandle(query)
                raise BridgeError("PROCESS_CLOSE_DENIED", "无法取得原进程的终止权限，未确认关闭。")
            raise BridgeError("PROCESS_IDENTITY_UNAVAILABLE", "无法核对应用进程身份，未假定它已退出。")
        try:
            value = self.win.identity(handle)
            return handle, {"pid": pid, "exe": value["exe"], "createdAt": value["createdAt"]}
        except BridgeError as failure:
            self.api.CloseHandle(handle)
            if failure.code == "TARGET_EXITED": return None
            raise


def same_identity(left, right):
    return left.get("pid") == right.get("pid") and left.get("createdAt") == right.get("createdAt") and folded(left.get("exe", "")) == folded(right.get("exe", ""))


def checked_identity(value):
    if not isinstance(value, dict) or type(value.get("pid")) is not int or not 0 < value["pid"] < 0xffffffff or not str(value.get("createdAt", "")).isdecimal():
        raise BridgeError("INVALID_PROCESS_IDENTITY", "缺少明确进程身份。")
    return {"pid": value["pid"], "exe": path_value(value.get("exe")), "createdAt": str(value["createdAt"])}


def matching_roots(native, executable, table=None):
    table = native.table() if table is None else table
    identities = {}
    for pid, item in table.items():
        if item["name"].lower() != os.path.basename(executable).lower(): continue
        opened = native.open(pid)
        if not opened: continue
        handle, value = opened
        native.api.CloseHandle(handle)
        if folded(value["exe"]) == folded(executable): identities[pid] = value
    roots = []
    for pid, value in identities.items():
        ancestor = table[pid]["parentPid"]; visited = {pid}; nested = False
        while ancestor and ancestor not in visited and ancestor in table:
            visited.add(ancestor)
            if ancestor in identities and int(identities[ancestor]["createdAt"]) <= int(value["createdAt"]): nested = True; break
            ancestor = table[ancestor]["parentPid"]
        if not nested: roots.append(value)
    return sorted(roots, key=lambda value: value["pid"])


def live_identity(native, expected):
    opened = native.open(expected["pid"])
    if not opened: return False
    handle, actual = opened
    native.api.CloseHandle(handle)
    return same_identity(expected, actual)


def remaining_close_processes(native, values):
    if not isinstance(values, list) or len(values) > 256 or len({item.get("pid") for item in values if isinstance(item, dict)}) != len(values):
        raise BridgeError("INVALID_CLOSE_WATCH", "遗留进程核对列表无效。")
    remaining = []
    for item in values:
        if not isinstance(item, dict) or type(item.get("pid")) is not int or not 0 < item["pid"] < 0xffffffff or (item.get("createdAt") is not None and (not isinstance(item["createdAt"], str) or not item["createdAt"].isdecimal())):
            raise BridgeError("INVALID_CLOSE_WATCH", "遗留进程身份无效。")
        opened = native.open(item["pid"])
        if not opened: continue
        handle, actual = opened
        native.api.CloseHandle(handle)
        if item.get("createdAt") is None or actual["createdAt"] == item["createdAt"]:
            remaining.append({"pid": item["pid"], "createdAt": item.get("createdAt")})
    return remaining


def launched_by(table, root, launcher):
    # Exact ancestry from this start's own live launcher. Another window of the
    # same account, or the newest PID, never counts as the instance it started.
    if int(root["createdAt"]) < int(launcher["createdAt"]): return False
    ancestor = table.get(root["pid"], {}).get("parentPid"); visited = {root["pid"]}
    while ancestor and ancestor not in visited and ancestor in table:
        if ancestor == launcher["pid"]: return True
        visited.add(ancestor); ancestor = table[ancestor]["parentPid"]
    return False


def empty_default_prompt(screen, default_project):
    cursor = screen.get("cursor")
    if screen.get("clipped") or not isinstance(cursor, dict): return False
    x, y = cursor.get("x"), cursor.get("y")
    if type(x) is not int or type(y) is not int or x < 0 or y < 0: return False
    lines = screen.get("text", "").split("\n")
    if y >= len(lines): return False
    prefixes = ("项目文件夹完整路径（回车使用 ", "项目文件夹路径（回车使用 ")
    normalized = {"".join((prefix + default_project + "）:").split()) for prefix in prefixes}
    # Read-Host can wrap a long default path across an 80-column console.
    # Match the entire bounded logical prompt, never just its final line.
    for start in range(max(0, y - 11), y + 1):
        if not any(lines[start].startswith(prefix) for prefix in prefixes): continue
        actual = "".join(lines[start:y + 1])
        if "".join(actual.split()) not in normalized: continue
        # Cursor must be at the end of the visible last line. It cannot be
        # sitting before hidden draft text or in another console prompt.
        cells = sum(2 if unicodedata.east_asian_width(char) in ("W", "F") else 1 for char in lines[y])
        if x in (cells, cells + 1): return True
    return False


def launcher_prompt(native, identity, default_project, submit=False, selected_project=None):
    expected = checked_identity(identity)
    if os.path.basename(expected["exe"]).lower() not in ("pwsh.exe", "powershell.exe"):
        return {"ready": False}
    opened = native.open(expected["pid"])
    if not opened: return {"ready": False, "exited": True}
    handle, actual = opened
    attached = False; output = None; input_handle = None
    try:
        if not same_identity(expected, actual): raise BridgeError("LAUNCHER_IDENTITY_CHANGED", "原启动进程已变化。")
        native.api.FreeConsole()
        if not native.api.AttachConsole(expected["pid"]): return {"ready": False}
        attached = True
        members = sorted(set(native.win.console_pids()) - {os.getpid()})
        # The original PowerShell Read-Host phase has only the launcher itself.
        # Never send Return once an AI or another console member has appeared.
        if members != [expected["pid"]]: return {"ready": False}
        output = native.win.open_console_output()
        screen = console.capture_screen(native.win, output, 1024, 256)
        if not empty_default_prompt(screen, default_project): return {"ready": False}
        if not submit: return {"ready": True}
        input_handle = native.win.open_console_input()
        count = DWORD()
        if not native.api.GetNumberOfConsoleInputEvents(input_handle, ctypes.byref(count)) or count.value:
            raise BridgeError("LAUNCHER_INPUT_PENDING", "启动窗口有待处理输入，未追加 Enter。")
        console.check_identity(native.win, handle, expected["exe"], expected["createdAt"])
        if sorted(set(native.win.console_pids()) - {os.getpid()}) != members:
            raise BridgeError("LAUNCHER_MEMBERS_CHANGED", "启动控制台成员已变化。")
        text = "" if selected_project is None or folded(selected_project) == folded(default_project) else path_value(selected_project)
        queued = console.queue_input(native.win, handle, input_handle, expected["pid"], expected["exe"], expected["createdAt"], set(members), text, True)
        return {"ready": True, "submitted": True, **queued}
    finally:
        if output: native.api.CloseHandle(output)
        if input_handle: native.api.CloseHandle(input_handle)
        if attached: native.api.FreeConsole()
        native.api.CloseHandle(handle)


def verify_file(file, digest, extension=None):
    path_value(file)
    if not isinstance(digest, str) or len(digest) != 64: raise BridgeError("INVALID_FILE_HASH", "缺少原文件摘要。")
    candidate = Path(file)
    if candidate.is_symlink() or not candidate.is_file() or (extension and candidate.suffix.lower() != extension):
        raise BridgeError("LIFECYCLE_FILE_CHANGED", "原快捷方式或脚本不可用。")
    if candidate.stat().st_size > 4 * 1024 * 1024 or hashlib.sha256(candidate.read_bytes()).hexdigest() != digest.lower():
        raise BridgeError("LIFECYCLE_FILE_CHANGED", "原快捷方式或脚本已变化，未启动。")


def editor_visible(screen):
    try: console.assert_empty_claude_input(screen); return True
    except BridgeError as failure: return failure.code == "INPUT_NOT_EMPTY"


def project_trust(native, request):
    target = checked_identity(request.get("target"))
    expected_project = path_value(request.get("projectPath") or request.get("defaultProject"))
    if folded(target["exe"]) != folded(path_value(request.get("executable"))) or os.path.basename(target["exe"]).lower() != "claude.exe":
        raise BridgeError("PROJECT_TRUST_TARGET_INVALID", "项目信任仅允许本次启动的原 Claude。")
    if type(request.get("apply")) is not bool: raise BridgeError("PROJECT_TRUST_REQUEST_INVALID", "需要明确项目信任检查模式。")
    launcher = checked_identity(request.get("launcher"))
    opened = native.open(target["pid"])
    if not opened: raise BridgeError("TARGET_UNAVAILABLE", "原 Claude 已退出。")
    handle, actual = opened; attached = False; output = None; input_handle = None
    try:
        if not same_identity(target, actual) or not live_identity(native, launcher): raise BridgeError("PROJECT_TRUST_IDENTITY_CHANGED", "本次启动身份无法确认。")
        native.api.FreeConsole()
        if not native.api.AttachConsole(target["pid"]): raise BridgeError("ATTACH_FAILED", "无法读取本次启动的 Claude 控制台。")
        attached = True
        members = sorted(set(native.win.console_pids()) - {os.getpid()})
        if target["pid"] not in members or any(pid not in (target["pid"], launcher["pid"]) for pid in members): raise BridgeError("PROJECT_TRUST_MEMBERS_CHANGED", "项目信任控制台出现其他进程，未确认。")
        output = native.win.open_console_output()
        screen = console.capture_screen(native.win, output, 1024, 256)
        ready = project_trust_choice(screen, expected_project)
        if not request["apply"]: return {"ok": True, "code": "PROJECT_TRUST_STATUS", "trustPrompt": bool(ready), "editorReady": editor_visible(screen)}
        if not ready: raise BridgeError("PROJECT_TRUST_PROMPT_MISMATCH", "未识别所选项目的确切信任提示，未按确认。")
        input_handle = native.win.open_console_input()
        count = DWORD()
        if not native.api.GetNumberOfConsoleInputEvents(input_handle, ctypes.byref(count)) or count.value: raise BridgeError("PROJECT_TRUST_INPUT_PENDING", "控制台仍有未处理输入，未确认信任。")
        ready = project_trust_choice(console.capture_screen(native.win, output, 1024, 256), expected_project)
        if not ready: raise BridgeError("PROJECT_TRUST_PROMPT_CHANGED", "信任提示已变化，未确认。")
        if ready["selected"] == "no":
            console.check_identity(native.win, handle, target["exe"], target["createdAt"])
            console.check_console(native.win, target["pid"], set(members))
            virtual_key = 0x28 if ready["yesRow"] > ready["noRow"] else 0x26
            scan = native.win.map_virtual_key(virtual_key)
            if not 0 < scan <= 0xffff: raise BridgeError("KEY_MAPPING_FAILED", "无法核对信任菜单方向键，未确认。")
            records = console.input_records("\0")
            for record in records:
                record.event.key.virtual_key = virtual_key
                record.event.key.scan = scan
            written = DWORD()
            if not native.api.WriteConsoleInputW(input_handle, records, 2, ctypes.byref(written)) or written.value != 2:
                raise BridgeError("PROJECT_TRUST_OUTCOME_UNKNOWN", "信任菜单选择结果未确认。", uncertain=True)
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                console.check_identity(native.win, handle, target["exe"], target["createdAt"])
                console.check_console(native.win, target["pid"], set(members))
                selected = project_trust_choice(console.capture_screen(native.win, output, 1024, 256), expected_project)
                if selected and selected["selected"] == "yes": break
                time.sleep(0.04)
            else: raise BridgeError("PROJECT_TRUST_OUTCOME_UNKNOWN", "未观察到所选项目的Yes选项，未继续确认。", uncertain=True)
        queued = console.queue_input(native.win, handle, input_handle, target["pid"], target["exe"], target["createdAt"], set(members), "", True)
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            console.check_identity(native.win, handle, target["exe"], target["createdAt"])
            console.check_console(native.win, target["pid"], set(members))
            current = console.capture_screen(native.win, output, 1024, 256)
            if editor_visible(current): return {"ok": True, "code": "PROJECT_TRUST_CONFIRMED", "trustPrompt": False, "editorReady": True, **queued}
            time.sleep(0.08)
        raise BridgeError("PROJECT_TRUST_OUTCOME_UNKNOWN", "已提交所选项目信任，尚未确认进入输入框；不会重发。", uncertain=True)
    finally:
        if input_handle: native.api.CloseHandle(input_handle)
        if output: native.api.CloseHandle(output)
        if attached: native.api.FreeConsole()
        native.api.CloseHandle(handle)


def launch_shortcut(native, request):
    verify_file(request["shortcut"], request["shortcutSha256"], ".lnk")
    verify_file(request["launchScript"], request["launchScriptSha256"], ".ps1")
    if "additional" in request and request["additional"] is not True: raise BridgeError("INVALID_START_REQUEST", "附加启动参数无效。")
    # Each Claude CLI window is its own console and session; the desktop app
    # stays single-instance.
    additional = request.get("additional") is True and os.path.basename(request["executable"]).lower() == "claude.exe"
    if not additional and matching_roots(native, request["executable"]): return {"ok": True, "code": "APP_ALREADY_RUNNING"}
    # The managed Windows shell implementation owns COM lifetime. Direct
    # ShellExecuteEx via this Python host was observed to fail-fast on exit
    # after successfully launching; never reinterpret that crash as success.
    powershell = str(Path(os.environ.get("SystemRoot", "C:\\Windows")) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe")
    result = subprocess.run([powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-File", str(Path(__file__).with_name("start_shortcut.ps1"))],
                            input=json.dumps(request), text=True, encoding="utf-8", capture_output=True, timeout=10,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    try: value = json.loads(result.stdout.lstrip("\ufeff"))
    except (ValueError, TypeError): raise BridgeError("SHORTCUT_START_UNKNOWN", "原快捷方式启动结果未确认。", uncertain=True)
    if result.returncode != 0 or not value.get("ok"):
        raise BridgeError(value.get("code", "SHORTCUT_START_UNKNOWN"), "原快捷方式启动未确认。", uncertain=value.get("uncertain", True))
    return value


def protected_process(identity, request):
    name = os.path.basename(identity["exe"]).lower()
    lowered = identity["exe"].lower()
    return (identity["pid"] == os.getpid() or identity["pid"] in request.get("preservePids", []) or name in DENIED_NAMES
            or any(segment in lowered for segment in NETWORK_PATHS)
            or any(folded(identity["exe"]) == folded(value) for value in request.get("preserveExecutables", [])))


def close_tree(native, request):
    roots = [checked_identity(value) for value in request.get("roots", [])]
    if not roots or len(roots) > 2: raise BridgeError("INVALID_CLOSE_TARGET", "需要一个明确 AI 进程及可选的自有启动进程。")
    allowed = {folded(path_value(request.get("executable")))}
    if request.get("launcherExecutable"): allowed.add(folded(path_value(request["launcherExecutable"])))
    if any(folded(root["exe"]) not in allowed for root in roots):
        raise BridgeError("INVALID_CLOSE_TARGET", "根进程不属于固定 AI 或本次启动器。")
    held = {}; parents = {}; preserved = set(); terminated = set(); seen = set(); table = {}
    termination_attempted = False
    try:
        # Open original handles before terminating anything. PID reuse cannot
        # retarget an already-open handle.
        for expected in roots:
            if protected_process(expected, request): raise BridgeError("PROTECTED_PROCESS", "拒绝关闭工作台、代理或其他账号。")
            opened = native.open(expected["pid"], True)
            if not opened: continue
            handle, actual = opened
            if not same_identity(expected, actual): native.api.CloseHandle(handle); raise BridgeError("PROCESS_IDENTITY_CHANGED", "关闭目标身份已变化。")
            held[actual["pid"]] = (handle, actual); parents[actual["pid"]] = actual; seen.add(actual["pid"])
        if not held: return {"ok": True, "code": "APP_ALREADY_CLOSED", "closedCount": 0, "preservedCount": 0}
        def lingering(pids):
            return [{"pid": pid, "name": os.path.basename(held[pid][1]["exe"])[:80]} for pid in sorted(pids)[:16]]
        exiting = set()
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            table = native.table(); added = True
            while added:
                added = False
                for pid, item in table.items():
                    if pid in seen or item["parentPid"] not in parents: continue
                    # Complete the first bounded tree inventory before any
                    # termination. Every opened process must fit a durable
                    # read-only watch if a later operation fails.
                    if len(seen) >= 256: raise BridgeError("PROCESS_TREE_LIMIT", "进程树超出上限，未能完整核对。", uncertain=termination_attempted)
                    opened = native.open(pid, True)
                    if not opened: continue
                    handle, actual = opened
                    if int(actual["createdAt"]) < int(parents[item["parentPid"]]["createdAt"]): native.api.CloseHandle(handle); seen.add(pid); continue
                    seen.add(pid)
                    if item["parentPid"] in preserved or protected_process(actual, request):
                        preserved.add(pid); parents[pid] = actual; native.api.CloseHandle(handle); added = True; continue
                    held[pid] = (handle, actual); parents[pid] = actual; added = True
            for pid, (handle, actual) in list(held.items()):
                # Terminate each process once. One that is already exiting (we
                # terminated it, or its parent just stopped) refuses another
                # TerminateProcess with access denied until it is fully gone, so
                # wait for it instead of reporting a failure it is about to undo.
                if pid in terminated or pid in exiting or native.api.WaitForSingleObject(handle, 0) == 0: continue
                termination_attempted = True
                if not native.api.TerminateProcess(handle, 1):
                    error = ctypes.get_last_error()
                    if native.api.WaitForSingleObject(handle, 0) != 0:
                        if error != 5:
                            raise BridgeError("PROCESS_CLOSE_FAILED", "部分后台进程未退出，请核对状态。", uncertain=True, lingering=lingering([pid]))
                        exiting.add(pid); continue
                terminated.add(pid)
            if all(native.api.WaitForSingleObject(handle, 0) == 0 for handle, _ in held.values()):
                # One additional snapshot finds descendants created immediately
                # before their parent stopped. Parent handles remain retained.
                table = native.table()
                remaining = [pid for pid, item in table.items() if pid not in seen and item["parentPid"] in parents and item["parentPid"] not in preserved]
                if not remaining: return {"ok": True, "code": "APP_CLOSED", "closedCount": len(terminated), "preservedCount": len(preserved)}
            time.sleep(0.04)
        alive = [pid for pid, (handle, _) in held.items() if native.api.WaitForSingleObject(handle, 0) != 0]
        raise BridgeError("PROCESS_CLOSE_TIMEOUT", "后台关闭未能完整确认，请核对状态。", uncertain=True, lingering=lingering(alive))
    except BridgeError as failure:
        failure.details["terminationAttempted"] = termination_attempted
        if termination_attempted: failure.details["uncertain"] = True
        # Retain exact identities for every known process that has not exited,
        # even when the main GUI already did. These are read-only watch items;
        # neither a refresh nor a reused PID is ever terminated from this list.
        alive = [value for handle, value in held.values() if native.api.WaitForSingleObject(handle, 0) != 0]
        # An OpenProcess failure may happen on a child that appeared after the
        # initial preflight. Keep every unexamined descendant in this snapshot
        # as a conservative PID-only watch instead of a permanent unknown flag.
        ancestry = set(parents) - preserved
        unexamined = set()
        added = True
        while added:
            added = False
            for pid, item in table.items():
                if pid not in ancestry and pid not in seen and item["parentPid"] in ancestry:
                    ancestry.add(pid); unexamined.add(pid); added = True
        alive.extend({"pid": pid, "createdAt": None} for pid in sorted(unexamined))
        failure.details["closeWatch"] = [{"pid": value["pid"], "createdAt": value["createdAt"]} for value in alive[:256]]
        if termination_attempted and (len(alive) > 256 or failure.code in ("PROCESS_SNAPSHOT_FAILED", "PROCESS_SNAPSHOT_LIMIT")):
            failure.details["closeWatchIncomplete"] = True
        raise
    finally:
        for handle, _ in held.values(): native.api.CloseHandle(handle)


def window_launcher(native, target, launcher_exe, approved):
    # The dedicated PowerShell running this CLI closes with it only when it is
    # the CLI's direct parent, belonged to the console bound with the window, and
    # that console still holds nothing but the two. Otherwise its shell stays.
    parent = native.table().get(target["pid"], {}).get("parentPid")
    if not parent or parent not in approved: return None
    opened = native.open(parent)
    if not opened: return None
    handle, identity = opened
    attached = False
    try:
        if folded(identity["exe"]) != folded(launcher_exe) or int(identity["createdAt"]) > int(target["createdAt"]): return None
        native.api.FreeConsole()
        if not native.api.AttachConsole(target["pid"]): return None
        attached = True
        members = sorted(set(native.win.console_pids()) - {os.getpid()})
        return identity if members == sorted({parent, target["pid"]}) else None
    finally:
        if attached: native.api.FreeConsole()
        native.api.CloseHandle(handle)


def close_window(native, request):
    target = checked_identity(request.get("target"))
    executable = path_value(request.get("executable")); launcher_exe = path_value(request.get("launcherExecutable"))
    if os.path.basename(executable).lower() != "claude.exe" or folded(target["exe"]) != folded(executable):
        raise BridgeError("INVALID_CLOSE_TARGET", "只能关闭明确的原 Claude CLI 窗口。")
    approved = request.get("consolePids")
    if not isinstance(approved, list) or not approved or len(approved) > 128 or target["pid"] not in approved or \
            any(type(pid) is not int or not 0 < pid < 0xFFFFFFFF for pid in approved):
        raise BridgeError("INVALID_CLOSE_TARGET", "窗口控制台成员无效。")
    opened = native.open(target["pid"])
    if not opened: return {"ok": True, "code": "WINDOW_ALREADY_CLOSED", "closedCount": 0, "launcherClosed": False}
    handle, actual = opened
    native.api.CloseHandle(handle)
    # A reused PID means the bound CLI already exited; never touch the newcomer.
    if not same_identity(target, actual): return {"ok": True, "code": "WINDOW_ALREADY_CLOSED", "closedCount": 0, "launcherClosed": False}
    launcher = window_launcher(native, target, launcher_exe, set(approved))
    closed = close_tree(native, {"roots": [target] + ([launcher] if launcher else []), "executable": executable, "launcherExecutable": launcher_exe,
                                 "preservePids": request.get("preservePids", []), "preserveExecutables": request.get("preserveExecutables", [])})
    if closed["code"] == "APP_ALREADY_CLOSED": return {"ok": True, "code": "WINDOW_ALREADY_CLOSED", "closedCount": 0, "launcherClosed": False}
    return {"ok": True, "code": "WINDOW_CLOSED", "closedCount": closed["closedCount"], "preservedCount": closed["preservedCount"], "launcherClosed": bool(launcher)}


def window_operation(native, request, show=False):
    expected = checked_identity(request.get("target"))
    allowed = {folded(path_value(request.get("executable")))}
    if request.get("launcherExecutable"): allowed.add(folded(path_value(request["launcherExecutable"])))
    if folded(expected["exe"]) not in allowed:
        raise BridgeError("INVALID_WINDOW_TARGET", "窗口目标不属于固定应用或原启动器。")
    opened = native.open(expected["pid"])
    if not opened: raise BridgeError("APP_NOT_RUNNING", "原应用进程已退出。")
    handle, actual = opened
    attached = False; owner_handle = None; proxy_owner_handle = None; proxy_owner_identity = None
    console_window = None; window_host = 'application'
    user = ctypes.WinDLL("user32", use_last_error=True)
    signatures = {
        "IsWindow": ([HANDLE], ctypes.c_int), "IsWindowVisible": ([HANDLE], ctypes.c_int),
        "IsIconic": ([HANDLE], ctypes.c_int), "ShowWindow": ([HANDLE, ctypes.c_int], ctypes.c_int),
        "SetForegroundWindow": ([HANDLE], ctypes.c_int), "GetForegroundWindow": ([], HANDLE),
        "GetWindowThreadProcessId": ([HANDLE, ctypes.POINTER(DWORD)], DWORD),
        "GetWindowRect": ([HANDLE, ctypes.POINTER(Rect)], ctypes.c_int),
        "GetWindowTextLengthW": ([HANDLE], ctypes.c_int), "GetWindowTextW": ([HANDLE, ctypes.c_wchar_p, ctypes.c_int], ctypes.c_int),
        "GetClassNameW": ([HANDLE, ctypes.c_wchar_p, ctypes.c_int], ctypes.c_int),
        "GetWindow": ([HANDLE, ctypes.c_uint], HANDLE),
    }
    for name, (args, result) in signatures.items():
        function = getattr(user, name); function.argtypes = args; function.restype = result
    native.api.GetConsoleWindow.argtypes = []; native.api.GetConsoleWindow.restype = HANDLE
    try:
        if not same_identity(expected, actual): raise BridgeError("PROCESS_IDENTITY_CHANGED", "原窗口进程身份已变化。")
        gui = os.path.basename(expected["exe"]).lower() == "chatgpt.exe"
        if gui:
            candidates = []
            callback_type = ctypes.WINFUNCTYPE(ctypes.c_int, HANDLE, ctypes.c_ssize_t)
            def visit(window, _):
                pid = DWORD(); user.GetWindowThreadProcessId(window, ctypes.byref(pid))
                if pid.value == expected["pid"] and user.GetWindowTextLengthW(window) > 0:
                    rect = Rect()
                    if user.GetWindowRect(window, ctypes.byref(rect)) and (user.IsIconic(window) or rect.right - rect.left >= 100 and rect.bottom - rect.top >= 50):
                        candidates.append(window)
                return True
            callback = callback_type(visit)
            user.EnumWindows.argtypes = [callback_type, ctypes.c_ssize_t]; user.EnumWindows.restype = ctypes.c_int
            if not user.EnumWindows(callback, 0): raise BridgeError("APP_WINDOW_UNAVAILABLE", "无法核对原应用窗口。")
            if len(candidates) != 1: raise BridgeError("APP_WINDOW_AMBIGUOUS" if candidates else "APP_WINDOW_UNAVAILABLE", "没有唯一可确认的原应用窗口。")
            window = candidates[0]
        else:
            native.api.FreeConsole()
            if not native.api.AttachConsole(expected["pid"]): raise BridgeError("APP_WINDOW_UNAVAILABLE", "无法读取原应用控制台窗口。")
            attached = True
            if expected["pid"] not in native.win.console_pids(): raise BridgeError("APP_WINDOW_IDENTITY_CHANGED", "原应用已离开该控制台。")
            window = native.api.GetConsoleWindow()
            console_window = window
            window_host = 'classic-console'
        if not window or not user.IsWindow(window): raise BridgeError("APP_WINDOW_UNAVAILABLE", "原应用没有可确认的窗口。")
        initial_class = ctypes.create_unicode_buffer(128); user.GetClassNameW(window, initial_class, len(initial_class))
        if attached and initial_class.value == 'PseudoConsoleWindow':
            # Windows Terminal explicitly reparents each ConPTY pseudo window
            # to its owning terminal HWND (ConptyReparentPseudoConsole). Follow
            # that direct OS owner relationship only: no newest-PID, title or
            # process-start-time guessing, and no input/close authority follows.
            terminal_window = user.GetWindow(console_window, 4)  # GW_OWNER
            if not terminal_window or not user.IsWindow(terminal_window):
                raise BridgeError("APP_WINDOW_NOT_DISPLAYABLE", "原控制台未提供可核对的终端宿主窗口。")
            terminal_class = ctypes.create_unicode_buffer(128); user.GetClassNameW(terminal_window, terminal_class, len(terminal_class))
            if terminal_class.value != 'CASCADIA_HOSTING_WINDOW_CLASS':
                raise BridgeError("APP_WINDOW_HOST_UNSUPPORTED", "原控制台的宿主窗口类型尚未核验。")
            proxy_pid = DWORD(); user.GetWindowThreadProcessId(console_window, ctypes.byref(proxy_pid))
            proxy_owner = native.open(int(proxy_pid.value))
            if not proxy_owner: raise BridgeError("APP_WINDOW_IDENTITY_CHANGED", "原控制台代理窗口已退出。")
            proxy_owner_handle, proxy_owner_identity = proxy_owner
            window = terminal_window
            window_host = 'windows-terminal'
        owner_pid = DWORD(); user.GetWindowThreadProcessId(window, ctypes.byref(owner_pid))
        owner = native.open(int(owner_pid.value))
        if not owner: raise BridgeError("APP_WINDOW_IDENTITY_CHANGED", "原窗口宿主已退出。")
        owner_handle, owner_identity = owner
        if window_host == 'windows-terminal':
            host_path = owner_identity['exe'].replace('/', '\\').lower()
            if os.path.basename(host_path) != 'windowsterminal.exe' or not re.search(r'\\windowsapps\\microsoft\.windowsterminal(?:preview)?_[^\\]+\\windowsterminal\.exe$', host_path):
                raise BridgeError("APP_WINDOW_HOST_UNSUPPORTED", "终端宿主不是已核验的 Windows Terminal 程序。")
        rect = Rect()
        if not user.GetWindowRect(window, ctypes.byref(rect)): raise BridgeError("APP_WINDOW_UNAVAILABLE", "无法核对原窗口范围。")
        # Inspect the display window, never report a 0x0 ConPTY proxy as shown.
        if not user.IsIconic(window) and (rect.right - rect.left < 100 or rect.bottom - rect.top < 50):
            raise BridgeError("APP_WINDOW_NOT_DISPLAYABLE", "该控制台只提供代理窗口，未猜测其他终端窗口。")
        class_name = ctypes.create_unicode_buffer(128); user.GetClassNameW(window, class_name, len(class_name))
        if show:
            console.check_identity(native.win, handle, expected["exe"], expected["createdAt"])
            if attached and (native.api.GetConsoleWindow() != console_window or expected["pid"] not in native.win.console_pids()):
                raise BridgeError("APP_WINDOW_IDENTITY_CHANGED", "控制台窗口绑定在显示前变化。")
            if proxy_owner_identity:
                proxy_pid_now = DWORD(); user.GetWindowThreadProcessId(console_window, ctypes.byref(proxy_pid_now))
                if user.GetWindow(console_window, 4) != window or proxy_pid_now.value != proxy_owner_identity['pid'] or not same_identity(proxy_owner_identity, {'pid': proxy_owner_identity['pid'], **native.win.identity(proxy_owner_handle)}):
                    raise BridgeError("APP_WINDOW_IDENTITY_CHANGED", "原控制台与终端宿主的关联已变化。")
            user.ShowWindow(window, 9)  # Restore an existing minimized/hidden window.
            user.ShowWindow(window, 5)
            user.SetForegroundWindow(window)
        visible = bool(user.IsWindowVisible(window))
        console.check_identity(native.win, handle, expected["exe"], expected["createdAt"])
        owner_now = DWORD(); user.GetWindowThreadProcessId(window, ctypes.byref(owner_now))
        if owner_now.value != owner_identity["pid"] or not same_identity(owner_identity, {"pid": owner_identity["pid"], **native.win.identity(owner_handle)}):
            raise BridgeError("APP_WINDOW_IDENTITY_CHANGED", "窗口宿主身份已变化，显示结果未确认。")
        if attached and (native.api.GetConsoleWindow() != console_window or expected['pid'] not in native.win.console_pids() or
                         (proxy_owner_identity and user.GetWindow(console_window, 4) != window)):
            raise BridgeError("APP_WINDOW_IDENTITY_CHANGED", "原控制台窗口关联已变化，显示结果未确认。")
        if show and not visible: raise BridgeError("APP_WINDOW_UNCONFIRMED", "原窗口仍不可见，未报告显示成功。")
        return {"ok": True, "code": "APP_WINDOW_SHOWN" if show else "APP_WINDOW_STATUS", "visible": visible,
                "foreground": user.GetForegroundWindow() == window, "minimized": bool(user.IsIconic(window)),
                "windowClass": class_name.value, "ownerPid": int(owner_pid.value), "window": int(window),
                "host": window_host, "consoleWindow": int(console_window or 0)}
    finally:
        if owner_handle: native.api.CloseHandle(owner_handle)
        if proxy_owner_handle: native.api.CloseHandle(proxy_owner_handle)
        if attached: native.api.FreeConsole()
        native.api.CloseHandle(handle)


def execute(request):
    if not isinstance(request, dict): raise BridgeError("INVALID_REQUEST", "请求必须是对象。")
    operation = request.get("operation")
    if operation not in ("status", "start", "accept-default", "select-project", "project-trust", "close", "close-window", "show", "window-status"):
        raise BridgeError("INVALID_OPERATION", "不支持的应用生命周期动作。")
    native = Native()
    executable = path_value(request.get("executable"))
    if operation in ("show", "window-status"): return window_operation(native, request, operation == "show")
    if operation == "close": return close_tree(native, request)
    if operation == "close-window": return close_window(native, request)
    if operation == "project-trust": return project_trust(native, request)
    if operation in ("accept-default", "select-project"):
        selected = path_value(request.get("projectPath")) if operation == "select-project" else None
        result = launcher_prompt(native, request.get("launcher"), path_value(request.get("defaultProject")), True, selected)
        if not result.get("submitted"): raise BridgeError("LAUNCHER_PROMPT_NOT_READY", "未识别原启动脚本的默认项目提示，未发送 Enter。")
        return {"ok": True, "code": "START_PROJECT_SELECTED" if selected else "DEFAULT_PROJECT_ACCEPTED", **result}
    if operation == "start":
        for key in ("shortcut", "launcherExecutable", "launchScript"): path_value(request.get(key))
        if "projectArgument" in request or "projectPath" in request:
            project = path_value(request.get("projectPath"))
            if request.get("projectArgument") != "-ProjectPath" or '"' in project or project.endswith(("\\", "/")) or not os.path.isdir(project):
                raise BridgeError("INVALID_START_REQUEST", "启动项目参数无效。")
        return launch_shortcut(native, request)
    table = native.table()
    roots = matching_roots(native, executable, table)
    result = {"ok": True, "code": "LIFECYCLE_STATUS", "roots": roots}
    if "closeWatch" in request: result["closeWatchRemaining"] = remaining_close_processes(native, request["closeWatch"])
    launcher = request.get("launcher")
    if launcher:
        launcher = checked_identity(launcher)
        result["launcherAlive"] = live_identity(native, launcher)
        result["launched"] = [root for root in roots if result["launcherAlive"] and launched_by(table, root, launcher)]
        # The prompt check itself requires the launcher console to contain only
        # the launcher, so other windows of the account cannot satisfy it.
        if result["launcherAlive"] and request.get("defaultProject") and not result["launched"]:
            result["defaultPrompt"] = launcher_prompt(native, launcher, path_value(request["defaultProject"]))["ready"]
    return result


def main():
    output_fd = os.dup(sys.stdout.fileno())
    result = None
    output_failed = False
    try:
        raw = sys.stdin.buffer.readline(65537)
        if len(raw) > 65536: raise BridgeError("REQUEST_TOO_LARGE", "请求超过上限。")
        result = execute(json.loads(raw.decode("utf-8")))
    except BridgeError as failure:
        result = {"ok": False, "code": failure.code, **failure.details}
    except Exception:
        result = {"ok": False, "code": "LIFECYCLE_NATIVE_ERROR", "uncertain": True}
    finally:
        try:
            console.write_all(output_fd, json.dumps(result, ensure_ascii=True).encode("ascii") + b"\n")
        except (OSError, ValueError, TypeError): output_failed = True
        finally:
            try: os.close(output_fd)
            except OSError: output_failed = True
    return 3 if output_failed else 0 if result and result.get("ok") else 2


if __name__ == "__main__": raise SystemExit(main())
