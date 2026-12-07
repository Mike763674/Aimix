"""One-shot Windows console input helper. No discovery, shell, SDK, or resume.

The application must authorize a binding before invoking this low-level helper.
Routine tests use newly created fixtures; live calls require a separately
authorized, fixed identity. The HTTP application does not expose this helper.
"""

import ctypes
import importlib.util
import json
import os
import re
import sys
import time
import unicodedata
from pathlib import Path

_trust_spec = importlib.util.spec_from_file_location("aimix_project_trust", Path(__file__).with_name("claude_trust.py"))
_trust_layout = importlib.util.module_from_spec(_trust_spec)
_trust_spec.loader.exec_module(_trust_layout)
_question_spec = importlib.util.spec_from_file_location("aimix_claude_questions", Path(__file__).with_name("claude_questions.py"))
_question_layout = importlib.util.module_from_spec(_question_spec)
_question_spec.loader.exec_module(_question_layout)
_effort_spec = importlib.util.spec_from_file_location("aimix_claude_effort", Path(__file__).with_name("claude_effort.py"))
_effort_layout = importlib.util.module_from_spec(_effort_spec)
_effort_spec.loader.exec_module(_effort_layout)
_busy_spec = importlib.util.spec_from_file_location("aimix_busy_input", Path(__file__).with_name("claude_busy_input.py"))
_busy_layout = importlib.util.module_from_spec(_busy_spec)
_busy_spec.loader.exec_module(_busy_layout)
_win32_spec = importlib.util.spec_from_file_location("aimix_win32_common", Path(__file__).with_name("win32_common.py"))
_win32 = importlib.util.module_from_spec(_win32_spec)
_win32_spec.loader.exec_module(_win32)


MAX_TEXT_CHARS = 4000
MAX_REQUEST_BYTES = 131072
MAX_OUTPUT_BYTES = 512 * 1024
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
SYNCHRONIZE = 0x00100000
WAIT_TIMEOUT = 258
KEY_EVENT = 0x0001
VK_RETURN = 0x000D
VK_ESCAPE = 0x001B
TEXT_BATCH_CHARS = 64
MAX_SCREEN_COLUMNS = 240
MAX_SCREEN_ROWS = 100
COMMON_LVB_TRAILING_BYTE = 0x0200

DWORD = ctypes.c_uint32
WORD = ctypes.c_uint16
BOOL = ctypes.c_int32
HANDLE = ctypes.c_void_p


class FileTime(ctypes.Structure):
    _fields_ = [("low", DWORD), ("high", DWORD)]


class KeyChar(ctypes.Union):
    _fields_ = [("unicode", ctypes.c_uint16), ("ascii", ctypes.c_char)]


class Coord(ctypes.Structure):
    _fields_ = [("x", ctypes.c_int16), ("y", ctypes.c_int16)]


class SmallRect(ctypes.Structure):
    _fields_ = [("left", ctypes.c_int16), ("top", ctypes.c_int16), ("right", ctypes.c_int16), ("bottom", ctypes.c_int16)]


class ScreenBufferInfo(ctypes.Structure):
    _fields_ = [("size", Coord), ("cursor", Coord), ("attributes", WORD), ("window", SmallRect), ("maximum", Coord)]


class CharInfo(ctypes.Structure):
    _fields_ = [("char", KeyChar), ("attributes", WORD)]


class KeyEvent(ctypes.Structure):
    _fields_ = [
        ("down", BOOL), ("repeat", WORD), ("virtual_key", WORD),
        ("scan", WORD), ("char", KeyChar), ("control", DWORD),
    ]


class EventData(ctypes.Union):
    _fields_ = [("key", KeyEvent), ("padding", ctypes.c_byte * 16)]


class InputRecord(ctypes.Structure):
    _fields_ = [("type", WORD), ("event", EventData)]


class BridgeError(Exception):
    def __init__(self, code, reason, **details):
        super().__init__(reason)
        self.code = code
        self.reason = reason
        self.details = details


class Win32:
    def __init__(self):
        if os.name != "nt":
            raise BridgeError("UNSUPPORTED_PLATFORM", "此 helper 仅支持 Windows。")
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.user.MapVirtualKeyW.argtypes = [DWORD, DWORD]
        self.user.MapVirtualKeyW.restype = DWORD
        signatures = {
            "OpenProcess": ([DWORD, BOOL, DWORD], HANDLE),
            "CloseHandle": ([HANDLE], BOOL),
            "QueryFullProcessImageNameW": ([HANDLE, DWORD, ctypes.c_wchar_p, ctypes.POINTER(DWORD)], BOOL),
            "GetProcessTimes": ([HANDLE] + [ctypes.POINTER(FileTime)] * 4, BOOL),
            "WaitForSingleObject": ([HANDLE, DWORD], DWORD),
            "FreeConsole": ([], BOOL),
            "AttachConsole": ([DWORD], BOOL),
            "GetConsoleProcessList": ([ctypes.POINTER(DWORD), DWORD], DWORD),
            "CreateFileW": ([ctypes.c_wchar_p, DWORD, DWORD, HANDLE, DWORD, DWORD, HANDLE], HANDLE),
            "WriteConsoleInputW": ([HANDLE, ctypes.POINTER(InputRecord), DWORD, ctypes.POINTER(DWORD)], BOOL),
            "ReadConsoleInputW": ([HANDLE, ctypes.POINTER(InputRecord), DWORD, ctypes.POINTER(DWORD)], BOOL),
            "GetNumberOfConsoleInputEvents": ([HANDLE, ctypes.POINTER(DWORD)], BOOL),
            "GetConsoleMode": ([HANDLE, ctypes.POINTER(DWORD)], BOOL),
            "SetConsoleMode": ([HANDLE, DWORD], BOOL),
            "GetConsoleScreenBufferInfo": ([HANDLE, ctypes.POINTER(ScreenBufferInfo)], BOOL),
            "ReadConsoleOutputCharacterW": ([HANDLE, ctypes.c_void_p, DWORD, Coord, ctypes.POINTER(DWORD)], BOOL),
            "ReadConsoleOutputW": ([HANDLE, ctypes.POINTER(CharInfo), Coord, Coord, ctypes.POINTER(SmallRect)], BOOL),
        }
        for name, (args, result) in signatures.items():
            function = getattr(self.api, name)
            function.argtypes = args
            function.restype = result

    def map_virtual_key(self, virtual_key):
        scan = int(self.user.MapVirtualKeyW(virtual_key, 0))
        if not 0 < scan <= 0xFFFF:
            raise BridgeError("KEY_MAPPING_FAILED", "无法取得有效按键扫描码，未写入输入。")
        return scan

    def failure(self, code, reason):
        return BridgeError(code, reason, winError=ctypes.get_last_error())

    def open_process(self, pid):
        handle = self.api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, False, pid)
        if not handle:
            raise self.failure("TARGET_UNAVAILABLE", "无法打开指定目标；没有尝试其他进程。")
        return handle

    def ensure_alive(self, handle):
        state = self.api.WaitForSingleObject(handle, 0)
        if state == 0:
            raise BridgeError("TARGET_EXITED", "原目标已经退出，已拒绝向剩余控制台写入。")
        if state != WAIT_TIMEOUT:
            raise self.failure("TARGET_STATE_UNKNOWN", "无法确认目标仍在运行，已拒绝写入。")

    def identity(self, handle):
        self.ensure_alive(handle)
        buffer = ctypes.create_unicode_buffer(32768)
        length = DWORD(len(buffer))
        if not self.api.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(length)):
            raise self.failure("IDENTITY_UNAVAILABLE", "无法确认目标程序路径。")
        creation, exit_time, kernel, user = FileTime(), FileTime(), FileTime(), FileTime()
        if not self.api.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(exit_time), ctypes.byref(kernel), ctypes.byref(user)):
            raise self.failure("IDENTITY_UNAVAILABLE", "无法确认目标创建时间。")
        self.ensure_alive(handle)
        return {
            "exe": buffer.value,
            "createdAt": str((creation.high << 32) | creation.low),
        }

    def console_pids(self):
        capacity = 16
        while capacity <= 4096:
            items = (DWORD * capacity)()
            count = self.api.GetConsoleProcessList(items, capacity)
            if not count:
                raise self.failure("CONSOLE_UNAVAILABLE", "无法读取指定控制台的进程成员。")
            if count <= capacity:
                return sorted(set(int(items[index]) for index in range(count)))
            capacity = count
        raise BridgeError("CONSOLE_MEMBERS_UNEXPECTED", "控制台成员数量异常，已拒绝操作。")

    def open_console_input(self):
        handle = self.api.CreateFileW("CONIN$", 0x80000000 | 0x40000000, 1 | 2, None, 3, 0, None)
        if handle == ctypes.c_void_p(-1).value or not handle:
            raise self.failure("CONSOLE_INPUT_UNAVAILABLE", "无法打开指定控制台的输入队列。")
        return handle

    def open_console_output(self):
        # GENERIC_READ only: screen capture cannot write, clear or reposition.
        handle = self.api.CreateFileW("CONOUT$", 0x80000000, 1 | 2, None, 3, 0, None)
        if handle == ctypes.c_void_p(-1).value or not handle:
            raise self.failure("CONSOLE_OUTPUT_UNAVAILABLE", "无法只读打开指定控制台画面。")
        return handle


