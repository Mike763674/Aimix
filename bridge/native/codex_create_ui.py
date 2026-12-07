"""User-initiated Codex creation through the original desktop composer.

Uses built-in Windows UI Automation COM/Win32 only. No SDK/model process,
permission-setting request, approval click, clipboard write, or delegated tool.
The caller reserves its durable request before invoking this bounded helper.
"""
import ctypes
import hashlib
import importlib.util
import json
import ntpath
import os
from pathlib import Path
import re
import sys
import time
import uuid

_win32_spec = importlib.util.spec_from_file_location("aimix_win32_common", Path(__file__).with_name("win32_common.py"))
win32 = importlib.util.module_from_spec(_win32_spec)
_win32_spec.loader.exec_module(win32)

spec = importlib.util.spec_from_file_location("aimix_codex_pipe", Path(__file__).with_name("codex_pipe_bridge.py"))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
MODES = {"full-access", "default", "read-only"}
ATTACHMENT_BUTTON_NAMES = ("Add files and more", "添加文件和更多", "添加文件等内容")
ENVIRONMENT_BUTTON_NAMES = ("Work in", "工作位置", "位置")
LOCAL_ENVIRONMENT_LABELS = ("This computer", "Local", "本机", "此电脑", "本地", "此计算机")
PROJECT_CHANGE_PREFIXES = ("Change project: ", "更改项目：", "更改项目: ", "切换项目：", "切换项目: ")


class CreateError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def fail(code): raise CreateError(code)
def digest(text): return hashlib.sha256(text.encode("utf-8")).hexdigest()
def same_path(a, b): return ntpath.normcase(ntpath.normpath(a)) == ntpath.normcase(ntpath.normpath(b))
def clean(value, maximum):
    return isinstance(value, str) and 0 < len(value) <= maximum and all(ord(char) >= 32 for char in value)


def validate_request(request):
    if not isinstance(request, dict) or set(request) - {"operation", "binding", "requestId", "prompt", "expectedPromptHash", "project", "expectedPermission", "timeoutMs"}:
        fail("INVALID_CREATE_REQUEST")
    operation = request.get("operation")
    if operation not in ("probe", "create"): fail("INVALID_CREATE_REQUEST")
    _, binding, _ = base.validate_request({"operation": "identify", "binding": request.get("binding")})
    if not binding.get("createdAt"): fail("INVALID_CREATE_REQUEST")
    timeout = request.get("timeoutMs", 7500 if operation == "probe" else 44500)
    if type(timeout) is not int or not 500 <= timeout <= 59500: fail("INVALID_CREATE_REQUEST")
    if operation == "probe":
        if set(request) - {"operation", "binding", "timeoutMs"}: fail("INVALID_CREATE_REQUEST")
        return binding, timeout
    text = request.get("prompt")
    if not isinstance(text, str) or not text.strip() or len(text.encode("utf-16-le")) // 2 > 4000 or any(ord(c) < 32 and c not in "\t\n\r" or ord(c) == 127 for c in text):
        fail("INVALID_CREATE_REQUEST")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", request.get("requestId", "")) or request.get("expectedPermission") not in MODES or request.get("expectedPromptHash") != digest(text) or "project" not in request:
        fail("INVALID_CREATE_REQUEST")
    project = request["project"]
    if project is not None:
        if not isinstance(project, dict) or set(project) != {"id", "name", "path"} or not clean(project.get("id"), 512) or not clean(project.get("name"), 160) or not clean(project.get("path"), 32760) or not re.match(r"^[A-Za-z]:[\\/]", project["path"]) or ".." in re.split(r"[\\/]", project["path"]):
            fail("INVALID_CREATE_REQUEST")
    return binding, timeout


