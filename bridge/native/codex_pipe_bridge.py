"""Attach-only Codex desktop pipe identity/probe/precise-turn interruption.

No discovery, daemon startup, target execution, credentials, UI, or network
configuration. The process and all verified pipe handles remain open through
the operation. Control requires both endpoints. The wire contract fails
closed; callers must separately authorize the exact thread and persist dedupe.
"""

import ctypes
import json
import ntpath
import os
import re
import struct
import sys
import time
import uuid

COORDINATION_PIPE = r"\\.\pipe\codex-ipc"
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
APP_TOOLS_PREFIX = r"\\.\pipe\codex-app-tools-"
MAX_REQUEST = 32768
# One outgoing pipe message. An answer is carried in three places of the
# original UI's own message; Chinese text is sent as UTF-8, as that UI does.
MAX_PIPE_MESSAGE = 1024 * 1024
MAX_FRAME = 4 * 1024 * 1024
# Broadcasts of a busy turn can arrive before the response; the deadline,
# not a small frame count, bounds how long a response is awaited.
MAX_RESPONSE_FRAMES = 65536
MAX_OUTPUT = 16384
WAIT_TIMEOUT = 258
ERROR_IO_PENDING = 997
DWORD = ctypes.c_uint32
BOOL = ctypes.c_int32
HANDLE = ctypes.c_void_p


class FileTime(ctypes.Structure):
    _fields_ = [("low", DWORD), ("high", DWORD)]


class Overlapped(ctypes.Structure):
    _fields_ = [("internal", ctypes.c_size_t), ("internal_high", ctypes.c_size_t),
                ("offset", DWORD), ("offset_high", DWORD), ("event", HANDLE)]


class PipeError(Exception):
    def __init__(self, code, reason):
        super().__init__(reason)
        self.code = code
        self.reason = reason


class PipeNotFound(PipeError):
    pass


def fail(code, reason):
    raise PipeError(code, reason)


def normalized_exe(value):
    return ntpath.normcase(ntpath.normpath(value))


def valid_uuid(value):
    return isinstance(value, str) and bool(UUID_RE.fullmatch(value))


def validate_request(request):
    allowed = {"operation", "binding", "threadId", "expectedTurnId", "callerThreadId", "timeoutMs", "allowCallerThread"}
    if not isinstance(request, dict) or set(request) - allowed:
        fail("INVALID_REQUEST", "请求字段无效。")
    operation = request.get("operation")
    if "allowCallerThread" in request and (operation != "stop" or request["allowCallerThread"] is not True):
        fail("INVALID_REQUEST", "调用方解锁只允许明确的中断请求。")
    identifying = operation in ("identify", "identifyRead")
    if not identifying and operation not in ("probe", "stop"):
        fail("INVALID_OPERATION", "仅支持指定桌面实例的身份、所有者核验和精确回合中断。")
    binding = request.get("binding")
    if not isinstance(binding, dict) or set(binding) - {"pid", "executable", "createdAt", "appToolsPipePath"}:
        fail("INVALID_BINDING", "需要明确的本机桌面绑定。")
    pid = binding.get("pid")
    if type(pid) is not int or not 0 < pid < 0xFFFFFFFF or pid == os.getpid():
        fail("INVALID_BINDING", "桌面 PID 无效。")
    exe = binding.get("executable")
    if (not isinstance(exe, str) or len(exe) > 32760 or not re.match(r"^[A-Za-z]:[\\/]", exe)
            or any(ord(c) < 32 for c in exe)
            or ntpath.basename(exe).lower() not in ("chatgpt.exe", "codex.exe")
            or any(part.lower().startswith("claudecodecli") or part.lower() in
                   ("claudecode-xx-independent", "claudecode-line02-independent") for part in re.split(r"[\\/]", exe))):
        fail("PROTECTED_NATIVE_TARGET", "只允许明确绑定的 Codex 桌面程序。")
    created = binding.get("createdAt")
    if not identifying or "createdAt" in binding:
        if not isinstance(created, str) or not re.fullmatch(r"[0-9]{1,20}", created) or int(created) <= 0:
            fail("INVALID_BINDING", "必须提供精确 FILETIME 创建时间。")
    pipe = binding.get("appToolsPipePath")
    if not isinstance(pipe, str) or not pipe.startswith(APP_TOOLS_PREFIX) or not valid_uuid(pipe[len(APP_TOOLS_PREFIX):]):
        fail("INVALID_BINDING", "应用工具管道必须来自原桌面实例的明确绑定。")
    thread = request.get("threadId")
    turn = request.get("expectedTurnId")
    caller = request.get("callerThreadId")
    if identifying and any(key in request for key in ("threadId", "expectedTurnId", "callerThreadId")):
        fail("INVALID_REQUEST", "身份核验不接受线程或回合参数。")
    if operation in ("probe", "stop") and not valid_uuid(thread):
        fail("INVALID_THREAD", "必须明确指定会话 UUID。")
    if operation == "probe" and any(key in request for key in ("expectedTurnId", "callerThreadId")):
        fail("INVALID_REQUEST", "所有者核验不接受中断参数。")
    if operation == "stop":
        if not valid_uuid(turn) or not valid_uuid(caller):
            fail("INVALID_TURN", "中断必须指定当前回合及调用方会话 UUID。")
        if thread.lower() == caller.lower() and request.get("allowCallerThread") is not True:
            fail("CALLER_THREAD_PROTECTED", "禁止中断当前开发会话。")
    timeout = request.get("timeoutMs", 7000)
    if type(timeout) is not int or not 100 <= timeout <= 15000:
        fail("INVALID_REQUEST", "请求时限无效。")
    return operation, binding, timeout