def normalized_path(value):
    return os.path.normcase(os.path.normpath(value))


def without_alias(value):
    """True when no symbolic link or junction redirects this absolute path.

    The one tolerated redirect is the user profile folder itself (Windows can
    move a whole profile to another drive with a junction): a path below it
    passes when it resolves to the same relative place under the real profile
    folder. Any link or junction below the profile folder is still refused.
    """
    if not isinstance(value, str) or not os.path.isabs(value):
        return False
    real = os.path.realpath(value)
    if normalized_path(real) == normalized_path(value):
        return True
    home = os.path.abspath(os.path.expanduser("~"))
    real_home = os.path.realpath(home)
    if normalized_path(real_home) == normalized_path(home):
        return False
    try:
        relative = os.path.relpath(value, home)
    except ValueError:
        return False
    if relative == os.pardir or relative.startswith(os.pardir + os.sep) or os.path.isabs(relative):
        return False
    expected = real_home if relative == os.curdir else os.path.join(real_home, relative)
    return normalized_path(real) == normalized_path(expected)


def validate_request(request):
    if not isinstance(request, dict):
        raise BridgeError("INVALID_REQUEST", "请求必须是 JSON 对象。")
    operation = request.get("operation")
    if operation not in ("identify", "members", "probe", "screen", "send", "stop", "check-editor", "project-trust", "question-inspect", "answer-question", "effort-confirm",
                         "question-discover", "answer-screen-question", "submit-question-review"):
        raise BridgeError("INVALID_OPERATION", "不支持该原生控制操作。")
    if "requireEmptyInput" in request and (type(request["requireEmptyInput"]) is not bool or operation not in ("probe", "send")):
        raise BridgeError("INVALID_INPUT_GUARD", "requireEmptyInput 仅可用于 probe/send，且必须是布尔值。")
    if "requireUsagePanel" in request and (type(request["requireUsagePanel"]) is not bool or operation != "stop"):
        raise BridgeError("INVALID_PANEL_GUARD", "requireUsagePanel 仅可用于关闭面板的 Escape，且必须是布尔值。")
    if "allowBusyInput" in request and (request["allowBusyInput"] is not True or operation not in ("send", "check-editor") or not request.get("editorContext") or (operation == "send" and request.get("requireEmptyInput") is not True)):
        raise BridgeError("INVALID_BUSY_INPUT_GUARD", "工作中输入必须核对原账户的空编辑器。")
    if "editorContext" in request or operation == "check-editor":
        context = request.get("editorContext")
        if operation not in ("check-editor", "send", "answer-question", "effort-confirm", "answer-screen-question", "submit-question-review") or not isinstance(context, dict) or set(context) != {"configDir", "sessionId"} or not isinstance(context.get("configDir"), str) or not os.path.isabs(context["configDir"]) or context["configDir"].startswith("\\\\") or not re.fullmatch(r"[0-9a-fA-F-]{36}", context.get("sessionId", "")):
            raise BridgeError("INVALID_EDITOR_CONTEXT", "编辑器检查必须限定原账户与确切会话。")
    if operation == "check-editor" and any(key in request for key in ("text", "submit", "requireEmptyInput")):
        raise BridgeError("INVALID_EDITOR_CONTEXT", "编辑器检查不接受文本或提交动作。")
    if operation == "project-trust":
        selected = request.get("expectedProject")
        if type(request.get("apply")) is not bool or not isinstance(selected, str) or not os.path.isabs(selected) or selected.startswith("\\\\") or len(selected) > 2048 or any(ord(c) < 32 for c in selected) or ".." in re.split(r"[\\/]", selected) or any(k in request for k in ("text", "submit", "editorContext", "requireEmptyInput")):
            raise BridgeError("PROJECT_TRUST_REQUEST_INVALID", "项目信任仅接受明确的本地所选目录。")
    if operation in ("question-inspect", "answer-question", "answer-screen-question"):
        answering = operation != "question-inspect"
        if any(key in request for key in ("text", "submit", "requireEmptyInput", "requireUsagePanel", "review")) or (not answering and any(key in request for key in ("answers", "editorContext"))) or (answering and (not request.get("editorContext") or not isinstance(request.get("answers"), dict))):
            raise BridgeError("QUESTION_REQUEST_INVALID", "答题操作只接受原题目与明确回答。")
        try:
            _question_layout.validate(request.get("question"), request.get("answers") if answering else None)
            # One visible step: exactly the question that is on screen now.
            if operation == "answer-screen-question" and len(request["question"]["questions"]) != 1:
                raise _question_layout.QuestionError("QUESTION_REQUEST_INVALID", "逐题作答每次只接受当前一题。")
        except _question_layout.QuestionError as failure: raise BridgeError(failure.code, str(failure)) from failure
    if operation == "question-discover" and any(key in request for key in ("text", "submit", "question", "answers", "review", "editorContext", "requireEmptyInput", "requireUsagePanel")):
        raise BridgeError("QUESTION_REQUEST_INVALID", "画面问题读取不接受任何输入参数。")
    if operation == "submit-question-review":
        if not request.get("editorContext") or any(key in request for key in ("text", "submit", "question", "answers", "requireEmptyInput", "requireUsagePanel")):
            raise BridgeError("QUESTION_REQUEST_INVALID", "核对提交只接受手机所见的核对内容。")
        try: _question_layout.validate_review(request.get("review"))
        except _question_layout.QuestionError as failure: raise BridgeError(failure.code, str(failure)) from failure
    if operation == "effort-confirm" and (request.get("level") not in _effort_layout.LEVELS or not request.get("editorContext") or any(key in request for key in ("text", "submit", "question", "answers", "review", "requireEmptyInput", "requireUsagePanel"))):
        raise BridgeError("EFFORT_CONFIRMATION_INVALID", "只允许确认本次明确选择的思考强度。")
    pid = request.get("pid")
    if type(pid) is not int or not 0 < pid < 0xFFFFFFFF or pid == os.getpid():
        raise BridgeError("INVALID_PID", "必须提供明确的目标 PID；不支持自动寻找目标。")
    expected_exe = request.get("expectedExe")
    if not isinstance(expected_exe, str) or not os.path.isabs(expected_exe) or "\x00" in expected_exe:
        raise BridgeError("INVALID_BINDING", "绑定必须包含目标程序的绝对路径。")
    created = request.get("expectedCreatedAt")
    if operation != "identify" or "expectedCreatedAt" in request:
        if not isinstance(created, str) or not created.isascii() or not created.isdecimal() or int(created) <= 0:
            raise BridgeError("INVALID_BINDING", "创建时间必须是 Windows FILETIME 的十进制字符串。")
    if operation == "identify":
        return operation, pid, expected_exe, created, None, "", False
    if operation == "members":
        if any(key in request for key in ("text", "submit", "approvedConsolePids")):
            raise BridgeError("INVALID_MEMBERS_REQUEST", "只读成员观察不接受输入或预设成员参数。")
        return operation, pid, expected_exe, created, None, "", False
    approved = request.get("approvedConsolePids", [pid])
    if not isinstance(approved, list) or not approved or len(approved) > 128:
        raise BridgeError("INVALID_CONSOLE_BINDING", "控制台成员绑定无效。")
    if any(type(item) is not int or not 0 < item < 0xFFFFFFFF for item in approved) or pid not in approved or len(set(approved)) != len(approved):
        raise BridgeError("INVALID_CONSOLE_BINDING", "控制台成员必须是包含目标 PID 的不重复列表。")
    text = ""
    submit = False
    if operation == "stop" and ("text" in request or "submit" in request):
        raise BridgeError("INVALID_STOP_REQUEST", "stop 只允许一个 Escape，不接受文本或提交参数。")
    if operation == "screen" and ("text" in request or "submit" in request):
        raise BridgeError("INVALID_SCREEN_REQUEST", "screen 只读，不接受文本或提交参数。")
    if operation == "send":
        text = request.get("text")
        submit = request.get("submit", False)
        if not isinstance(text, str) or type(submit) is not bool:
            raise BridgeError("INVALID_INPUT", "text 必须是文本，submit 必须是布尔值。")
        if len(text) > MAX_TEXT_CHARS:
            raise BridgeError("INPUT_TOO_LONG", "每次最多允许 4000 个 Unicode 字符。")
        for char in text:
            number = ord(char)
            if (number < 32 and char not in "\r\n") or 0x7F <= number <= 0x9F or 0xD800 <= number <= 0xDFFF:
                raise BridgeError("CONTROL_CHARACTER_REJECTED", "文本含不允许的控制字符或无效 Unicode；Tab、ESC、NUL 均禁止。")
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        if not text and not submit:
            raise BridgeError("EMPTY_INPUT", "没有可写入的文本或提交动作。")
    return operation, pid, expected_exe, created, set(approved), text, submit


