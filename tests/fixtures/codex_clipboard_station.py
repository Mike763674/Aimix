"""Real Win32 clipboard round-trip using only an isolated, noninteractive window station."""

import ctypes
from ctypes import wintypes as wt
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import types
import uuid

user = ctypes.WinDLL("user32", use_last_error=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
handle = wt.HANDLE
for lib, name, args, result in [
    (user, "CreateWindowStationW", [wt.LPCWSTR, wt.DWORD, wt.DWORD, handle], handle),
    (user, "OpenWindowStationW", [wt.LPCWSTR, wt.BOOL, wt.DWORD], handle),
    (user, "GetProcessWindowStation", [], handle),
    (user, "SetProcessWindowStation", [handle], wt.BOOL),
    (user, "CreateDesktopW", [wt.LPCWSTR, wt.LPCWSTR, handle, wt.DWORD, wt.DWORD, handle], handle),
    (user, "OpenDesktopW", [wt.LPCWSTR, wt.DWORD, wt.BOOL, wt.DWORD], handle),
    (user, "SetThreadDesktop", [handle], wt.BOOL),
    (user, "GetThreadDesktop", [wt.DWORD], handle),
    (user, "GetUserObjectInformationW", [handle, ctypes.c_int, handle, wt.DWORD, ctypes.POINTER(wt.DWORD)], wt.BOOL),
    (user, "RegisterClipboardFormatW", [wt.LPCWSTR], wt.UINT),
    (kernel, "GetCurrentThreadId", [], wt.DWORD),
    (kernel, "GlobalAlloc", [wt.UINT, ctypes.c_size_t], handle),
]:
    method = getattr(lib, name)
    method.argtypes = args
    method.restype = result


def checked(result):
    if not result:
        raise ctypes.WinError(ctypes.get_last_error())
    return result


def name_of(obj):
    text = ctypes.create_unicode_buffer(256)
    checked(user.GetUserObjectInformationW(checked(obj), 2, text, ctypes.sizeof(text), None))
    return text.value


class IsolatedStation:
    def __init__(self, name=None):
        # Clipboard APIs are strictly forbidden until station AND thread desktop
        # identities have been checked. Neither this nor the peer opens WinSta0.
        if name is None:
            name = "AImixClipboardTest" + uuid.uuid4().hex
            self.created = True
        else:
            self.created = False
        suffix = name.removeprefix("AImixClipboardTest")
        if not name.startswith("AImixClipboardTest") or len(suffix) != 32 or any(c not in "0123456789abcdef" for c in suffix):
            raise RuntimeError("Invalid isolated fixture station")
        self.name = name
        self.desktop_name = name + "Desk"
        access = 0x000F037F  # WINSTA_ALL_ACCESS, scoped to the fixture station
        if self.created:
            self.station = checked(user.CreateWindowStationW(name, 1, access, None))  # CWF_CREATE_ONLY
        else:
            self.station = checked(user.OpenWindowStationW(name, False, access))
        checked(user.SetProcessWindowStation(self.station))
        if self.created:
            self.desktop = checked(user.CreateDesktopW(self.desktop_name, None, None, 0, 0x000F01FF, None))
        else:
            self.desktop = checked(user.OpenDesktopW(self.desktop_name, 0, False, 0x000F01FF))
        checked(user.SetThreadDesktop(self.desktop))
        self.guard()

    def guard(self):
        if name_of(user.GetProcessWindowStation()) != self.name:
            raise RuntimeError("Not attached to the isolated fixture station")
        if name_of(user.GetThreadDesktop(kernel.GetCurrentThreadId())) != self.desktop_name:
            raise RuntimeError("Not attached to the isolated fixture desktop")
        flags = (wt.DWORD * 3)()  # USEROBJECTFLAGS.dwFlags is the final DWORD.
        checked(user.GetUserObjectInformationW(self.station, 1, flags, ctypes.sizeof(flags), None))
        if flags[2] & 1:
            raise RuntimeError("Clipboard fixture station must be noninteractive")


def module_from(path):
    spec = importlib.util.spec_from_file_location("fixture_chat_link", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@contextmanager
def opened(station, clip):
    station.guard()
    clip.open()
    try:
        yield
    finally:
        checked(clip.user.CloseClipboard())


def write_fixture(station, clip, entries):
    with opened(station, clip):
        checked(clip.user.EmptyClipboard())
        for fmt, data in entries:
            allocation = checked(kernel.GlobalAlloc(0x42, len(data)))  # GMEM_MOVEABLE | GMEM_ZEROINIT
            try:
                pointer = checked(clip.kernel.GlobalLock(allocation))
                try:
                    ctypes.memmove(pointer, data, len(data))
                finally:
                    clip.kernel.GlobalUnlock(allocation)
                checked(clip.user.SetClipboardData(fmt, allocation))
                allocation = None  # Windows owns it now.
            finally:
                if allocation:
                    clip.kernel.GlobalFree(allocation)


def snapshot(station, clip):
    entries = []
    with opened(station, clip):
        fmt = 0
        while True:
            ctypes.set_last_error(0)
            fmt = clip.user.EnumClipboardFormats(fmt)
            if not fmt:
                assert ctypes.get_last_error() == 0
                break
            value = checked(clip.user.GetClipboardData(fmt))
            length = checked(clip.kernel.GlobalSize(value))
            assert length <= 2048, "only small synthetic fixture payloads are valid"
            pointer = checked(clip.kernel.GlobalLock(value))
            try:
                entries.append((fmt, ctypes.string_at(pointer, length)))
            finally:
                clip.kernel.GlobalUnlock(value)
    return entries


def format_id(name):
    return checked(user.RegisterClipboardFormatW(name))


def wide(text):
    return (text + "\0").encode("utf-16le")


def expect_code(module, expected, action):
    try:
        action()
    except module.ChatLinkError as error:
        assert error.code == expected
    else:
        raise AssertionError("expected " + expected)


class StubApi:
    """A callable Win32 substitute; the production code can set argtypes/restype."""

    def __init__(self, callback):
        self.callback = callback

    def __call__(self, *args):
        return self.callback(*args)


def exercise_answer_link(station, module_path, module, mixed):
    answer = module_from(Path(module_path).with_name("codex_answer_ui.py"))
    writer = module.Clipboard()
    wanted = str(uuid.uuid4())
    state = {"link": wanted, "copies": 0, "key_down": False, "suppress_copy": False, "private": False}

    def forbidden(*args):
        raise AssertionError("answer path attempted to retrieve original data or restore it")

    def reader():
        clip = module.Clipboard()
        get_data = clip.user.GetClipboardData

        def new_text_only(fmt):
            if state["private"] or fmt != 13:
                forbidden()
            return get_data(fmt)

        clip.user.GetClipboardData = new_text_only
        clip.ole.OleDuplicateData = clip.user.EmptyClipboard = clip.user.SetClipboardData = forbidden
        return clip

    def simulate_key_command(count, _keys, _size):
        assert count == 6
        state["copies"] += 1
        if not state["suppress_copy"]:
            write_fixture(station, writer, [(13, wide("codex://threads/" + state["link"]))])
            state["private"] = False
        return count

    def target():
        # No real foreground HWND, key, focus, SendInput or process lookup is used.
        # The clipboard is genuine, and the writer PID owns the message-only window.
        user_stub = types.SimpleNamespace(
            GetAsyncKeyState=StubApi(lambda key: 0x8000 if key == 0x11 and state["key_down"] else 0),
            GetForegroundWindow=StubApi(lambda: 123), SendInput=StubApi(simulate_key_command))
        shell = types.SimpleNamespace(user=user_stub, hwnd=123, binding={"pid": os.getpid()},
                                      last_link_sequence=None, leave_link=False, verify=lambda: None,
                                      input_stamp=lambda: 99, page=lambda: {"index": 0}, probe=lambda: None, foreground=lambda: None, close=lambda: None)
        shell.copy_deeplink = types.MethodType(answer.stop.Desktop.copy_deeplink, shell)
        shell.selected_chat = types.MethodType(answer.Desktop.selected_chat, shell)
        return shell

    def seed():
        write_fixture(station, writer, mixed)
        state.update(private=True, copies=0, key_down=False, suppress_copy=False, link=wanted)
        return target()

    def check_final_link():
        formats = snapshot(station, writer)
        # Windows also advertises the derived ANSI/OEM representations of CF_UNICODETEXT.
        assert {fmt for fmt, _ in formats}.issubset({1, 7, 13, 16})
        assert next(data for fmt, data in formats if fmt == 13).rstrip(b"\0") == wide("codex://threads/" + wanted).rstrip(b"\0")

    answer.stop.clip = types.SimpleNamespace(Clipboard=reader)
    try:
        shell = seed()
        assert shell.selected_chat(wanted) == wanted and state["copies"] == 1 and shell.leave_link
        first = shell.last_link_sequence
        check_final_link()
        assert shell.selected_chat(wanted) == wanted and state["copies"] == 2
        assert shell.last_link_sequence != first
        check_final_link()
        state["suppress_copy"] = True
        expect_code(module, "UI_ANSWER_LINK_NOT_COPIED", lambda: shell.selected_chat(wanted))
        check_final_link()

        shell = seed()
        state["key_down"] = True
        before = snapshot(station, writer)
        sequence = writer.user.GetClipboardSequenceNumber()
        try:
            shell.selected_chat(wanted)
        except answer.stop.ui.CreateError as exc:
            assert exc.code == "UI_STOP_KEYBOARD_BUSY"
        else:
            raise AssertionError("answer check accepted an occupied keyboard")
        assert state["copies"] == 0 and sequence == writer.user.GetClipboardSequenceNumber()
        assert snapshot(station, writer) == before

        shell = seed()
        state["link"] = str(uuid.uuid4())
        request = {"operation": "answer", "binding": {"pid": 100 if os.getpid() != 100 else 101,
                   "createdAt": "133777123456789012", "executable": r"C:\Fixture\Codex.exe",
                   "appToolsPipePath": r"\\.\pipe\codex-app-tools-" + str(uuid.uuid4())},
                   "threadId": wanted, "expectedTurnId": str(uuid.uuid4()), "callerThreadId": str(uuid.uuid4()),
                   "kind": "blocking", "questionRequestId": "codex-question-" + "a" * 40,
                   "expectedSourceItemId": "fixture-call", "expectedQuestions": [{"id": "fixture", "question": "Fixture?",
                   "options": [{"label": "One"}]}], "answers": {"fixture": ["One"]}}
        result = answer.run(request, forbidden, shell)
        assert result.get("code") in {"UI_ANSWER_THREAD_CHANGED", "UI_STOP_LINK_UNAVAILABLE"}
        assert result.get("submitted") is False and result.get("uncertain") is False

        shell = seed()
        assert shell.selected_chat(wanted) == wanted
        with peer_writer(module_path, station):
            competing = snapshot(station, writer)
            try:
                shell.selected_chat(wanted)
            except answer.stop.ui.CreateError as exc:
                assert exc.code == "UI_STOP_CLIPBOARD_CHANGED"
            else:
                raise AssertionError("answer check replaced a later copy")
            assert state["copies"] == 1 and snapshot(station, writer) == competing
    finally:
        writer.close()


@contextmanager
def peer_writer(module_path, station):
    command = [sys.executable, "-I", "-B", str(Path(__file__).resolve()), module_path, station.name]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                          creationflags=subprocess.CREATE_NO_WINDOW) as peer:
        try:
            assert peer.stdout.readline().strip() == "READY"
            yield
        finally:
            if peer.poll() is None:
                peer.stdin.close()
            assert peer.wait(5) == 0


def run(module_path):
    station = IsolatedStation()
    module = module_from(module_path)
    # Call the real selected_chat method with a stub in place of its desktop
    # driver. No real desktop object or SendInput method is instantiated.
    stop = module_from(Path(module_path).with_name("codex_stop_ui.py"))
    # Each fixture handle is destroyed before leaving this dedicated process.
    # Station and desktop handles are released on process exit; never switch back.
    clip = module.Clipboard()
    try:
        original = [(format_id("HTML Format"), b"<b>synthetic text</b>\0"), (13, wide("fixture text")),
                    (16, (0x0409).to_bytes(4, "little")), (1, b"fixture text\0"), (7, b"fixture text\0")]
        provenance = [(format_id("Chromium internal source RFH token"), b"INVALID FIXTURE; NOT A BROWSER TOKEN!"),
                      (format_id("Chromium internal source URL"), b"invalid fixture bytes; no URL")]
        mixed = original[:2] + provenance + original[2:]
        write_fixture(station, clip, mixed)
        before = snapshot(station, clip)
        assert [fmt for fmt, _ in before] == [fmt for fmt, _ in mixed]
        seq = clip.user.GetClipboardSequenceNumber()

        # No payload may be decoded. Refuse before requesting either private
        # handle, mutating the clipboard or dispatching the Copy deeplink key.
        def forbidden(*args):
            raise AssertionError("Attempt to access the private format or write before refusing it")

        get_data = clip.user.GetClipboardData
        private_formats = {fmt for fmt, _ in provenance}

        def checked_get(fmt):
            if fmt in private_formats:
                forbidden()
            return get_data(fmt)

        clip.user.GetClipboardData = checked_get
        original_lock = clip.kernel.GlobalLock
        original_empty = clip.user.EmptyClipboard
        original_set = clip.user.SetClipboardData
        clip.kernel.GlobalLock = clip.user.EmptyClipboard = clip.user.SetClipboardData = forbidden
        original_close = clip.close
        clip.close = lambda: None  # selected_chat's finally; fixture still needs the HWND to compare bytes
        never_type = types.SimpleNamespace(copy_deeplink=forbidden)
        stop.clip = types.SimpleNamespace(Clipboard=lambda: clip)
        try:
            expect_code(module, "UI_STOP_CLIPBOARD_FORMAT", lambda: stop.Desktop.selected_chat(never_type, str(uuid.uuid4())))
            assert clip.user.GetClipboardSequenceNumber() == seq
        finally:
            clip.close = original_close
            clip.user.GetClipboardData = get_data
            clip.kernel.GlobalLock = original_lock
            clip.user.EmptyClipboard = original_empty
            clip.user.SetClipboardData = original_set
        assert snapshot(station, clip) == before
    finally:
        clip.close()

    clip = module.Clipboard()
    try:
        write_fixture(station, clip, original)
        before = snapshot(station, clip)
        assert [fmt for fmt, _ in before] == [fmt for fmt, _ in original]
        assert all(actual.startswith(supplied) for (_, actual), (_, supplied) in zip(before, original))
        station.guard()
        seq = clip.capture()
        fixture_thread = str(uuid.uuid4())
        write_fixture(station, clip, [(13, wide("codex://threads/" + fixture_thread))])
        assert clip.read_link_and_restore(seq, os.getpid(), fixture_thread, lambda: False) == fixture_thread
        assert snapshot(station, clip) == before, "format order and every byte must survive"
    finally:
        clip.close()

    # An answer whose copy command produced another conversation's link fails,
    # and the saved clipboard is put back instead of being left replaced.
    clip = module.Clipboard()
    try:
        write_fixture(station, clip, original)
        before = snapshot(station, clip)
        seq = clip.capture()
        write_fixture(station, clip, [(13, wide("codex://threads/" + str(uuid.uuid4())))])
        expect_code(module, "UI_STOP_LINK_UNAVAILABLE",
                    lambda: clip.read_copied_link(seq, os.getpid(), str(uuid.uuid4()), lambda: False, restore=True, guard_input=True))
        assert snapshot(station, clip) == before, "a mismatched Codex link must not replace the user's clipboard"
    finally:
        clip.close()

    clip = module.Clipboard()
    try:
        unknown = format_id("AImix test unknown format")
        write_fixture(station, clip, [(13, wide("decline case")), (unknown, b"owned only by the test fixture")])
        before = snapshot(station, clip)
        seq = clip.user.GetClipboardSequenceNumber()
        expect_code(module, "UI_STOP_CLIPBOARD_FORMAT", clip.capture)
        assert snapshot(station, clip) == before and clip.user.GetClipboardSequenceNumber() == seq
    finally:
        clip.close()

    clip = module.Clipboard()
    try:
        write_fixture(station, clip, original)
        seq = clip.capture()
        with peer_writer(module_path, station):
            competing = snapshot(station, clip)
            assert any(fmt == 13 and value.startswith(wide("peer fixture text")) for fmt, value in competing)
            expect_code(module, "UI_STOP_CLIPBOARD_CHANGED",
                        lambda: clip.read_link_and_restore(seq, os.getpid(), fixture_thread, lambda: False))
            assert snapshot(station, clip) == competing, "the competing writer's contents must survive"
    finally:
        clip.close()
    exercise_answer_link(station, module_path, module, mixed)
    print(json.dumps({"refusedFormatsPreserved": len(mixed), "refusedSequenceUnchanged": True,
                      "restoredFormats": len(original), "bytesAndOrderMatch": True,
                      "unknownFormatPreserved": True, "competingWriterPreserved": True,
                      "answerReplacedOnlyWithFreshLinks": True, "answerGuardCases": 3}))


def write_as_peer(module_path, station_name):
    station = IsolatedStation(station_name)
    clip = module_from(module_path).Clipboard()
    try:
        write_fixture(station, clip, [(13, wide("peer fixture text"))])
        print("READY", flush=True)
        sys.stdin.readline()  # Keep the different owner PID and HWND alive.
    finally:
        clip.close()


if __name__ == "__main__":
    if len(sys.argv) == 3:
        write_as_peer(sys.argv[1], sys.argv[2])
    else:
        assert len(sys.argv) == 2
        run(sys.argv[1])