class Win32:
    def __init__(self):
        if os.name != "nt":
            fail("UNSUPPORTED_PLATFORM", "桌面管道适配器仅支持 Windows。")
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        signatures = {
            "OpenProcess": ([DWORD, BOOL, DWORD], HANDLE),
            "CloseHandle": ([HANDLE], BOOL),
            "WaitForSingleObject": ([HANDLE, DWORD], DWORD),
            "QueryFullProcessImageNameW": ([HANDLE, DWORD, ctypes.c_wchar_p, ctypes.POINTER(DWORD)], BOOL),
            "GetProcessTimes": ([HANDLE] + [ctypes.POINTER(FileTime)] * 4, BOOL),
            "CreateFileW": ([ctypes.c_wchar_p, DWORD, DWORD, HANDLE, DWORD, DWORD, HANDLE], HANDLE),
            "GetNamedPipeServerProcessId": ([HANDLE, ctypes.POINTER(DWORD)], BOOL),
            "CreateEventW": ([HANDLE, BOOL, BOOL, ctypes.c_wchar_p], HANDLE),
            "ReadFile": ([HANDLE, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.POINTER(Overlapped)], BOOL),
            "WriteFile": ([HANDLE, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.POINTER(Overlapped)], BOOL),
            "GetOverlappedResult": ([HANDLE, ctypes.POINTER(Overlapped), ctypes.POINTER(DWORD), BOOL], BOOL),
            "CancelIoEx": ([HANDLE, ctypes.POINTER(Overlapped)], BOOL),
        }
        for name, (args, result) in signatures.items():
            function = getattr(self.api, name)
            function.argtypes = args
            function.restype = result

    def open_process(self, pid):
        handle = self.api.OpenProcess(0x1000 | 0x00100000, False, pid)
        if not handle:
            fail("TARGET_UNAVAILABLE", "原桌面进程不可用。")
        return handle

    def identity(self, handle):
        if self.api.WaitForSingleObject(handle, 0) != WAIT_TIMEOUT:
            fail("TARGET_EXITED", "原桌面进程已退出或状态无法确认。")
        text = ctypes.create_unicode_buffer(32768)
        length = DWORD(len(text))
        if not self.api.QueryFullProcessImageNameW(handle, 0, text, ctypes.byref(length)):
            fail("IDENTITY_UNAVAILABLE", "无法核对原桌面路径。")
        creation, ended, kernel, user = FileTime(), FileTime(), FileTime(), FileTime()
        if not self.api.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(ended), ctypes.byref(kernel), ctypes.byref(user)):
            fail("IDENTITY_UNAVAILABLE", "无法核对原桌面创建时间。")
        if self.api.WaitForSingleObject(handle, 0) != WAIT_TIMEOUT:
            fail("TARGET_EXITED", "原桌面进程已退出或状态无法确认。")
        return {"exe": text.value, "createdAt": str((creation.high << 32) | creation.low)}

    def open_pipe(self, name):
        # OPEN_EXISTING only. Never create a router, daemon, or target process.
        handle = self.api.CreateFileW(name, 0x80000000 | 0x40000000, 0, None, 3, 0x40000000, None)
        if not handle or handle == ctypes.c_void_p(-1).value:
            if ctypes.get_last_error() == 2:  # ERROR_FILE_NOT_FOUND
                raise PipeNotFound("PIPE_UNAVAILABLE", "原桌面管道尚未建立。")
            fail("PIPE_UNAVAILABLE", "原桌面管道不可用，没有启动替代服务。")
        return handle

    def pipe_server_pid(self, handle):
        pid = DWORD()
        if not self.api.GetNamedPipeServerProcessId(handle, ctypes.byref(pid)):
            fail("PIPE_IDENTITY_UNAVAILABLE", "无法核对管道服务进程。")
        return int(pid.value)

    def close(self, handle):
        if handle:
            self.api.CloseHandle(handle)

    def transfer(self, handle, data, deadline, writing=False):
        count = len(data) if writing else data
        buffer = ctypes.create_string_buffer(data, count) if writing else ctypes.create_string_buffer(count)
        event = self.api.CreateEventW(None, True, False, None)
        if not event:
            fail("PIPE_IO_FAILED", "无法准备管道传输。")
        state = Overlapped()
        state.event = event
        transferred = DWORD()
        pending = False
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                fail("PIPE_TIMEOUT", "桌面管道响应超时。")
            function = self.api.WriteFile if writing else self.api.ReadFile
            success = function(handle, buffer, count, ctypes.byref(transferred), ctypes.byref(state))
            if not success:
                if ctypes.get_last_error() != ERROR_IO_PENDING:
                    fail("PIPE_IO_FAILED", "桌面管道传输未完成。")
                pending = True
                wait = self.api.WaitForSingleObject(event, max(1, int(remaining * 1000)))
                if wait != 0:
                    self.api.CancelIoEx(handle, ctypes.byref(state))
                    # Keep OVERLAPPED and buffer alive until cancellation finishes.
                    # The parent independently kills only this helper on hard timeout.
                    self.api.GetOverlappedResult(handle, ctypes.byref(state), ctypes.byref(transferred), True)
                    pending = False
                    fail("PIPE_TIMEOUT", "桌面管道响应超时。")
                if not self.api.GetOverlappedResult(handle, ctypes.byref(state), ctypes.byref(transferred), False):
                    pending = False
                    fail("PIPE_IO_FAILED", "桌面管道传输未完成。")
                pending = False
            amount = int(transferred.value)
            if not 0 < amount <= count:
                fail("PIPE_IO_FAILED", "桌面管道已断开或没有传输进度。")
            return amount if writing else buffer.raw[:amount]
        finally:
            if pending:
                self.api.CancelIoEx(handle, ctypes.byref(state))
                self.api.GetOverlappedResult(handle, ctypes.byref(state), ctypes.byref(transferred), True)
            self.close(event)