def check_identity(win, handle, expected_exe, created):
    actual = win.identity(handle)
    if normalized_path(actual["exe"]) != normalized_path(expected_exe) or (created is not None and actual["createdAt"] != created):
        raise BridgeError("IDENTITY_MISMATCH", "目标程序路径或创建时间与绑定不一致，已拒绝操作。")
    return actual


def check_console(win, pid, approved):
    members = set(win.console_pids()) - {os.getpid()}
    if pid not in members:
        raise BridgeError("TARGET_LEFT_CONSOLE", "原目标已不在该控制台中，已拒绝写入。")
    if members != approved:
        raise BridgeError("CONSOLE_MEMBERS_CHANGED", "控制台成员与批准的绑定不一致，已拒绝写入。", consolePids=sorted(members))
    return sorted(members)


def screen_row(units, attributes):
    """Remove double-width trailing cells without dropping UTF-16 low halves."""
    visible = []
    index = 0
    while index < len(units):
        unit = int(units[index])
        if 0xD800 <= unit <= 0xDBFF and index + 1 < len(units) and 0xDC00 <= units[index + 1] <= 0xDFFF:
            visible.extend((unit, int(units[index + 1])))
            index += 2
            continue
        if not (int(attributes[index]) & COMMON_LVB_TRAILING_BYTE):
            visible.append(unit)
        index += 1
    text = b"".join(unit.to_bytes(2, "little") for unit in visible).decode("utf-16-le", errors="replace")
    # No ANSI/OSC interpretation. Make non-printing controls inert; retain
    # ordinary Unicode including joiners used by emoji and writing systems.
    text = "".join(" " if ord(char) < 32 or 0x7F <= ord(char) <= 0x9F or
                   ord(char) in (0x2028, 0x2029) or 0x202A <= ord(char) <= 0x202E or
                   0x2066 <= ord(char) <= 0x2069 else char for char in text)
    return text.rstrip(" ")


