"""Synthetic Win32 clipboard. No system clipboard or real window is opened."""

import ctypes
import importlib.util
import sys


spec = importlib.util.spec_from_file_location("link", sys.argv[1])
link = importlib.util.module_from_spec(spec)
spec.loader.exec_module(link)
if not hasattr(ctypes, "set_last_error"):
    ctypes.set_last_error = lambda value: None
    ctypes.get_last_error = lambda: 0

ORIGINAL = {13: 31, 16: 32, 1: 33, 7: 34}
THREAD = "11111111-1111-4111-8111-111111111111"


class Win:
    def __init__(self, formats=None):
        self.formats = dict(ORIGINAL if formats is None else formats)
        self.clones = {}
        self.open = False
        self.owner_pid = 41
        self.seq = 9
        self.generated = ctypes.create_unicode_buffer("codex://threads/" + THREAD)
        self.restores = 0
        self.decoded_handles = []
    def OpenClipboard(self, hwnd): assert not self.open; self.open = True; return 1
    def CloseClipboard(self): assert self.open; self.open = False; return 1
    def GetClipboardSequenceNumber(self): return self.seq
    def EnumClipboardFormats(self, previous):
        keys = [0, *self.formats, 0]
        return keys[keys.index(previous) + 1]
    def GetClipboardFormatNameW(self, fmt, name, size): name.value = "Unknown private format"
    def GetClipboardData(self, fmt): return self.formats.get(fmt)
    def GlobalSize(self, handle): return ctypes.sizeof(self.generated) if handle == 77 else 256
    def OleDuplicateData(self, handle, fmt, flags):
        assert self.open and flags == 2
        self.clones[handle + 100] = handle
        return handle + 100
    def GlobalLock(self, handle):
        self.decoded_handles.append(handle)
        assert handle == 77, "original clipboard content must never be decoded"
        return ctypes.addressof(self.generated)
    def GlobalUnlock(self, handle): pass
    def GetClipboardOwner(self): return 100
    def GetWindowThreadProcessId(self, hwnd, output): output._obj.value = self.owner_pid
    def EmptyClipboard(self): assert self.open; self.restores += 1; self.formats = {}; return 1
    def SetClipboardData(self, fmt, handle): self.formats[fmt] = self.clones.pop(handle); return handle
    def GlobalFree(self, handle): self.clones.pop(handle)
    def DestroyWindow(self, hwnd): pass
    def copy(self): self.formats = {13: 77}; self.seq += 1


def clipboard(win):
    c = link.Clipboard.__new__(link.Clipboard)
    c.user = c.kernel = c.gdi = c.ole = win
    c.window = 87; c.handles = []
    return c


w = Win(); c = clipboard(w)
seq = c.capture(); assert not w.decoded_handles
w.copy(); assert c.read_link_and_restore(seq, 41, THREAD, lambda: False) == THREAD
assert w.formats == ORIGINAL and list(w.formats) == list(ORIGINAL) and w.restores == 1
c.close(); assert not w.clones and w.decoded_handles == [77]

w = Win(); c = clipboard(w); seq = c.capture()
w.copy(); w.owner_pid = 99
try: c.read_link_and_restore(seq, 41, THREAD, lambda: False); raise AssertionError("overwrote a concurrent copy")
except link.ChatLinkError as e: assert e.code == "UI_STOP_CLIPBOARD_CHANGED"
c.close(); assert not w.clones and not w.decoded_handles and w.restores == 0 and w.formats == {13: 77}

w = Win({13: 31, 0xc001: 89}); c = clipboard(w)
try: c.capture(); raise AssertionError("accepted an opaque custom format")
except link.ChatLinkError as e: assert e.code == "UI_STOP_CLIPBOARD_FORMAT"
c.close(); assert not w.clones and w.formats == {13: 31, 0xc001: 89} and not w.decoded_handles

w = Win(); c = clipboard(w); seq = c.capture(); w.copy()
w.generated = ctypes.create_unicode_buffer("codex://threads/new")
try: c.read_link_and_restore(seq, 41, THREAD, lambda: False); raise AssertionError("overwrote unrelated clipboard text")
except link.ChatLinkError as e: assert e.code == "UI_STOP_LINK_UNAVAILABLE"
c.close(); assert not w.clones and not w.restores

w = Win(); c = clipboard(w); seq = c.capture(); w.copy()
w.generated = ctypes.create_unicode_buffer("codex://threads/22222222-2222-4222-8222-222222222222")
try: c.read_link_and_restore(seq, 41, THREAD, lambda: True); raise AssertionError("overwrote a different chat copied by the user")
except link.ChatLinkError as e: assert e.code == "UI_STOP_CLIPBOARD_CHANGED"
c.close(); assert not w.clones and not w.restores

# The answer path can use Codex's normal Copy command when the old format
# is opaque. Classification must finish before requesting even the text part.
unsupported = dict(ORIGINAL)
unsupported[0xc001] = 89
w = Win(unsupported); c = clipboard(w)
def forbidden(*args): raise AssertionError("accessed the old clipboard payload")
w.GetClipboardData = forbidden
seq, restore = c.capture_for_link(replace_unsupported=True)
assert not restore and seq == w.seq and not w.clones and w.formats == unsupported
del w.GetClipboardData
w.copy()
def native_text(value):
    return ctypes.create_string_buffer((value + "\0").encode("utf-16-le"))
w.generated = native_text("codex://threads/" + THREAD)
confirmed, observed = c.read_copied_link(seq, 41, THREAD, lambda: False, restore=False, guard_input=True)
assert confirmed == THREAD and observed == w.seq and w.restores == 0 and w.formats == {13:77}

# Reusing the same UUID is insufficient when a later keyboard/focus change
# or another clipboard owner is observed, even for ordinarily savable data.
for owner_pid, input_changed, wrong_link, expected_code in [
    (500, False, False, "UI_STOP_CLIPBOARD_CHANGED"),
    (41, True, False, "UI_STOP_CLIPBOARD_CHANGED"),
    (41, False, True, "UI_STOP_LINK_UNAVAILABLE"),
]:
    w.copy()
    w.owner_pid = owner_pid
    w.generated = native_text("codex://threads/" + ("22222222-2222-4222-8222-222222222222" if wrong_link else THREAD))
    try:
        c.read_copied_link(w.seq - 1, 41, THREAD, lambda: input_changed, restore=True, guard_input=True)
        raise AssertionError("accepted an unverified copy")
    except link.ChatLinkError as exc: assert exc.code == expected_code
    assert w.formats == {13:77} and not w.restores
try:
    c.capture_for_link(expected_sequence=observed)
    raise AssertionError("accepted a clipboard changed between proofs")
except link.ChatLinkError as exc: assert exc.code == "UI_STOP_CLIPBOARD_CHANGED"
c.close()


class Recoverable(Win):
    def SetClipboardData(self, fmt, handle):
        if fmt == 7 and not hasattr(self, "failed"):
            self.failed = True
            return 0
        return super().SetClipboardData(fmt, handle)

w = Recoverable(); c = clipboard(w); seq = c.capture(); w.copy()
assert c.read_link_and_restore(seq, 41, THREAD, lambda: False) == THREAD and w.formats == ORIGINAL and w.failed
c.close(); assert not w.clones