class PipeProtocol:
    def __init__(self, win, handle, deadline, check_identity):
        self.win = win
        self.handle = handle
        self.deadline = deadline
        self.check_identity = check_identity

    def encode(self, message):
        # Checked before any write is attempted: a request rejected here was
        # never sent, so it is not reported as an uncertain outcome.
        try:
            data = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf8")
        except (TypeError, ValueError, UnicodeError):
            fail("INVALID_REQUEST", "管道请求格式无效。")
        if not 0 < len(data) <= MAX_PIPE_MESSAGE:
            fail("INVALID_REQUEST", "管道请求超限。")
        return data

    def remaining_ms(self, floor=1000, ceiling=60000):
        return int(max(floor, min(ceiling, (self.deadline - time.monotonic()) * 1000 - 250)))

    def write(self, message, data=None):
        self.check_identity()
        if data is None:
            data = self.encode(message)
        frame = struct.pack("<I", len(data)) + data
        offset = 0
        while offset < len(frame):
            self.check_identity()
            offset += self.win.transfer(self.handle, frame[offset:], self.deadline, True)

    def read_exact(self, length):
        chunks = []
        remaining = length
        while remaining:
            self.check_identity()
            chunk = self.win.transfer(self.handle, remaining, self.deadline, False)
            if not isinstance(chunk, bytes) or not 0 < len(chunk) <= remaining:
                fail("PIPE_PROTOCOL_INVALID", "桌面响应格式无效。")
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def request(self, method, params, client_id="initializing-client", version=0, owner=None, before_write=None):
        request_id = str(uuid.uuid4())
        message = {"type": "request", "requestId": request_id, "sourceClientId": client_id,
                   "version": version, "method": method, "params": params, "timeoutMs": self.remaining_ms(ceiling=5000)}
        if owner is not None:
            message["targetClientId"] = owner
        data = self.encode(message)
        self.check_identity()
        if before_write is not None:
            before_write()
        self.write(message, data)
        for _ in range(MAX_RESPONSE_FRAMES):
            size = struct.unpack("<I", self.read_exact(4))[0]
            if not 0 < size <= MAX_FRAME:
                fail("PIPE_RESPONSE_TOO_LARGE", "桌面响应大小超限。")
            try:
                value = json.loads(self.read_exact(size).decode("utf8"))
            except (ValueError, UnicodeError):
                fail("PIPE_PROTOCOL_INVALID", "桌面响应格式无效。")
            if not isinstance(value, dict):
                fail("PIPE_PROTOCOL_INVALID", "桌面响应格式无效。")
            # This client offers no host/UI methods. Never impersonate an owner.
            if value.get("type") == "client-discovery-request" and valid_uuid(value.get("requestId")):
                self.write({"type": "client-discovery-response", "requestId": value["requestId"],
                            "response": {"canHandle": False}})
                continue
            if value.get("type") != "response" or value.get("requestId") != request_id:
                continue  # Do not retain, print, or interpret unsolicited app broadcasts.
            self.check_identity()
            if value.get("resultType") == "error":
                known = {"no-client-found": "THREAD_OWNER_UNAVAILABLE",
                         "request-version-mismatch": "PIPE_PROTOCOL_UNSUPPORTED",
                         "no-handler-for-request": "PIPE_PROTOCOL_UNSUPPORTED"}
                fail(known.get(value.get("error"), "PIPE_REQUEST_FAILED"), "原桌面未确认请求完成。")
            if (value.get("resultType") != "success" or value.get("method") != method
                    or not valid_uuid(value.get("handledByClientId")) or not isinstance(value.get("result"), dict)):
                fail("PIPE_PROTOCOL_INVALID", "桌面响应身份或格式无效。")
            if owner is not None and value["handledByClientId"] != owner:
                fail("THREAD_OWNER_CHANGED", "会话所有者已变化，不能确认操作。")
            return value
        fail("PIPE_PROTOCOL_INVALID", "桌面响应数量超限。")