def capture_screen(win, output, max_columns=MAX_SCREEN_COLUMNS, max_rows=MAX_SCREEN_ROWS, with_cell_ends=False):
    info = ScreenBufferInfo()
    if not win.api.GetConsoleScreenBufferInfo(output, ctypes.byref(info)):
        raise win.failure("SCREEN_INFO_UNAVAILABLE", "无法读取指定控制台的可见窗口尺寸。")
    left, top = int(info.window.left), int(info.window.top)
    width = int(info.window.right) - left + 1
    height = int(info.window.bottom) - top + 1
    if left < 0 or top < 0 or width <= 0 or height <= 0 or info.window.right >= info.size.x or info.window.bottom >= info.size.y:
        raise BridgeError("SCREEN_BOUNDS_INVALID", "控制台可见范围无效，未返回画面。")
    columns, rows = min(width, max_columns), min(height, max_rows)
    cells = (CharInfo * (columns * rows))()
    region = SmallRect(left, top, left + columns - 1, top + rows - 1)
    if not win.api.ReadConsoleOutputW(output, cells, Coord(columns, rows), Coord(0, 0), ctypes.byref(region)):
        raise win.failure("SCREEN_READ_FAILED", "无法读取指定控制台的可见文字。")
    actual_columns = int(region.right) - int(region.left) + 1
    actual_rows = int(region.bottom) - int(region.top) + 1
    if region.left != left or region.top != top or not 0 < actual_columns <= columns or not 0 < actual_rows <= rows:
        raise BridgeError("SCREEN_CHANGED", "读取期间控制台范围发生变化，请重新读取。")
    lines = []
    row_ends = []
    for row in range(actual_rows):
        characters = (ctypes.c_uint16 * actual_columns)()
        read = DWORD()
        if not win.api.ReadConsoleOutputCharacterW(output, characters, actual_columns, Coord(left, top + row), ctypes.byref(read)):
            raise win.failure("SCREEN_READ_FAILED", "无法读取指定控制台的可见字符。")
        if read.value > actual_columns:
            raise BridgeError("SCREEN_READ_FAILED", "控制台返回字符数量异常。")
        row_cells = cells[row * columns:row * columns + actual_columns]
        units = [int(cell.char.unicode) for cell in row_cells]
        if with_cell_ends:
            row_ends.append(next((index + 1 for index in range(len(units) - 1, -1, -1) if units[index] not in (0, 32)), 0))
        raw = list(characters)[:read.value]
        # The rectangular snapshot preserves cell geometry and width flags.
        # Prefer its atomic row if the character-only read differs while the
        # target redraws, or if a console reports wide characters differently.
        cell_text = screen_row(units, [cell.attributes for cell in row_cells])
        raw_text = screen_row(raw, [0] * len(raw))
        # Some hosts expose supplementary Unicode through the character API
        # while CHAR_INFO's UCS-2 view returns replacement glyphs. Preserve that
        # actual API text only when this is the entire observable difference;
        # never infer a missing emoji from U+FFFD.
        ucs2_text = "".join("\uFFFD" if ord(char) > 0xFFFF else char for char in raw_text)
        lines.append(raw_text if ucs2_text == cell_text else cell_text)
    x, y = int(info.cursor.x) - left, int(info.cursor.y) - top
    cursor = {"x": x, "y": y} if 0 <= x < actual_columns and 0 <= y < actual_rows else None
    return {"text": "\n".join(lines), "columns": actual_columns, "rows": actual_rows,
            "clipped": actual_columns < width or actual_rows < height, "cursor": cursor,
            **({"rowEndColumns": row_ends} if with_cell_ends else {})}


def assert_empty_claude_input(screen):
    """Fail closed unless the entire framed Claude composer is visibly empty.

    This never clears a desktop draft. Only the active cursor's framed input
    area is inspected; a prompt-looking line in conversation history cannot
    establish readiness. Unknown layouts, clipped views and suggestions refuse
    input instead of appending to text we cannot account for.
    """
    cursor = screen.get("cursor")
    lines = screen.get("text", "").split("\n")
    if screen.get("clipped") or not isinstance(cursor, dict):
        raise BridgeError("INPUT_READINESS_UNKNOWN", "无法完整核对原 CLI 输入框；未写入文字。")
    x, y = cursor.get("x"), cursor.get("y")
    if type(x) is not int or type(y) is not int or not 0 <= y < len(lines):
        raise BridgeError("INPUT_READINESS_UNKNOWN", "原 CLI 光标位置不可确认；未写入文字。")

    def border(line):
        value = line.strip()
        return len(value) >= 8 and all(char in "─━" for char in value)

    upper = next((row for row in range(y - 1, -1, -1) if border(lines[row])), None)
    lower = next((row for row in range(y + 1, len(lines)) if border(lines[row])), None)
    if upper is None or lower is None or lower - upper > 32 or y != upper + 1:
        raise BridgeError("INPUT_READINESS_UNKNOWN", "未识别到完整的 Claude 输入框；未写入文字。")
    prompt = lines[upper + 1]
    if not prompt or prompt[0] not in (">", "❯", "›"):
        raise BridgeError("INPUT_READINESS_UNKNOWN", "当前光标不在 Claude 消息输入框；未写入文字。")
    if prompt[1:].strip() or any(line.strip() for line in lines[upper + 2:lower]):
        raise BridgeError("INPUT_NOT_EMPTY", "原 CLI 输入框已有草稿或建议，已保留原文且未写入。")
    if x != 2:
        raise BridgeError("INPUT_READINESS_UNKNOWN", "原 CLI 光标不在空输入起点；未写入文字。")
    return True


def is_framed_suggestion_candidate(screen):
    """Recognize a *candidate*, never proof that displayed text is not a draft.

    Claude renders both the older Try hint and natural-language prompt
    suggestions inside the same one-line composer. Only the later Ctrl+E
    observation can establish that its underlying editable value is empty.
    """
    lines = screen.get("text", "").split("\n")
    cursor = screen.get("cursor") or {}
    y = cursor.get("y")
    if screen.get("clipped") or cursor.get("x") != 2 or type(y) is not int or not 0 < y < len(lines) - 1:
        return False
    prompt = lines[y]
    if len(prompt) < 3 or prompt[0] not in (">", "❯", "›") or prompt[1] not in (" ", "\u00a0") or not all(char.isprintable() for char in prompt[2:]):
        return False
    # A real draft made solely from zero-width/combining characters can keep
    # its end caret at x=2. Such text must not qualify for the empty-value test.
    def visible_base(char):
        point = ord(char)
        return unicodedata.category(char)[0] in ("L", "N", "P", "S") and not (0x1160 <= point <= 0x11ff or 0xd7b0 <= point <= 0xd7ff)
    if not any(visible_base(char) for char in prompt[2:]): return False
    ends = screen.get("rowEndColumns")
    span = ends[y] if isinstance(ends, list) and len(ends) > y and type(ends[y]) is int else len(prompt)
    return span > 2 and all(len(lines[row].strip()) >= max(8, span) and all(char in "─━" for char in lines[row].strip()) for row in (y - 1, y + 1))


def open_shared_read(file):
    # The CLI rewrites its session record in place and unlinks it on exit; a
    # read that refused delete sharing would make that cleanup fail. The shared
    # helper opens with read/write/delete sharing; the stat checks around each
    # read still catch a concurrent change.
    return _win32.open_shared_read(file, "rb")