def assert_composer(state, request, text=None, model=None):
    if state.get("mode") != "codex" or not state.get("newPage") or state.get("dialogOpen") or not state.get("editorReadable"):
        fail("CREATE_COMPOSER_UNCONFIRMED")
    if state.get("attachmentsPresent"):
        fail("CREATE_EXISTING_ATTACHMENTS")
    if state.get("permissionMode") != request["expectedPermission"]:
        fail("CREATE_PERMISSION_MISMATCH")
    if not state.get("modelSelection") or model is not None and state["modelSelection"] != model:
        fail("CREATE_MODEL_UNCONFIRMED")
    if state.get("executionEnvironment") != "local":
        fail("CREATE_ENVIRONMENT_UNCONFIRMED")
    project = request["project"]
    observed = state.get("project")
    if project is None:
        if not state.get("projectSelectionKnown") or observed is not None or not state.get("projectlessVisible"):
            fail("CREATE_PROJECTLESS_UNCONFIRMED")
    elif not isinstance(observed, dict) or observed.get("id") != project["id"] or observed.get("name") != project["name"] or not same_path(observed.get("path", ""), project["path"]) or not state.get("projectLabelMatches"):
        fail("CREATE_PROJECT_MISMATCH")
    current = state.get("editorText")
    if not isinstance(current, str): fail("CREATE_COMPOSER_UNCONFIRMED")
    if text is None:
        if current != "": fail("CREATE_EXISTING_DRAFT")
    elif current != text:
        fail("CREATE_PROMPT_MISMATCH")
    if text is not None and (not state.get("sendEnabled") or not state.get("sendInvokable")):
        fail("CREATE_SEND_UNAVAILABLE")


def run_request(request, adapter=None):
    attempted = False
    submitted = False
    target = adapter
    try:
        binding, timeout = validate_request(request)
        target = target or WindowsDesktop(binding, timeout)
        identity = target.verify()
        target.probe()
        if request["operation"] == "probe":
            return {"ok": True, "code": "CODEX_UI_CREATE_READY", "identity": identity, "available": True, "submitted": False, "uncertain": False}
        before = target.snapshot()
        if before.get("dialogOpen"): fail("CREATE_DIALOG_OPEN")
        if before.get("attachmentsPresent"): fail("CREATE_EXISTING_ATTACHMENTS")
        if not before.get("editorReadable") or before.get("editorText") != "": fail("CREATE_EXISTING_DRAFT")
        # Use the actions in the bound window. Shell protocol activation can
        # open another desktop instance with different settings.
        if request["project"] is None: target.new_standalone()
        else: target.new_project(request["project"])
        state = target.wait_new_composer(request)
        assert_composer(state, request)
        target.verify()
        model = state["modelSelection"]
        empty = target.snapshot()
        assert_composer(empty, request, model=model)
        target.fill_prompt(request["prompt"])
        target.wait_prompt(request["prompt"])
        # Fresh readback immediately before the only irreversible Send click.
        state = target.snapshot()
        assert_composer(state, request, request["prompt"], model)
        if digest(state["editorText"]) != request["expectedPromptHash"]: fail("CREATE_PROMPT_MISMATCH")
        target.verify()
        attempted = True
        target.invoke_send()
        submitted = True
        identity = target.verify()
        return {"ok": True, "code": "CODEX_UI_CREATE_SUBMITTED", "identity": identity, "submitted": True, "uncertain": False,
                "expectedPromptHash": request["expectedPromptHash"],
                "executionEnvironment": "local",
                "modelSelection": model,
                "permission": {"mode": request["expectedPermission"], "source": "codex-desktop-composer", "verified": True},
                "project": None if request["project"] is None else {**request["project"], "verified": True},
                "projectlessVerified": request["project"] is None}
    except (CreateError, base.PipeError) as error:
        return {"ok": False, "code": error.code, "submitted": submitted, "uncertain": attempted}
    except Exception:
        return {"ok": False, "code": "CREATE_UI_UNCONFIRMED" if attempted else "CREATE_UI_UNAVAILABLE", "submitted": submitted, "uncertain": attempted}
    finally:
        if target is not None:
            try: target.close()
            except Exception: pass


# Interface slots are from the shipped Windows SDK UIAutomationClient.h, not
# generated application internals. The code needs no third-party Python module.
HRESULT = ctypes.c_int32
UINT = ctypes.c_uint32
PTR = ctypes.c_void_p
CALL = getattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE)


class Guid(ctypes.Structure):
    _fields_ = [("a", UINT), ("b", ctypes.c_uint16), ("c", ctypes.c_uint16), ("d", ctypes.c_ubyte * 8)]
    @classmethod
    def parse(cls, value): return cls.from_buffer_copy(uuid.UUID(value).bytes_le)


class VariantData(ctypes.Union):
    _fields_ = [("number", ctypes.c_int32), ("boolean", ctypes.c_int16), ("pointer", PTR), ("record", PTR * 2)]