def run_request(request, win=None):
    handles = []
    stop_attempted = False
    operation = request.get("operation") if isinstance(request, dict) else None
    try:
        operation, binding, timeout = validate_request(request)
        win = win or Win32()
        process = win.open_process(binding["pid"])
        handles.append(process)
        deadline = time.monotonic() + timeout / 1000
        pipes = []

        def check():
            identity = win.identity(process)
            if (normalized_exe(identity["exe"]) != normalized_exe(binding["executable"])
                    or (binding.get("createdAt") is not None and identity["createdAt"] != binding["createdAt"])):
                fail("IDENTITY_MISMATCH", "原桌面身份与绑定不一致。")
            for handle in pipes:
                if win.pipe_server_pid(handle) != binding["pid"]:
                    fail("PIPE_IDENTITY_MISMATCH", "管道不属于已绑定的桌面进程。")
            return {"pid": binding["pid"], **identity}

        check()
        for name in (binding["appToolsPipePath"], COORDINATION_PIPE):
            try:
                handle = win.open_pipe(name)
            except PipeNotFound:
                # A running desktop can expose its application tools without
                # the optional coordination endpoint. Only reads can use it.
                if operation == "identifyRead" and name == COORDINATION_PIPE:
                    break
                raise
            handles.append(handle)
            pipes.append(handle)
            check()
        identity = check()
        base = {"ok": True, "acknowledged": False, "uncertain": False, "identity": identity}
        if operation == "identifyRead":
            coordinated = len(pipes) == 2
            return {**base, "code": "CODEX_IDENTITY_VERIFIED" if coordinated else "CODEX_READ_IDENTITY_VERIFIED",
                    "coordinationAvailable": coordinated}
        if operation == "identify":
            return {**base, "code": "CODEX_IDENTITY_VERIFIED"}
        protocol = PipeProtocol(win, pipes[1], deadline, check)
        initialized = protocol.request("initialize", {"clientType": "aimix"})
        client_id = initialized["result"].get("clientId")
        if not valid_uuid(client_id) or client_id != initialized["handledByClientId"]:
            fail("PIPE_PROTOCOL_INVALID", "桌面初始化身份无效。")
        owner_response = protocol.request("thread-owner-discovery",
                                          {"hostId": "local", "conversationId": request["threadId"]},
                                          client_id, 1)
        owner = owner_response["handledByClientId"]
        if owner == client_id:
            fail("THREAD_OWNER_UNAVAILABLE", "不能把适配器自身当作会话所有者。")
        base = {**base, "threadId": request["threadId"], "ownerClientId": owner}
        if operation == "probe":
            return {**base, "code": "CODEX_THREAD_OWNER_VERIFIED"}

        def mark_stop():
            nonlocal stop_attempted
            stop_attempted = True

        response = protocol.request("thread-follower-interrupt-turn",
                                    {"conversationId": request["threadId"], "mode": "user-stop",
                                     "expectedTurnId": request["expectedTurnId"]},
                                    client_id, 4, owner, mark_stop)
        result = response["result"]
        interrupted = result.get("interruptedTurnId")
        if result.get("ok") is not True or "interruptedTurnId" not in result or interrupted not in (None, request["expectedTurnId"]):
            fail("PIPE_PROTOCOL_INVALID", "桌面没有确认指定回合的中断结果。")
        if result.get("goalPauseError") is not None:
            fail("PIPE_REQUEST_FAILED", "原桌面仅部分确认中断操作。")
        return {**base, "code": "TURN_NOT_ACTIVE" if interrupted is None else "TURN_INTERRUPT_CONFIRMED",
                "requestedTurnId": request["expectedTurnId"], "interruptedTurnId": interrupted,
                "stopAttempted": True}
    except PipeError as error:
        definitely_refused = error.code in ("THREAD_OWNER_UNAVAILABLE", "PIPE_PROTOCOL_UNSUPPORTED")
        uncertain = operation == "stop" and stop_attempted and not definitely_refused
        return {"ok": False, "code": "TURN_INTERRUPT_UNKNOWN" if uncertain else error.code,
                "reason": "中断结果未知，禁止自动重试。" if uncertain else error.reason,
                "acknowledged": False, "uncertain": uncertain, "stopAttempted": stop_attempted}
    except Exception:
        uncertain = operation == "stop" and stop_attempted
        return {"ok": False, "code": "TURN_INTERRUPT_UNKNOWN" if uncertain else "PIPE_HELPER_FAILED",
                "reason": "中断结果未知，禁止自动重试。" if uncertain else "桌面管道核验失败。",
                "acknowledged": False, "uncertain": uncertain, "stopAttempted": stop_attempted}
    finally:
        if win is not None:
            for handle in reversed(handles):
                try:
                    win.close(handle)
                except Exception:
                    pass


def write_all(fd, data, write=os.write):
    if not 0 < len(data) <= MAX_OUTPUT:
        raise OSError("invalid output size")
    offset = 0
    while offset < len(data):
        count = write(fd, data[offset:])
        if type(count) is not int or not 0 < count <= len(data) - offset:
            raise OSError("output has no progress")
        offset += count


def main():
    try:
        data = sys.stdin.buffer.readline(MAX_REQUEST + 1)
        if len(data) > MAX_REQUEST:
            fail("INVALID_REQUEST", "请求大小超限。")
        request = json.loads(data.decode("utf8"))
        result = run_request(request)
    except Exception:
        result = {"ok": False, "code": "INVALID_REQUEST", "reason": "请求格式无效。", "acknowledged": False, "uncertain": False}
    try:
        write_all(sys.stdout.fileno(), (json.dumps(result, ensure_ascii=True) + "\n").encode("ascii"))
    except (OSError, ValueError):
        return 3  # The native operation is never rerun to repair stdout.
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