def editor_policy(request, allowed_statuses=("idle",)):
    context = request["editorContext"]
    config = os.path.abspath(context["configDir"])
    if not without_alias(config):
        raise BridgeError("EDITOR_POLICY_UNKNOWN", "原账户目录经别名跳转，未进行按键检查。")
    for directory in (config, os.path.join(os.path.expanduser("~"), ".claude")):
        file = os.path.join(directory, "keybindings.json")
        if not without_alias(file) or os.path.lexists(file):
            raise BridgeError("KEYBINDINGS_CUSTOMIZED", "检测到自定义或无法核对的按键配置，未进行编辑器按键检查。")
    file = os.path.join(config, "sessions", str(request["pid"]) + ".json")
    if not without_alias(file):
        raise BridgeError("EDITOR_POLICY_UNKNOWN", "会话登记路径无法核对。")
    try:
        before = os.stat(file)
        if before.st_size > 65536 or before.st_nlink != 1:
            raise BridgeError("EDITOR_POLICY_UNKNOWN", "会话登记不是可核对的普通记录。")
        with open_shared_read(file) as stream:
            raw = stream.read(65537)
        after = os.stat(file)
    except OSError:
        # The CLI removes its record on exit; that is a refusal, not an unknown result.
        raise BridgeError("EDITOR_STATUS_NOT_IDLE", "原会话登记已变化或已移除，未进行按键检查。")
    try: value = json.loads(raw.decode("utf-8"))
    except ValueError: raise BridgeError("EDITOR_POLICY_UNKNOWN", "会话登记正在写入，未进行按键检查。")
    # "shell" is written only for an idle REPL with a background bash task still
    # running; its prompt and key handling are those of the idle editor.
    status = "idle" if value.get("status") == "shell" else value.get("status")
    if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns) or value.get("pid") != request["pid"] or value.get("sessionId", "").lower() != context["sessionId"].lower() or str(value.get("procStart")) != request["expectedCreatedAt"] or value.get("kind") != "interactive" or status not in allowed_statuses:
        raise BridgeError("EDITOR_STATUS_NOT_IDLE", "原会话身份或空闲状态不能确认，未进行按键检查。")
    return status


def editor_queue_count(win, console_input):
    count = DWORD()
    if not win.api.GetNumberOfConsoleInputEvents(console_input, ctypes.byref(count)):
        raise BridgeError("EDITOR_QUEUE_UNKNOWN", "无法核对原控制台按键队列。")
    return count.value


def editor_key(win, console_input, virtual_key, character):
    scan = win.map_virtual_key(virtual_key)
    if not 0 < scan <= 0xffff:
        raise BridgeError("KEY_MAPPING_FAILED", "无法取得编辑按键扫描码。")
    records = input_records(chr(character))
    for record in records:
        record.event.key.virtual_key = virtual_key
        record.event.key.scan = scan
        record.event.key.control = 0x0008  # LEFT_CTRL_PRESSED; no text/Return.
    written = DWORD()
    if not win.api.WriteConsoleInputW(console_input, records, 2, ctypes.byref(written)) or written.value != 2:
        raise BridgeError("EDITOR_CHECK_UNKNOWN", "编辑按键入队情况未知，未继续输入。", uncertain=True)


def check_editor(win, handle, console_input, console_output, request, approved):
    """An explicitly writable preparation, never used by screen/plain probe."""
    busy = request.get("allowBusyInput") is True
    if busy:
        editor_policy(request, ("idle", "busy"))
        if editor_queue_count(win, console_input):
            raise BridgeError("EDITOR_QUEUE_NOT_EMPTY", "原控制台仍有待处理按键，未追加输入。")
    before = capture_screen(win, console_output, 1024, 256, True)
    try:
        assert_empty_claude_input(before)
        return 0
    except BridgeError as failure:
        if failure.code != "INPUT_NOT_EMPTY" or not is_framed_suggestion_candidate(before):
            raise
    def check():
        check_identity(win, handle, request["expectedExe"], request["expectedCreatedAt"])
        check_console(win, request["pid"], approved)
        editor_policy(request, ("idle", "busy") if busy else ("idle",))
    check()
    if editor_queue_count(win, console_input):
        raise BridgeError("EDITOR_QUEUE_NOT_EMPTY", "原控制台仍有待处理按键，未追加检查按键。")
    def stable():
        deadline = time.monotonic() + 1.5
        zero_since = None
        while time.monotonic() < deadline:
            check()
            if editor_queue_count(win, console_input):
                zero_since = None
            else:
                zero_since = zero_since or time.monotonic()
                if time.monotonic() - zero_since >= 0.12:
                    current = capture_screen(win, console_output, 1024, 256, True)
                    changed = not _busy_layout.same_editor(before, current) if busy else (current.get("text") != before.get("text") or current.get("columns") != before.get("columns") or current.get("rows") != before.get("rows") or current.get("clipped") or (current.get("cursor") or {}).get("y") != before["cursor"]["y"])
                    if changed:
                        raise BridgeError("EDITOR_CHECK_UNKNOWN", "编辑器画面在准备检查期间发生变化，未继续输入。", uncertain=True)
                    return current
            time.sleep(0.02)
        raise BridgeError("EDITOR_CHECK_UNKNOWN", "编辑按键尚未确认消费，未继续输入。", uncertain=True)
    editor_key(win, console_input, 0x45, 5)  # Ctrl+E: documented line end.
    try:
        after = stable()
        if after["cursor"]["x"] == 2:
            return 2
        y = before["cursor"]["y"]
        line = before["text"].split("\n")[y]
        end = before.get("rowEndColumns", [])[y] if before.get("rowEndColumns") else len(line)
        if after["cursor"]["x"] != end:
            raise BridgeError("EDITOR_CHECK_UNKNOWN", "光标变化不符合已知文本编辑行为，未继续输入。", uncertain=True)
        check()
        editor_key(win, console_input, 0x41, 1)  # Restore only the known original start.
        restored = stable()
        if restored["cursor"]["x"] != 2:
            raise BridgeError("EDITOR_CHECK_UNKNOWN", "原草稿光标恢复尚未确认，未继续输入。", uncertain=True)
        raise BridgeError("INPUT_NOT_EMPTY", "原输入框包含真实草稿，已保留文字并恢复原光标。", uncertain=False, editorCursorRestored=True)
    except BridgeError as failure:
        if failure.code == "INPUT_NOT_EMPTY" and failure.details.get("editorCursorRestored"):
            raise
        raise BridgeError("EDITOR_CHECK_UNKNOWN", "编辑准备检查未能保持确定状态，未继续输入。", uncertain=True) from failure


def input_records(text, submit=False, submit_scan=0):
    encoded = text.encode("utf-16-le")
    units = [(encoded[index] | encoded[index + 1] << 8, 0) for index in range(0, len(encoded), 2)]
    if submit:
        if not 0 < submit_scan <= 0xFFFF:
            raise BridgeError("KEY_MAPPING_FAILED", "提交按键必须具有有效扫描码，未写入输入。")
        units.append((13, VK_RETURN))
    records = (InputRecord * (len(units) * 2))()
    for index, (unit, virtual_key) in enumerate(units):
        for offset, down in enumerate((True, False)):
            record = records[index * 2 + offset]
            record.type = KEY_EVENT
            record.event.key.down = down
            record.event.key.repeat = 1
            record.event.key.virtual_key = virtual_key
            record.event.key.scan = submit_scan if virtual_key == VK_RETURN else 0
            record.event.key.char.unicode = unit
    return records