class Variant(ctypes.Structure):
    _fields_ = [("vt", ctypes.c_uint16), ("reserved", ctypes.c_uint16 * 3), ("value", VariantData)]


class Com:
    def __init__(self):
        self.ole = ctypes.WinDLL("ole32", use_last_error=True)
        self.auto = ctypes.WinDLL("oleaut32", use_last_error=True)
        self.owned = []
        self.ole.CoInitializeEx.argtypes = [PTR, UINT]
        self.ole.CoInitializeEx.restype = HRESULT
        result = self.ole.CoInitializeEx(None, 0)
        if result < 0: fail("CREATE_UIA_UNAVAILABLE")
        self.ole.CoCreateInstance.argtypes = [ctypes.POINTER(Guid), PTR, UINT, ctypes.POINTER(Guid), ctypes.POINTER(PTR)]
        self.ole.CoCreateInstance.restype = HRESULT
        self.auto.SysFreeString.argtypes = [PTR]
        self.auto.VariantClear.argtypes = [ctypes.POINTER(Variant)]
        self.uia = self.create("ff48dba4-60ef-4201-aa87-54103eef594e", "30cbe57d-d9d0-452a-ab13-7ac5ac4825ee")
        self.walker = self.out(self.uia, 14)
        self.core_count = len(self.owned)

    def own(self, pointer):
        if not pointer.value: fail("CREATE_UIA_UNAVAILABLE")
        if len(self.owned) >= 20000:
            self.release(pointer)
            fail("CREATE_UIA_LIMIT")
        self.owned.append(pointer)
        return pointer

    def create(self, class_id, interface_id, context=1):
        pointer = PTR()
        result = self.ole.CoCreateInstance(ctypes.byref(Guid.parse(class_id)), None, context, ctypes.byref(Guid.parse(interface_id)), ctypes.byref(pointer))
        if result < 0: fail("CREATE_UIA_UNAVAILABLE")
        return self.own(pointer)

    def call(self, pointer, index, types=(), args=()):
        table = ctypes.cast(pointer, ctypes.POINTER(ctypes.POINTER(PTR))).contents
        function = CALL(HRESULT, PTR, *types)(table[index])
        result = function(pointer, *args)
        if result < 0: fail("CREATE_UIA_CALL_FAILED")

    def set_value(self, pattern, text):
        # IUIAutomationValuePattern::SetValue takes a BSTR (win32_common.allocated_bstr).
        try:
            with win32.allocated_bstr(text) as value:
                self.call(pattern, 3, (PTR,), (value,))
        except MemoryError:
            fail("CREATE_UIA_CALL_FAILED")

    def out(self, pointer, index, types=(), args=()):
        value = PTR()
        self.call(pointer, index, (*types, ctypes.POINTER(PTR)), (*args, ctypes.byref(value)))
        return self.own(value)

    def number(self, pointer, index):
        value = ctypes.c_int32()
        self.call(pointer, index, (ctypes.POINTER(ctypes.c_int32),), (ctypes.byref(value),))
        return value.value

    def string(self, pointer, index):
        value = PTR()
        self.call(pointer, index, (ctypes.POINTER(PTR),), (ctypes.byref(value),))
        try: return ctypes.wstring_at(value) if value.value else ""
        finally:
            if value.value: self.auto.SysFreeString(value)

    def property(self, element, property_id):
        value = Variant()
        self.call(element, 10, (ctypes.c_int32, ctypes.POINTER(Variant)), (property_id, ctypes.byref(value)))
        try:
            if value.vt == 8: return ctypes.wstring_at(value.value.pointer) if value.value.pointer else ""
            if value.vt == 11: return value.value.boolean != 0
            if value.vt == 3: return value.value.number
            return None
        finally: self.auto.VariantClear(ctypes.byref(value))

    def find(self, element, control_type, limit=1000):
        value = Variant(); value.vt = 3; value.value.number = control_type
        condition = self.out(self.uia, 23, (ctypes.c_int32, Variant), (30003, value))
        array = self.out(element, 6, (ctypes.c_int32, PTR), (4, condition))
        count = self.number(array, 3)
        if not 0 <= count <= limit: fail("CREATE_UIA_LIMIT")
        return [self.out(array, 4, (ctypes.c_int32,), (index,)) for index in range(count)]

    def name(self, element): return self.string(element, 23)
    def visible(self, element): return not self.number(element, 38)
    def enabled(self, element): return bool(self.number(element, 28))
    def parent(self, element): return self.out(self.walker, 3, (PTR,), (element,))
    def pattern(self, element, pattern_id): return self.out(element, 16, (ctypes.c_int32,), (pattern_id,))

    def text(self, element):
        # ValuePattern reports the editable value, independently of its label or
        # placeholder. A missing readable value refuses automated submission.
        pattern = self.pattern(element, 10002)
        if self.number(pattern, 5): fail("CREATE_EDITOR_READ_ONLY")
        raw = self.string(pattern, 4)
        # Chromium exposes ProseMirror's decorative placeholder as ValuePattern
        # text. Establish emptiness from the raw accessibility hierarchy, never
        # from a whitelist of suggested/placeholder text.
        if "ProseMirror" not in self.string(element, 30).split(): return raw
        walker = self.out(self.uia, 16)
        texts = self.find(element, 50020, 100)
        placeholder = False
        content = []
        trailing_break = False
        for child in texts:
            classes = self.string(child, 30).split()
            if "ProseMirror-trailingBreak" in classes:
                trailing_break = True
                continue
            current = child
            decorative = False
            for _ in range(12):
                if self.same_element(current, element): break
                if "placeholder" in self.string(current, 30).split():
                    decorative = True; placeholder = True; break
                current = self.out(walker, 3, (PTR,), (current,))
            if not decorative: content.append(self.name(child))
        if placeholder and not content:
            return ""
        # A synthetic trailingBreak contributes one accessibility newline, not
        # one typed character. Preserve any additional user-entered newlines.
        if trailing_break and raw.endswith("\n"): return raw[:-1]
        return raw

    def same_element(self, first, second):
        result = ctypes.c_int32()
        self.call(self.uia, 3, (PTR, PTR, ctypes.POINTER(ctypes.c_int32)), (first, second, ctypes.byref(result)))
        return bool(result.value)

    def document_text(self, element):
        pattern = self.pattern(element, 10014)
        text_range = self.out(pattern, 7)
        value = PTR()
        self.call(text_range, 12, (ctypes.c_int32, ctypes.POINTER(PTR)), (10001, ctypes.byref(value)))
        try: return ctypes.wstring_at(value) if value.value else ""
        finally:
            if value.value: self.auto.SysFreeString(value)

    def release(self, pointer):
        table = ctypes.cast(pointer, ctypes.POINTER(ctypes.POINTER(PTR))).contents
        CALL(ctypes.c_uint32, PTR)(table[2])(pointer)

    def release_since(self, count):
        for pointer in reversed(self.owned[count:]):
            try:
                self.release(pointer)
            except Exception: pass
        del self.owned[count:]

    def reset_snapshot(self):
        # UIA/walker live for this helper. Every element/pattern/condition read
        # after them belongs to one snapshot and must not accumulate while a
        # new page or its project/permission selection is settling.
        self.release_since(self.core_count)

    def close(self):
        self.release_since(0)
        self.ole.CoUninitialize()


