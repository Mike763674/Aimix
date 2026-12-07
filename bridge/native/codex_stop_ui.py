"""Invoke the original visible Stop button for a verified desktop chat."""

import ctypes
import importlib.util
import json
from pathlib import Path
import sys
import time


def sibling(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ui = sibling("codex_create_ui")
clip = sibling("codex_chat_link")
base = ui.base


class Desktop(ui.WindowsDesktop):
    def __init__(self, binding, timeout):
        super().__init__(binding, timeout)
        self.app_pipe = None

    def verify(self):
        identity = super().verify()
        if self.app_pipe and self.win.pipe_server_pid(self.app_pipe) != self.binding["pid"]:
            ui.fail("PIPE_IDENTITY_MISMATCH")
        return identity

    def probe(self):
        self.app_pipe = self.win.open_pipe(self.binding["appToolsPipePath"])
        # Chromium may be populating the accessibility tree on first use.
        for attempt in range(4):
            try:
                return super().probe()
            except ui.CreateError as error:
                if error.code != "CREATE_WINDOW_UNCONFIRMED" or attempt == 3: raise
                if self.com: self.com.close(); self.com = None
                time.sleep(0.15)

    def close(self):
        try:
            if self.app_pipe: self.win.close(self.app_pipe)
        finally: super().close()

    def foreground(self):
        self.verify()
        if self.user.GetForegroundWindow() != self.hwnd:
            self.user.SetForegroundWindow(self.hwnd)
        if self.user.GetForegroundWindow() != self.hwnd:
            ui.fail("UI_STOP_WINDOW_NOT_FOREGROUND")

    def copy_deeplink(self, clipboard, sequence):
        # Codex's registered Windows "Copy deeplink" action is Ctrl+Alt+L.
        class Key(ctypes.Structure):
            _fields_ = [("key", ctypes.c_ushort), ("scan", ctypes.c_ushort), ("flags", ui.UINT),
                        ("time", ui.UINT), ("extra", ctypes.c_size_t)]
        class Payload(ctypes.Union):
            _fields_ = [("keyboard", Key), ("mouse_space", ctypes.c_byte * (32 if ctypes.sizeof(ui.PTR) == 8 else 24))]
        class Input(ctypes.Structure):
            _fields_ = [("type", ui.UINT), ("payload", Payload)]
        self.user.GetAsyncKeyState.argtypes = [ctypes.c_int]
        self.user.GetAsyncKeyState.restype = ctypes.c_int16
        if any(self.user.GetAsyncKeyState(k) & 0x8000 for k in (0x10, 0x11, 0x12, 0x4c, 0x5b, 0x5c)):
            ui.fail("UI_STOP_KEYBOARD_BUSY")
        events = (Input * 6)()
        for event, (key, flags) in zip(events, [(17, 0), (18, 0), (76, 0), (76, 2), (18, 2), (17, 2)]):
            event.type = 1
            event.payload.keyboard.key = key
            event.payload.keyboard.flags = flags
        self.verify()
        if self.user.GetForegroundWindow() != self.hwnd: ui.fail("UI_STOP_WINDOW_NOT_FOREGROUND")
        if clipboard.user.GetClipboardSequenceNumber() != sequence: ui.fail("UI_STOP_CLIPBOARD_CHANGED")
        self.user.SendInput.argtypes = [ui.UINT, ctypes.POINTER(Input), ctypes.c_int]
        if self.user.SendInput(6, events, ctypes.sizeof(Input)) != 6: ui.fail("UI_STOP_LINK_UNAVAILABLE")

    def selected_chat(self, expected):
        clipboard = clip.Clipboard()
        try:
            before = clipboard.capture()
            self.copy_deeplink(clipboard, before)
            stamp = self.input_stamp()
            return clipboard.read_link_and_restore(before, self.binding["pid"], expected, lambda: self.input_stamp() != stamp)
        finally: clipboard.close()

    def button(self):
        self.verify()
        if self.user.GetForegroundWindow() != self.hwnd or not self.user.IsWindowEnabled(self.hwnd):
            ui.fail("UI_STOP_WINDOW_CHANGED")
        root = self.com.out(self.com.uia, 6, (ui.PTR,), (self.hwnd,))
        docs = [d for d in self.com.find(root, 50030, 40) if (self.com.property(d, 30045) or "").startswith("app://-/")]
        if len(docs) != 1 or any(self.com.visible(e) for e in self.com.find(docs[0], 50032, 20)):
            ui.fail("UI_STOP_WINDOW_CHANGED")
        buttons = self.com.find(docs[0], 50000)
        permissions = [b for b in buttons if self.com.visible(b) and self.com.name(b) in ("Change permissions", "更改权限")]
        if len(permissions) != 1: ui.fail("UI_STOP_COMPOSER_UNAVAILABLE")
        _, _, _, actions = ui.find_composer(self.com, permissions[0])
        stops = [b for b, name in actions if name in ("Stop", "停止") and self.com.enabled(b)]
        if len(stops) != 1: ui.fail("UI_STOP_BUTTON_UNAVAILABLE")
        return stops[0]

    def invoke(self, pattern):
        self.com.call(pattern, 3)

    def input_stamp(self):
        class LastInput(ctypes.Structure):
            _fields_ = [("size", ui.UINT), ("tick", ui.UINT)]
        stamp = LastInput(ctypes.sizeof(LastInput), 0)
        self.user.GetLastInputInfo.argtypes = [ctypes.POINTER(LastInput)]
        if not self.user.GetLastInputInfo(ctypes.byref(stamp)): ui.fail("UI_STOP_WINDOW_CHANGED")
        return stamp.tick

    def verify_focus(self, stamp):
        if self.input_stamp() != stamp or self.user.GetForegroundWindow() != self.hwnd:
            ui.fail("UI_STOP_WINDOW_CHANGED")


def close_desktop(desktop):
    if desktop is not None:
        try: desktop.close()
        except Exception:
            # The short-lived helper is exiting. A COM/handle release error
            # cannot turn a completed or uncertain click into permission to retry.
            pass


def run(request, commit, desktop=None):
    attempted = False
    try:
        operation, binding, _ = base.validate_request(request)
        if operation != "stop": ui.fail("INVALID_UI_STOP_REQUEST")
        desktop = desktop or Desktop(binding, 16000)
        desktop.probe()
        desktop.foreground()
        first = desktop.button()
        if desktop.selected_chat(request["threadId"]) != request["threadId"]: ui.fail("UI_STOP_THREAD_CHANGED")
        if not commit(): ui.fail("CODEX_STATE_CHANGED")
        if desktop.selected_chat(request["threadId"]) != request["threadId"]: ui.fail("UI_STOP_THREAD_CHANGED")
        stamp = desktop.input_stamp()
        current = desktop.button()
        if not desktop.com.same_element(first, current): ui.fail("UI_STOP_BUTTON_CHANGED")
        pattern = desktop.com.pattern(current, 10000)
        identity = desktop.verify()
        desktop.verify_focus(stamp)
        attempted = True
        desktop.invoke(pattern)
        return {"ok": True, "code": "CODEX_UI_STOP_INVOKED", "uncertain": False, "stopAttempted": True,
                "identity": identity, "threadId": request["threadId"], "requestedTurnId": request["expectedTurnId"]}
    except Exception as failure:
        return {"ok": False, "code": "TURN_INTERRUPT_UNKNOWN" if attempted else getattr(failure, "code", "UI_STOP_FAILED"),
                "stopAttempted": attempted, "uncertain": attempted}
    finally:
        close_desktop(desktop)


def commit():
    print('{"ready":true}', flush=True)
    return sys.stdin.buffer.readline(256).strip() == b'{"commit":true}'


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.readline(16385)
        if len(raw) > 16384: raise ValueError()
        request = json.loads(raw.decode("utf-8"))
    except Exception:
        result = {"ok": False, "code": "INVALID_UI_STOP_REQUEST", "stopAttempted": False, "uncertain": False}
    else:
        result = run(request, commit)
    print(json.dumps(result, ensure_ascii=True), flush=True)
    sys.exit(0 if result["ok"] else 2)