def queue_input(win, handle, console_input, pid, expected_exe, created, approved, text, submit, before_write=None):
    # Map before writing any text. A failed mapping must not leave half a prompt.
    submit_scan = win.map_virtual_key(VK_RETURN) if submit else 0
    if submit and not 0 < submit_scan <= 0xFFFF:
        raise BridgeError("KEY_MAPPING_FAILED", "无法取得有效提交扫描码，未写入输入。")
    total_expected = len(text.encode("utf-16-le")) + (2 if submit else 0)
    written_total = 0
    attempted = False
    text_batches = 0
    submit_attempted = False

    def flush(records):
        nonlocal written_total, attempted
        check_console(win, pid, approved)
        check_identity(win, handle, expected_exe, created)
        if before_write:
            before_write()
        count = DWORD()
        attempted = True
        success = win.api.WriteConsoleInputW(console_input, records, len(records), ctypes.byref(count))
        written_total += count.value
        if not success or count.value != len(records):
            raise BridgeError("WRITE_UNCONFIRMED", "输入批次未完整入队。", winError=ctypes.get_last_error())

    try:
        # Python slices count Unicode code points, so a surrogate pair generated
        # by UTF-16 encoding is always contained in one batch.
        for start in range(0, len(text), TEXT_BATCH_CHARS):
            if start:
                time.sleep(0.03)
            flush(input_records(text[start:start + TEXT_BATCH_CHARS]))
            text_batches += 1
        if submit:
            if text:
                time.sleep(0.15)
            # flush revalidates the original process AND console membership
            # after the delay, immediately before the separate Return batch.
            submit_attempted = True
            flush(input_records("", True, submit_scan))
    except BridgeError as error:
        if not attempted:
            raise
        raise BridgeError(
            "WRITE_UNCONFIRMED", "部分输入可能已经入队，后续输入已停止；禁止自动重试。",
            causeCode=error.code, uncertain=True, inputPartiallyQueued=written_total > 0,
            eventsWritten=written_total, eventsExpected=total_expected,
            submitAttempted=submit_attempted,
        ) from error
    except Exception as error:
        raise BridgeError(
            "WRITE_UNCONFIRMED", "无法确认输入结果；部分输入可能已入队，禁止自动重试。",
            uncertain=True, inputPartiallyQueued=written_total > 0,
            eventsWritten=written_total, eventsExpected=total_expected,
            submitAttempted=submit_attempted,
        ) from error
    return {"eventsWritten": written_total, "submitted": submit, "submitScanCode": submit_scan or None, "textBatches": text_batches}


def assert_usage_panel(screen):
    """Only dismiss the observed Usage tab, never an unrelated busy prompt."""
    lines = screen.get("text", "").split("\n")
    cursor = screen.get("cursor")
    header = next((i for i, line in enumerate(lines) if re.fullmatch(r"\s*Settings\s+Status\s+Config\s+Usage\s+Stats\s*", line)), None)
    valid = not screen.get("clipped") and header is not None and isinstance(cursor, dict) and cursor.get("y") == header
    valid = valid and type(cursor.get("x")) is int and lines[header].index("Usage") <= cursor["x"] < lines[header].index("Usage") + 5
    body = lines[header + 1:] if header is not None else []
    footer = any(re.fullmatch(r"\s*(?:r to retry\s*·\s*)?Esc to cancel\s*", line) for line in body)
    overview = (any(re.fullmatch(r"\s*Session\s*", line) for line in body)
                and any(re.fullmatch(r"\s*Total cost:\s+\$\d+(?:\.\d+)?\s*", line) for line in body)
                and any(re.fullmatch(r"\s*Total duration \(API\):\s+\S.*", line) for line in body)
                and any(re.fullmatch(r"\s*Current session\s*", line) for line in body)
                and any(re.fullmatch(r"\s*Current week \(all models\)\s*", line) for line in body))
    valid = valid and (footer or overview)
    if not valid:
        raise BridgeError("USAGE_PANEL_NOT_CONFIRMED", "当前画面不是已确认的 Claude 用量面板，未发送 Escape。")
    return True


def inspect_project_trust(win, handle, console_input, console_output, request, approved):
    selected_path = request["expectedProject"]
    if not os.path.isdir(selected_path) or not without_alias(selected_path):
        raise BridgeError("PROJECT_PATH_UNSAFE", "所选项目路径已变化，未确认信任。")
    def verify():
        check_identity(win, handle, request["expectedExe"], request["expectedCreatedAt"])
        check_console(win, request["pid"], approved)
    def choice():
        verify()
        return _trust_layout.project_trust_choice(capture_screen(win, console_output, 1024, 256), selected_path)
    selected = choice()
    if not request["apply"]:
        return {"code": "PROJECT_TRUST_STATUS", "trustPrompt": bool(selected), "acknowledged": False}
    if not selected: raise BridgeError("PROJECT_TRUST_PROMPT_MISMATCH", "当前提示不属于明确选择的项目，未确认。")
    if editor_queue_count(win, console_input): raise BridgeError("PROJECT_TRUST_INPUT_PENDING", "原控制台仍有待处理输入，未确认信任。")
    if selected["selected"] == "no":
        verify()
        key = 0x28 if selected["yesRow"] > selected["noRow"] else 0x26
        scan = win.map_virtual_key(key)
        if not 0 < scan <= 0xffff: raise BridgeError("KEY_MAPPING_FAILED", "无法核对信任菜单按键。")
        records = input_records("\0")
        for record in records:
            record.event.key.virtual_key = key
            record.event.key.scan = scan
        written = DWORD()
        if not win.api.WriteConsoleInputW(console_input, records, 2, ctypes.byref(written)) or written.value != 2:
            raise BridgeError("PROJECT_TRUST_OUTCOME_UNKNOWN", "信任菜单选择未确认，不会重复操作。", uncertain=True)
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            selected = choice()
            if selected and selected["selected"] == "yes": break
            time.sleep(0.04)
        else: raise BridgeError("PROJECT_TRUST_OUTCOME_UNKNOWN", "未观察到所选目录的Yes选项，未继续确认。", uncertain=True)
    selected = choice()
    if not selected or selected["selected"] != "yes": raise BridgeError("PROJECT_TRUST_PROMPT_CHANGED", "项目信任提示已变化，未继续确认。", uncertain=True)
    queued = queue_input(win, handle, console_input, request["pid"], request["expectedExe"], request["expectedCreatedAt"], approved, "", True)
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        verify()
        screen = capture_screen(win, console_output, 1024, 256)
        try: assert_empty_claude_input(screen); ready = True
        except BridgeError as failure: ready = failure.code == "INPUT_NOT_EMPTY"
        if ready: return {"code": "PROJECT_TRUST_CONFIRMED", "trustPrompt": False, "editorReady": True, "acknowledged": False, **queued}
        time.sleep(0.08)
    raise BridgeError("PROJECT_TRUST_OUTCOME_UNKNOWN", "已提交信任，尚未确认项目输入框；不会重复操作。", uncertain=True)


