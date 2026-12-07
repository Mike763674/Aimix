"""Verify the desktop's Copy deeplink command without reading the old clipboard."""

import ctypes
import time
import uuid


class ChatLinkError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


PTR = ctypes.c_void_p
UINT = ctypes.c_uint32
GDI_BITMAP = 2
UNICODE_TEXT = 13
# HGLOBAL-backed standard formats and common registered interchange formats.
# Anything with unknown ownership or a delayed/custom storage contract is
# left untouched. No old text, images, file paths or private objects are read.
MEMORY_FORMATS = {1, 7, 8, 13, 15, 16, 17}
REGISTERED_FORMATS = {"HTML Format", "Rich Text Format", "PNG", "JFIF", "Preferred DropEffect"}


class Clipboard:
    def __init__(self):
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.ole = ctypes.WinDLL("ole32", use_last_error=True)
        self.gdi = ctypes.WinDLL("gdi32", use_last_error=True)
        for lib, name, args, result in [
            (self.user, "GetClipboardSequenceNumber", [], UINT), (self.user, "GetClipboardOwner", [], PTR),
            (self.user, "OpenClipboard", [PTR], ctypes.c_int), (self.user, "CloseClipboard", [], ctypes.c_int),
            (self.user, "GetClipboardData", [UINT], PTR), (self.user, "SetClipboardData", [UINT, PTR], PTR),
            (self.user, "EnumClipboardFormats", [UINT], UINT), (self.user, "EmptyClipboard", [], ctypes.c_int),
            (self.user, "GetClipboardFormatNameW", [UINT, ctypes.c_wchar_p, ctypes.c_int], ctypes.c_int),
            (self.user, "GetWindowThreadProcessId", [PTR, ctypes.POINTER(UINT)], UINT),
            (self.kernel, "GlobalSize", [PTR], ctypes.c_size_t), (self.kernel, "GlobalLock", [PTR], PTR),
            (self.kernel, "GlobalUnlock", [PTR], ctypes.c_int), (self.kernel, "GlobalFree", [PTR], PTR),
            (self.ole, "OleDuplicateData", [PTR, ctypes.c_ushort, UINT], PTR), (self.gdi, "DeleteObject", [PTR], ctypes.c_int),
            (self.gdi, "GetObjectW", [PTR, ctypes.c_int, PTR], ctypes.c_int),
            (self.user, "CreateWindowExW", [UINT, ctypes.c_wchar_p, ctypes.c_wchar_p, UINT,
              ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, PTR, PTR, PTR, PTR], PTR),
            (self.user, "DestroyWindow", [PTR], ctypes.c_int),
        ]:
            method = getattr(lib, name); method.argtypes = args; method.restype = result
        # Message-only window used as the owner when restoring the original
        # formats. Do not claim the desktop's HWND as the clipboard owner.
        self.window = self.user.CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, PTR(-3), None, None, None)
        if not self.window: raise ChatLinkError("UI_STOP_CLIPBOARD_UNAVAILABLE")
        self.handles = []

    def open(self):
        for _ in range(20):
            if self.user.OpenClipboard(self.window): return
            time.sleep(0.01)
        raise ChatLinkError("UI_STOP_CLIPBOARD_BUSY")

    def capture(self):
        sequence, _ = self.capture_for_link()
        return sequence

    def capture_for_link(self, *, replace_unsupported=False, expected_sequence=None):
        self.open()
        try:
            if expected_sequence is not None and self.user.GetClipboardSequenceNumber() != expected_sequence:
                raise ChatLinkError("UI_STOP_CLIPBOARD_CHANGED")
            fmt = 0
            formats = []
            while True:
                ctypes.set_last_error(0)
                fmt = self.user.EnumClipboardFormats(fmt)
                if not fmt:
                    if ctypes.get_last_error(): raise ChatLinkError("UI_STOP_CLIPBOARD_UNAVAILABLE")
                    break
                if fmt not in MEMORY_FORMATS and fmt != GDI_BITMAP:
                    name = ctypes.create_unicode_buffer(128)
                    self.user.GetClipboardFormatNameW(fmt, name, len(name))
                    if name.value not in REGISTERED_FORMATS:
                        if replace_unsupported:
                            # The answer flow may leave Codex's new link in the
                            # clipboard. Do not request any of the old payloads.
                            return self.user.GetClipboardSequenceNumber(), False
                        raise ChatLinkError("UI_STOP_CLIPBOARD_FORMAT")
                if len(formats) >= 32: raise ChatLinkError("UI_STOP_CLIPBOARD_FORMAT")
                formats.append(fmt)
            total = 0
            for fmt in formats:
                handle = self.user.GetClipboardData(fmt)
                if not handle: raise ChatLinkError("UI_STOP_CLIPBOARD_FORMAT")
                if fmt == GDI_BITMAP:
                    class Bitmap(ctypes.Structure):
                        _fields_ = [("type", ctypes.c_long), ("width", ctypes.c_long), ("height", ctypes.c_long),
                                    ("stride", ctypes.c_long), ("planes", ctypes.c_ushort),
                                    ("bitsPerPixel", ctypes.c_ushort), ("bits", PTR)]
                    bitmap = Bitmap()
                    if self.gdi.GetObjectW(handle, ctypes.sizeof(bitmap), ctypes.byref(bitmap)) != ctypes.sizeof(bitmap):
                        raise ChatLinkError("UI_STOP_CLIPBOARD_FORMAT")
                    size = abs(bitmap.height * bitmap.stride * bitmap.planes)
                else: size = self.kernel.GlobalSize(handle)
                total += size
                if not size or total > 64 * 1024 * 1024: raise ChatLinkError("UI_STOP_CLIPBOARD_FORMAT")
                duplicate = self.ole.OleDuplicateData(handle, fmt, 2)
                if not duplicate: raise ChatLinkError("UI_STOP_CLIPBOARD_FORMAT")
                self.handles.append((fmt, duplicate))
            return self.user.GetClipboardSequenceNumber(), True
        finally: self.user.CloseClipboard()

    def read_link_and_restore(self, before, pid, expected, input_changed):
        link, _ = self.read_copied_link(before, pid, expected, input_changed, restore=True)
        return link

    def read_copied_link(self, before, pid, expected, input_changed, *, restore, guard_input=False):
        # Check ownership and sequence while locked. A new copy from another
        # app belongs to the user and must never be overwritten.
        deadline = time.monotonic() + 1.8
        while self.user.GetClipboardSequenceNumber() == before:
            if time.monotonic() >= deadline:
                raise ChatLinkError("UI_ANSWER_LINK_NOT_COPIED" if guard_input else "UI_STOP_LINK_UNAVAILABLE")
            time.sleep(0.015)
        self.open()
        try:
            owner = UINT()
            self.user.GetWindowThreadProcessId(self.user.GetClipboardOwner(), ctypes.byref(owner))
            sequence = self.user.GetClipboardSequenceNumber()
            if owner.value != pid or sequence == before or (guard_input and input_changed()):
                raise ChatLinkError("UI_STOP_CLIPBOARD_CHANGED")
            try:
                handle = self.user.GetClipboardData(UNICODE_TEXT)
                size = self.kernel.GlobalSize(handle) if handle else 0
                if not 4 <= size <= 1024: raise ChatLinkError("UI_STOP_LINK_UNAVAILABLE")
                pointer = self.kernel.GlobalLock(handle)
                if not pointer: raise ChatLinkError("UI_STOP_LINK_UNAVAILABLE")
            except ChatLinkError:
                self.restore_after_codex_copy(restore, pid, sequence, guard_input and input_changed)
                raise
            prefix = "codex://threads/"
            parsed = ""
            try:
                if guard_input:
                    # Only compare against the exact expected link. Do not
                    # decode unrelated clipboard text into application memory.
                    wanted = (prefix + str(uuid.UUID(expected)) + "\0").encode("utf-16-le")
                    data = (ctypes.c_ubyte * len(wanted)).from_address(pointer) if size >= len(wanted) else None
                    if data is not None and all(data[i] == byte for i, byte in enumerate(wanted)): parsed = expected
                else:
                    text = ctypes.wstring_at(pointer, size // 2).split("\0", 1)[0]
                    try:
                        parsed = str(uuid.UUID(text[len(prefix):])) if text.startswith(prefix) else ""
                    except ValueError: parsed = ""
                    if not parsed or text.lower() != prefix + parsed: raise ChatLinkError("UI_STOP_LINK_UNAVAILABLE")
            finally: self.kernel.GlobalUnlock(handle)
            if guard_input and parsed != expected:
                # Codex copied another conversation's link. That copy is Codex's,
                # not the user's: the saved clipboard is put back before failing.
                self.restore_after_codex_copy(restore, pid, sequence, input_changed)
                raise ChatLinkError("UI_STOP_LINK_UNAVAILABLE")
            if self.user.GetClipboardSequenceNumber() != sequence or (guard_input and input_changed()):
                raise ChatLinkError("UI_STOP_CLIPBOARD_CHANGED")
            if not restore:
                return parsed, sequence
            if parsed != expected and input_changed(): raise ChatLinkError("UI_STOP_CLIPBOARD_CHANGED")
            self.put_back()
            return parsed, self.user.GetClipboardSequenceNumber()
        finally: self.user.CloseClipboard()

    def put_back(self):
        if not self.user.EmptyClipboard(): raise ChatLinkError("UI_STOP_CLIPBOARD_RESTORE_FAILED")
        # Preserve other formats even if one transfer temporarily fails.
        # Windows takes ownership only when SetClipboardData succeeds.
        for _ in range(2):
            for index, (fmt, saved) in enumerate(self.handles):
                if saved and self.user.SetClipboardData(fmt, saved): self.handles[index] = (fmt, None)
            if all(not handle for _, handle in self.handles): break
        if any(handle for _, handle in self.handles): raise ChatLinkError("UI_STOP_CLIPBOARD_RESTORE_FAILED")

    def restore_after_codex_copy(self, restore, pid, sequence, input_changed=None):
        # Called with the clipboard open, only for a copy Codex itself just
        # made. A newer copy by any other program, or a changed input, is kept.
        if not restore or not self.handles: return
        owner = UINT()
        self.user.GetWindowThreadProcessId(self.user.GetClipboardOwner(), ctypes.byref(owner))
        if owner.value != pid or self.user.GetClipboardSequenceNumber() != sequence: return
        if input_changed and input_changed(): return
        try: self.put_back()
        except ChatLinkError: pass

    def close(self):
        for fmt, handle in self.handles:
            if handle: (self.gdi.DeleteObject if fmt == GDI_BITMAP else self.kernel.GlobalFree)(handle)
        self.user.DestroyWindow(self.window)