def desktop_project(value):
    if not isinstance(value, dict): fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    # New Codex stores per-window-owner selection independently of the legacy
    # top-level value. Only the current owner is authoritative; a missing or
    # malformed owner selection never falls back to another window/account.
    key = "selected-project"
    if "electron-renderer-content-owner" in value:
        owner = value["electron-renderer-content-owner"]
        if not isinstance(owner, str) or not re.fullmatch(r"[0-9a-f]{64}", owner): fail("CREATE_PROJECT_STATE_UNAVAILABLE")
        key = "electron-owner-value:selected-project:" + owner
    if key not in value: fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    selection = value[key]
    if selection is None: return None
    if not isinstance(selection, dict) or selection.get("type") != "local": fail("CREATE_PROJECT_MISMATCH")
    selected_id = selection.get("projectId")
    projects = value.get("local-projects")
    if not clean(selected_id, 512) or not isinstance(projects, dict): fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    project = projects.get(selected_id)
    if not isinstance(project, dict) or project.get("id") != selected_id or not clean(project.get("name"), 160) or not isinstance(project.get("rootPaths"), list) or len(project["rootPaths"]) != 1:
        fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    path = project["rootPaths"][0]
    if not clean(path, 32760) or not re.match(r"^[A-Za-z]:[\\/]", path) or ".." in re.split(r"[\\/]", path): fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    return {"id": selected_id, "name": project["name"], "path": path}