def queue_stop(win, handle, console_input, pid, expected_exe, created, approved, usage_output=None):
    """Queue exactly one Escape key pair; never signal, kill, or restart."""
    scan = win.map_virtual_key(VK_ESCAPE)
    if not 0 < scan <= 0xFFFF:
        raise BridgeError("KEY_MAPPING_FAILED", "无法取得有效 Escape 扫描码，未写入输入。")
    records = input_records(chr(VK_ESCAPE))
    for record in records:
        record.event.key.virtual_key = VK_ESCAPE
        record.event.key.scan = scan
    check_console(win, pid, approved)
    check_identity(win, handle, expected_exe, created)
    if usage_output is not None:
        assert_usage_panel(capture_screen(win, usage_output, 1024, 256))
        if editor_queue_count(win, console_input):
            raise BridgeError("PANEL_INPUT_PENDING", "原控制台仍有待处理输入，未追加面板关闭按键。")
    written = DWORD()
    try:
        success = win.api.WriteConsoleInputW(console_input, records, len(records), ctypes.byref(written))
    except Exception as error:
        raise BridgeError("STOP_UNCONFIRMED", "Escape 入队结果未知，禁止自动重试。", uncertain=True, eventsWritten=written.value, eventsExpected=2, inputPartiallyQueued=written.value > 0) from error
    if not success or written.value != 2:
        raise BridgeError("STOP_UNCONFIRMED", "Escape 入队结果不完整或未知，禁止自动重试。", uncertain=True, eventsWritten=written.value, eventsExpected=2, inputPartiallyQueued=written.value > 0, winError=ctypes.get_last_error())
    return {"eventsWritten": written.value, "stopScanCode": scan}


def answer_question(win, handle, console_input, console_output, request, approved):
    def verify():
        check_identity(win, handle, request["expectedExe"], request["expectedCreatedAt"])
        check_console(win, request["pid"], approved)
    def writable():
        verify()
        editor_policy(request, ("idle", "waiting"))
        if editor_queue_count(win, console_input): raise BridgeError("QUESTION_INPUT_PENDING", "原控制台仍有待处理按键，未追加答题输入。")
    def read_status():
        # After Enter, only observe. A changing registry file or different
        # bound session supplies no evidence that this answer was delivered.
        try:
            return editor_policy(request, ("idle", "waiting", "busy"))
        except BridgeError:
            return None
    def capture(): return capture_screen(win, console_output, 1024, 256)
    def key(virtual_key, character):
        writable()
        scan = win.map_virtual_key(virtual_key)
        records = input_records(character)
        for record in records:
            record.event.key.virtual_key = virtual_key
            record.event.key.scan = scan
        written = DWORD()
        if not win.api.WriteConsoleInputW(console_input, records, 2, ctypes.byref(written)) or written.value != 2:
            raise BridgeError("QUESTION_INPUT_UNCONFIRMED", "答题按键入队情况未知，不会重复输入。", uncertain=True, eventsWritten=written.value)
    def type_text(text):
        writable()
        queued = queue_input(win, handle, console_input, request["pid"], request["expectedExe"], request["expectedCreatedAt"], approved, text, False)
        return queued["eventsWritten"]
    try:
        if request["operation"] == "submit-question-review":
            return _question_layout.run_review(request["review"], capture, key, verify, read_status=read_status)
        return _question_layout.run(request["question"], request["answers"], capture, key, type_text, verify,
                                    step=request["operation"] == "answer-screen-question", read_status=read_status)
    except _question_layout.QuestionError as failure:
        raise BridgeError(failure.code, str(failure), uncertain=failure.uncertain) from failure


def confirm_effort(win, handle, console_input, console_output, request, approved):
    def check():
        check_identity(win, handle, request["expectedExe"], request["expectedCreatedAt"])
        check_console(win, request["pid"], approved)
        editor_policy(request, ("idle", "waiting"))
        if editor_queue_count(win, console_input): raise BridgeError("EFFORT_INPUT_PENDING", "原终端仍有待处理按键，未追加强度确认。")
        return _effort_layout.confirmation(capture_screen(win, console_output, 1024, 256), request["level"])
    observed = check()
    if not observed: raise BridgeError("EFFORT_CONFIRMATION_MISMATCH", "当前不是所选强度的缓存确认，未按回车。")
    navigated = 0
    if observed["selected"] == "no":
        records = input_records("\0")
        for record in records:
            record.event.key.virtual_key = 0x26
            record.event.key.scan = win.map_virtual_key(0x26)
        written = DWORD()
        if not win.api.WriteConsoleInputW(console_input, records, 2, ctypes.byref(written)) or written.value != 2:
            raise BridgeError("EFFORT_CONFIRMATION_UNKNOWN", "强度选项移动结果未知，未继续确认。", uncertain=True)
        navigated = 2
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            time.sleep(0.05)
            check_identity(win, handle, request["expectedExe"], request["expectedCreatedAt"]); check_console(win, request["pid"], approved)
            if editor_queue_count(win, console_input): continue
            observed = check()
            if observed and observed["selected"] == "yes": break
        else: raise BridgeError("EFFORT_CONFIRMATION_UNKNOWN", "尚未观察到所选强度的确认项，未继续按键。", uncertain=True)
    if not (check() or {}).get("selected") == "yes": raise BridgeError("EFFORT_CONFIRMATION_MISMATCH", "强度确认焦点已变化，未按回车。", uncertain=navigated > 0)
    result = queue_input(win, handle, console_input, request["pid"], request["expectedExe"], request["expectedCreatedAt"], approved, "", True)
    result["eventsWritten"] += navigated
    return result