def read_desktop_project():
    file = Path.home() / ".codex" / ".codex-global-state.json"
    if file.is_symlink() or not file.is_file(): fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    before = file.stat()
    if before.st_nlink != 1 or before.st_size > 16 * 1024 * 1024: fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    # Shared with delete: Codex may atomically replace this file at any time.
    with win32.open_shared_read(file, "r", encoding="utf-8") as stream:
        opened = os.fstat(stream.fileno())
        value = json.load(stream)
        finished = os.fstat(stream.fileno())
    after = file.stat()
    identity = lambda stat: (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)
    if file.is_symlink() or after.st_nlink != 1 or not identity(before) == identity(opened) == identity(finished) == identity(after):
        fail("CREATE_PROJECT_STATE_UNAVAILABLE")
    return desktop_project(value)


def find_composer(com, permission):
    frame = permission
    for _ in range(16):
        frame = com.parent(frame)
        editors = [e for e in com.find(frame, 50004, 40) if com.visible(e) and com.enabled(e)]
        actions = [(b, com.name(b)) for b in com.find(frame, 50000, 150) if com.visible(b)]
        sends = [b for b, name in actions if name in ("Send", "发送")]
        stops = [b for b, name in actions if name in ("Stop", "停止")]
        if len(editors) == 1 and len(sends) <= 1 and len(stops) <= 1 and any(name in ATTACHMENT_BUTTON_NAMES for _, name in actions):
            return frame, editors[0], sends[0] if sends else None, actions
    fail("CREATE_COMPOSER_UNCONFIRMED")


def composer_environment(com, actions):
    environments = [button for button, name in actions if name in ENVIRONMENT_BUTTON_NAMES]
    labels = [com.name(element).strip() for button in environments for element in com.find(button, 50020, 30)]
    # A local project is not proof of local execution. Require the current
    # location control's exact local label and reject competing cloud/worktree
    # evidence both inside that control and elsewhere in this composer.
    forbidden = any("worktree" in name.lower() or "cloud" in name.lower() or "工作树" in name or "云端" in name
                    for name in labels + [name for _, name in actions])
    local = len(environments) == 1 and any(label in LOCAL_ENVIRONMENT_LABELS for label in labels) and not forbidden
    return ("local" if local else "unknown"), bool(environments)


def project_label_matches(names, project):
    return project is not None and any(prefix + project["name"] in names for prefix in PROJECT_CHANGE_PREFIXES)

def composer_model(names):
    # Include the selected effort when the desktop puts it in the button name.
    choices = [name for name in names if name in ("Auto", "自动") or
               re.fullmatch(r"(?:GPT[- ]\d|o\d)[\w .+()/-]{0,90}", name, re.IGNORECASE)]
    return choices[0] if len(choices) == 1 else None


def plan_confirmation_source(com, document, buttons):
    names = {name for _, name in buttons}
    if not (names.intersection(("Switch mode, current mode: Codex", "切换模式，当前模式：Codex"))
            and names.intersection(("Chat actions", "聊天操作")) and names.intersection(("Plan", "计划"))
            and names.intersection(("Download plan", "下载套餐", "下载计划"))):
        return None
    if any(com.visible(item) for item in com.find(document, 50032, 20)):
        fail("CREATE_DIALOG_OPEN")
    editors = [item for item in com.find(document, 50004, 80) if com.visible(item)]
    if len(editors) != 1 or not com.enabled(editors[0]) or com.name(editors[0]) not in (
            "No, and tell ChatGPT what to do differently", "否，并告诉 ChatGPT 应该如何做得不同"):
        return None
    editor = editors[0]
    # Require the Plan confirmation form itself. Transcript text and buttons
    # elsewhere on the page do not establish the purpose of this input.
    group = editor
    for _ in range(6):
        group = com.parent(group)
        if com.same_element(group, document):
            break
        radios = [item for item in com.find(group, 50013, 20) if com.visible(item)]
        if len(radios) != 1 or com.name(radios[0]) not in ("Yes, implement this plan", "是，实施此计划"):
            continue
        headings = [com.name(item) for item in com.find(group, 50020, 40) if com.visible(item)]
        actions = [com.name(item) for item in com.find(group, 50000, 24) if com.visible(item)]
        if sum(label in ("Implement this plan?", "实施此计划？") for label in headings) != 1 or not (
                set(actions).intersection(("Dismiss", "忽略")) and set(actions).intersection(("Skip", "跳过"))):
            continue
        # The native form initially highlights its first radio while the action
        # remains Skip. It is never invoked here. A pending submission or actual
        # feedback text still prevents navigation.
        if set(actions).intersection(("Send", "Submit", "Continue", "发送", "提交", "继续")):
            fail("CREATE_EXISTING_DRAFT")
        # This snapshot is only used to leave an empty source page. It can
        # never pass assert_composer on the destination or provide a Send action.
        return {"mode": "codex", "newPage": False, "dialogOpen": False, "editorReadable": True,
                "editorText": com.text(editor), "attachmentsPresent": bool(com.find(editor, 50006, 50))}
    return None