def execute(request):
    operation, pid, expected_exe, created, approved, text, submit = validate_request(request)
    win = Win32()
    handle = win.open_process(pid)
    console_input = None
    console_output = None
    attached = False
    try:
        actual = check_identity(win, handle, expected_exe, created)
        # Identity-only query returns before any console operation. The finally
        # block only closes this process handle because attached remains false.
        if operation == "identify":
            return {"ok": True, "code": "IDENTIFY_OK", "reason": "已核对指定进程身份；未附着控制台或写入输入。", "pid": pid, "exe": actual["exe"], "createdAt": actual["createdAt"], "identity": actual}
        # Detach this helper only. No target process is restarted or detached.
        win.api.FreeConsole()
        if not win.api.AttachConsole(pid):
            raise win.failure("ATTACH_FAILED", "无法附着指定目标控制台；没有创建替代会话。")
        attached = True
        check_identity(win, handle, expected_exe, created)
        if operation == "members":
            members = sorted(set(win.console_pids()) - {os.getpid()})
            if pid not in members or not 0 < len(members) <= 128:
                raise BridgeError("CONSOLE_MEMBERS_UNEXPECTED", "指定原进程不在可核对的控制台成员中。")
            check_identity(win, handle, expected_exe, created)
            if members != sorted(set(win.console_pids()) - {os.getpid()}):
                raise BridgeError("CONSOLE_MEMBERS_CHANGED", "只读观察期间控制台成员发生变化。")
            return {"ok": True, "code": "MEMBERS_OBSERVED", "pid": pid, "identity": actual,
                    "consolePids": members, "acknowledged": False}
        members = check_console(win, pid, approved)
        if operation == "probe":
            if request.get("requireEmptyInput"):
                console_output = win.open_console_output()
                assert_empty_claude_input(capture_screen(win, console_output, 1024, 256))
                check_console(win, pid, approved)
                check_identity(win, handle, expected_exe, created)
            return {"ok": True, "code": "PROBE_OK", "reason": "已核对指定目标及控制台成员，未写入输入。", "pid": pid, "identity": actual, "consolePids": members, "emptyInputVerified": bool(request.get("requireEmptyInput"))}
        if operation == "screen":
            console_output = win.open_console_output()
            check_console(win, pid, approved)
            check_identity(win, handle, expected_exe, created)
            screen = capture_screen(win, console_output)
            check_console(win, pid, approved)
            check_identity(win, handle, expected_exe, created)
            return {"ok": True, "code": "SCREEN_CAPTURED", "reason": "已读取指定控制台当前可见文字；不是像素截图。", "pid": pid, "identity": actual, "consolePids": members, "screen": screen, "acknowledged": False}
        if operation == "question-inspect":
            console_output = win.open_console_output()
            observed = _question_layout.inspect(capture_screen(win, console_output, 1024, 256), request["question"])
            check_console(win, pid, approved); check_identity(win, handle, expected_exe, created)
            return {"ok": True, "code": "QUESTION_STATUS", "pid": pid, "identity": actual, "consolePids": members,
                    "questionReady": observed is not None, "activeQuestionId": observed.get("questionId") if observed else None, "acknowledged": False}
        if operation == "question-discover":
            # Read-only: the visible wizard as text, with no card to compare to.
            console_output = win.open_console_output()
            found = _question_layout.discover(capture_screen(win, console_output, 1024, 256))
            check_console(win, pid, approved); check_identity(win, handle, expected_exe, created)
            wizard = None if found is None else {key: found[key] for key in ("phase", "header", "question", "multiSelect", "options", "entries", "tabs") if key in found}
            return {"ok": True, "code": "QUESTION_DISCOVERED", "pid": pid, "identity": actual, "consolePids": members,
                    "wizard": wizard, "acknowledged": False}
        console_input = win.open_console_input()
        if operation in ("answer-screen-question", "submit-question-review"):
            console_output = win.open_console_output()
            result = answer_question(win, handle, console_input, console_output, request, approved)
            return {"ok": True, "code": "QUESTION_STEP_SUBMITTED" if operation == "answer-screen-question" else "QUESTION_REVIEW_SUBMITTED",
                    "pid": pid, "identity": actual, "consolePids": members, "acknowledged": False, **result}
        if operation == "effort-confirm":
            console_output = win.open_console_output()
            result = confirm_effort(win, handle, console_input, console_output, request, approved)
            return {"ok": True, "code": "EFFORT_CONFIRM_QUEUED", "pid": pid, "identity": actual, "consolePids": members, "acknowledged": False, **result}
        if operation == "answer-question":
            console_output = win.open_console_output()
            result = answer_question(win, handle, console_input, console_output, request, approved)
            return {"ok": True, "code": "QUESTION_ANSWER_SUBMITTED", "pid": pid, "identity": actual, "consolePids": members, "acknowledged": False, **result}
        if operation == "project-trust":
            console_output = win.open_console_output()
            result = inspect_project_trust(win, handle, console_input, console_output, request, approved)
            return {"ok": True, "pid": pid, "identity": actual, "consolePids": members, **result}
        if operation == "check-editor":
            console_output = win.open_console_output()
            editor_events = check_editor(win, handle, console_input, console_output, request, approved)
            return {"ok": True, "code": "EDITOR_READY", "pid": pid, "identity": actual, "consolePids": members, "acknowledged": False, "editorEventsWritten": editor_events}
        if operation == "stop":
            if request.get("requireUsagePanel"):
                console_output = win.open_console_output()
            queued = queue_stop(win, handle, console_input, pid, expected_exe, created, approved, console_output)
            return {"ok": True, "code": "STOP_QUEUED", "reason": "一个 Escape 已写入指定控制台队列；尚未确认目标停止。", "pid": pid, "identity": actual, "consolePids": members, **queued, "acknowledged": False}
        if request.get("requireEmptyInput"):
            console_output = win.open_console_output()
            # Use complete rows for the guard, independent of the bounded
            # public screen snapshot. Text outside column 240 must not be lost.
            if request.get("editorContext"):
                check_editor(win, handle, console_input, console_output, request, approved)
            else:
                assert_empty_claude_input(capture_screen(win, console_output, 1024, 256))
            check_console(win, pid, approved)
            check_identity(win, handle, expected_exe, created)
        def busy_write_guard():
            editor_policy(request, ("idle", "busy"))
            if not _busy_layout.has_editor(capture_screen(win, console_output, 1024, 256, True)):
                raise BridgeError("EDITOR_CHECK_UNKNOWN", "原 Claude 已离开输入框，未继续写入文字或回车。")
        queued = queue_input(win, handle, console_input, pid, expected_exe, created, approved, text, submit,
                             busy_write_guard if request.get("allowBusyInput") is True else None)
        return {"ok": True, "code": "INPUT_QUEUED", "reason": "输入已写入指定控制台队列；尚未确认目标程序处理。", "pid": pid, "identity": actual, "consolePids": members, "characters": len(text), "utf16Units": len(text.encode('utf-16-le')) // 2, **queued, "acknowledged": False}
    finally:
        if console_input:
            win.api.CloseHandle(console_input)
        if console_output:
            win.api.CloseHandle(console_output)
        if attached:
            win.api.FreeConsole()
        win.api.CloseHandle(handle)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise BridgeError("INVALID_JSON", "JSON 请求不得包含重复字段。")
        result[key] = value
    return result


def write_all(fd, payload, writer=None):
    """Write one bounded response to the inherited pipe, never to a console.

    Every successful call must make progress, so even one-byte partial writes
    have a finite call count. A broken pipe/zero write stops immediately; the
    native operation is never executed again to recover a response.
    """
    view = memoryview(payload)
    if len(view) > MAX_OUTPUT_BYTES:
        raise OSError("helper response exceeds output bound")
    write = os.write if writer is None else writer
    offset = 0
    while offset < len(view):
        count = write(fd, view[offset:])
        if type(count) is not int or count <= 0 or count > len(view) - offset:
            raise BrokenPipeError("helper output pipe made no valid progress")
        offset += count
    return offset


def main():
    # Preserve the inherited output pipe before AttachConsole changes std handles.
    output_fd = os.dup(sys.stdout.fileno())
    result = None
    output_failed = False
    try:
        raw = sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1)
        if len(raw) > MAX_REQUEST_BYTES:
            raise BridgeError("REQUEST_TOO_LARGE", "请求超过大小限制。")
        request = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
        result = execute(request)
    except BridgeError as error:
        result = {"ok": False, "code": error.code, "reason": error.reason, **error.details}
    except (ValueError, UnicodeError):
        result = {"ok": False, "code": "INVALID_JSON", "reason": "请求不是有效的单行 UTF-8 JSON。"}
    except Exception:
        result = {"ok": False, "code": "HELPER_ERROR", "reason": "helper 无法确认操作结果；禁止自动重试。", "uncertain": True}
    finally:
        try:
            if result is not None:
                write_all(output_fd, (json.dumps(result, ensure_ascii=True) + "\n").encode("ascii"))
        except (OSError, ValueError, TypeError):
            # Do not append a second JSON frame, disclose screen text on stderr,
            # or replay the already completed input/read operation.
            output_failed = True
        finally:
            try:
                os.close(output_fd)
            except OSError:
                output_failed = True
    if output_failed:
        return 3
    return 0 if result and result.get("ok") else 2


if __name__ == "__main__":
    raise SystemExit(main())