class WindowsDesktop:
    def __init__(self, binding, timeout):
        self.binding = binding
        self.deadline = time.monotonic() + timeout / 1000
        self.win = base.Win32()
        self.process = self.win.open_process(binding["pid"])
        self.com = None
        self.hwnd = None
        self.send = None
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.user.IsWindow.argtypes = [PTR]; self.user.IsWindow.restype = ctypes.c_int
        self.user.IsWindowVisible.argtypes = [PTR]; self.user.IsWindowVisible.restype = ctypes.c_int
        self.user.IsWindowEnabled.argtypes = [PTR]; self.user.IsWindowEnabled.restype = ctypes.c_int
        self.user.GetWindowThreadProcessId.argtypes = [PTR, ctypes.POINTER(UINT)]
        self.user.GetForegroundWindow.restype = PTR
        self.user.SetForegroundWindow.argtypes = [PTR]

    def verify(self):
        if time.monotonic() >= self.deadline: fail("CREATE_CONTROL_TIMEOUT")
        actual = self.win.identity(self.process)
        if actual.get("createdAt") != self.binding["createdAt"] or not same_path(actual.get("exe", ""), self.binding["executable"]):
            fail("IDENTITY_MISMATCH")
        if self.hwnd is not None:
            pid = UINT()
            if not self.user.IsWindow(self.hwnd): fail("CREATE_WINDOW_CHANGED")
            self.user.GetWindowThreadProcessId(self.hwnd, ctypes.byref(pid))
            if pid.value != self.binding["pid"]: fail("CREATE_WINDOW_CHANGED")
        return {"pid": self.binding["pid"], **actual}

    def probe(self):
        self.verify()
        self.com = Com()
        windows = []
        callback_type = CALL(ctypes.c_int, PTR, PTR)
        def collect(hwnd, _):
            pid = UINT(); self.user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value == self.binding["pid"] and self.user.IsWindowVisible(hwnd): windows.append(hwnd)
            return 1
        callback = callback_type(collect)
        self.user.EnumWindows.argtypes = [callback_type, PTR]
        self.user.EnumWindows(callback, None)
        candidates = []
        for hwnd in windows:
            try:
                root = self.com.out(self.com.uia, 6, (PTR,), (hwnd,))
                docs = [d for d in self.com.find(root, 50030, 40) if (self.com.property(d, 30045) or "").startswith("app://-/")]
                if len(docs) == 1: candidates.append((hwnd, docs[0]))
            except CreateError: continue
        if len(candidates) != 1: fail("CREATE_WINDOW_UNCONFIRMED")
        self.hwnd, _ = candidates[0]

    def new_project(self, project):
        name = project["name"]
        labels = (f"在 {name} 中开始新聊天", f"Start new chat in {name}", f"Start a new chat in {name}")
        rows = [b for b in self.com.find(self.document, 50000) if self.com.name(b) == name]
        actions = [child for row in rows for child in self.com.find(row, 50000, 30)
                   if self.com.name(child) in labels and self.com.enabled(child)]
        if len(actions) != 1: fail("CREATE_PROJECT_ACTION_UNAVAILABLE")
        self.verify()
        self.com.call(self.com.pattern(actions[0], 10000), 3)

    def fill_prompt(self, text):
        self.verify()
        if not self.com.visible(self.editor) or not self.com.enabled(self.editor) or self.com.text(self.editor) != "":
            fail("CREATE_EXISTING_DRAFT")
        self.com.set_value(self.com.pattern(self.editor, 10002), text)

    def new_standalone(self):
        self.verify()
        if not self.user.SetForegroundWindow(self.hwnd) and self.user.GetForegroundWindow() != self.hwnd:
            fail("CREATE_WINDOW_NOT_FOREGROUND")
        # This is the original registered New standalone chat command, not a
        # text submission or a permission shortcut. No clipboard is used.
        class Keyboard(ctypes.Structure):
            _fields_ = [("key", ctypes.c_uint16), ("scan", ctypes.c_uint16), ("flags", UINT), ("time", UINT), ("extra", ctypes.c_size_t)]
        class InputValue(ctypes.Union):
            _fields_ = [("keyboard", Keyboard), ("padding", ctypes.c_ubyte * 32)]
        class Input(ctypes.Structure):
            _fields_ = [("type", UINT), ("value", InputValue)]
        self.user.GetAsyncKeyState.argtypes = [ctypes.c_int]; self.user.GetAsyncKeyState.restype = ctypes.c_int16
        if any(self.user.GetAsyncKeyState(key) & 0x8000 for key in (0x10, 0x11, 0x12, 0x5B, 0x5C)):
            fail("CREATE_KEYBOARD_BUSY")
        events = (Input * 6)()
        for index, (key, up) in enumerate(((0x11, False), (0x12, False), (0x4F, False), (0x4F, True), (0x12, True), (0x11, True))):
            events[index].type = 1; events[index].value.keyboard.key = key; events[index].value.keyboard.flags = 2 if up else 0
        self.verify()
        if self.user.GetForegroundWindow() != self.hwnd: fail("CREATE_WINDOW_NOT_FOREGROUND")
        self.user.SendInput.argtypes = [UINT, ctypes.POINTER(Input), ctypes.c_int]; self.user.SendInput.restype = UINT
        if self.user.SendInput(6, events, ctypes.sizeof(Input)) != 6: fail("CREATE_PROJECTLESS_UNCONFIRMED")

    def snapshot(self):
        # Chromium can replace an element between enumeration and a property
        # read (including on the old streaming page). Re-enumerate a bounded
        # number of times. This loop contains no navigation or input actions.
        for attempt in range(4):
            try: return self.read_snapshot()
            except CreateError as error:
                if error.code != "CREATE_UIA_CALL_FAILED" or attempt == 3: raise
                time.sleep(.08)

    def read_snapshot(self):
        self.verify()
        # Clear all aliases before releasing the prior snapshot, including on
        # an exception. invoke_send can only use a newly verified snapshot.
        self.send = self.editor = self.document = None
        self.com.reset_snapshot()
        if not self.user.IsWindowEnabled(self.hwnd): fail("CREATE_DIALOG_OPEN")
        root = self.com.out(self.com.uia, 6, (PTR,), (self.hwnd,))
        docs = [d for d in self.com.find(root, 50030, 40) if (self.com.property(d, 30045) or "").startswith("app://-/")]
        if len(docs) != 1: fail("CREATE_WINDOW_UNCONFIRMED")
        document = docs[0]
        self.document = document
        buttons = [(b, self.com.name(b)) for b in self.com.find(document, 50000) if self.com.visible(b)]
        permissions = [b for b, name in buttons if name in ("Change permissions", "更改权限")]
        if not permissions:
            source = plan_confirmation_source(self.com, document, buttons)
            if source is not None:
                return source
        if len(permissions) != 1: fail("CREATE_PERMISSION_UNCONFIRMED")
        permission = permissions[0]
        mode_names = {"full access": "full-access", "完全访问": "full-access", "完全访问权限": "full-access",
                      "default permissions": "default", "默认权限": "default", "read only": "read-only", "read-only": "read-only", "只读": "read-only"}
        labels = [self.com.name(e).strip().lower() for e in self.com.find(permission, 50020, 30)]
        modes = {mode_names[name] for name in labels if name in mode_names}
        if len(modes) != 1: fail("CREATE_PERMISSION_UNCONFIRMED")
        frame, editor, send, actions = find_composer(self.com, permission)
        self.editor = editor
        self.frame_button_names = [name for _, name in actions]
        text = self.com.text(editor)
        if len(text) > 10000: fail("CREATE_EXISTING_DRAFT")
        project = read_desktop_project()
        names = [name for _, name in buttons]
        projectless = any(name in ("Choose project", "No project", "选择项目", "无项目") for name in names)
        project_label = project_label_matches(names, project)
        environment, location_present = composer_environment(self.com, actions)
        is_new = location_present and not any(name in ("Chat actions", "聊天操作") for name in names)
        codex_mode = any(name in ("Switch mode, current mode: Codex", "切换模式，当前模式：Codex") for name in names)
        dialogs = [e for e in self.com.find(document, 50032, 20) if self.com.visible(e)]
        attachments = bool(self.com.find(editor, 50006, 50)) or any(
            re.match(r"^(?:Remove(?:\s|$)|移除|删除附件)", name, re.IGNORECASE) for _, name in actions)
        if not attachments:
            attachments = any(re.search(r"attachment|file-mention|image-chip|pasted-text", self.com.string(group, 30), re.IGNORECASE)
                              for group in self.com.find(frame, 50026, 500))
        self.send = send
        invokable = False
        if send is not None:
            try: self.com.pattern(send, 10000); invokable = True
            except CreateError: pass
        return {"mode": "codex" if codex_mode else "unknown", "newPage": is_new, "dialogOpen": bool(dialogs), "editorReadable": True,
                "editorText": text, "permissionMode": next(iter(modes)), "modelSelection": composer_model(self.frame_button_names),
                "project": project, "projectSelectionKnown": True,
                "projectlessVisible": projectless, "projectLabelMatches": project_label,
                "executionEnvironment": environment,
                "attachmentsPresent": attachments,
                "sendEnabled": send is not None and self.com.enabled(send), "sendInvokable": invokable}

    def wait_new_composer(self, request):
        self.create_request = request
        last_error = "CREATE_COMPOSER_UNCONFIRMED"
        while True:
            if time.monotonic() >= self.deadline: fail(last_error)
            try:
                state = self.snapshot()
                if state["newPage"]:
                    if state["editorText"] != "": fail("CREATE_EXISTING_DRAFT")
                    assert_composer(state, request)
                    return state
            except CreateError as error:
                if error.code not in ("CREATE_UIA_CALL_FAILED", "CREATE_COMPOSER_UNCONFIRMED", "CREATE_MODEL_UNCONFIRMED", "CREATE_PERMISSION_UNCONFIRMED", "CREATE_PERMISSION_MISMATCH", "CREATE_PROJECT_MISMATCH", "CREATE_PROJECTLESS_UNCONFIRMED", "CREATE_ENVIRONMENT_UNCONFIRMED"): raise
                last_error = error.code
            time.sleep(0.1)

    def wait_prompt(self, text):
        last_error = "CREATE_PROMPT_MISMATCH"
        while True:
            if time.monotonic() >= self.deadline: fail(last_error)
            try:
                state = self.snapshot()
                if state["editorText"] not in ("", text): fail("CREATE_PROMPT_MISMATCH")
                if state["newPage"] and state["editorText"] == text:
                    assert_composer(state, self.create_request, text)
                    return state
            except CreateError as error:
                if error.code not in ("CREATE_UIA_CALL_FAILED", "CREATE_COMPOSER_UNCONFIRMED", "CREATE_MODEL_UNCONFIRMED", "CREATE_PERMISSION_UNCONFIRMED", "CREATE_PERMISSION_MISMATCH", "CREATE_PROJECT_MISMATCH", "CREATE_PROJECTLESS_UNCONFIRMED", "CREATE_ENVIRONMENT_UNCONFIRMED", "CREATE_SEND_UNAVAILABLE"): raise
                last_error = error.code
            time.sleep(0.1)

    def invoke_send(self):
        if self.send is None: fail("CREATE_SEND_UNAVAILABLE")
        self.verify()
        if not self.com.enabled(self.send) or not self.com.visible(self.send): fail("CREATE_SEND_UNAVAILABLE")
        self.com.call(self.com.pattern(self.send, 10000), 3)

    def close(self):
        if self.com is not None: self.com.close()
        self.win.close(self.process)


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.readline(65537)
        if len(raw) > 65536: raise ValueError("large request")
        result = run_request(json.loads(raw.decode("utf-8")))
    except Exception:
        result = {"ok": False, "code": "INVALID_CREATE_REQUEST", "submitted": False, "uncertain": False}
    base.write_all(sys.stdout.fileno(), (json.dumps(result, ensure_ascii=True) + "\n").encode("ascii"))
    sys.exit(0 if result["ok"] else 2)
