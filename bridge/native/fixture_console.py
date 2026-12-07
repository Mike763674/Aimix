"""Hidden, disposable fake console. Records input; never executes it."""

import argparse
import ctypes
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time
import unicodedata
import uuid

from console_bridge import DWORD, Coord, InputRecord, KEY_EVENT, VK_ESCAPE, VK_RETURN, Win32


WORKSPACE = Path(__file__).resolve().parents[2]
FIXTURE_ROOT = WORKSPACE / "tests" / ".tmp"
EDITOR_PLACEHOLDER = 'Try "refactor <filepath>"'


def checked_directory(value):
    directory = Path(value).resolve()
    root = FIXTURE_ROOT.resolve()
    if directory == root or root not in directory.parents or not directory.is_dir():
        raise ValueError("Fixture directory must already exist inside tests/.tmp/.")
    return directory


def write_json(path, value):
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=True), encoding="utf-8")
    # On Windows a reader that has the target open (a test, the bridge) makes the
    # replace fail for that instant; retry like any atomic writer instead of dying.
    deadline = time.monotonic() + 2
    while True:
        try:
            os.replace(temporary, path)
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.01)


def write_fixture_screen(win, claude_prompt=False):
    """Write a fixed marker to this disposable fixture's own new console."""
    output = win.api.CreateFileW("CONOUT$", 0x40000000, 1 | 2, None, 3, 0, None)
    if not output or output == ctypes.c_void_p(-1).value:
        raise win.failure("FIXTURE_OUTPUT_FAILED", "无法打开假控制台输出。")
    try:
        writer = win.api.WriteConsoleW
        writer.argtypes = [ctypes.c_void_p, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p]
        writer.restype = ctypes.c_int32
        text = "Fixture console snapshot 中文 😀\r\n"
        if claude_prompt:
            text += "───────────────\r\n>\u00a0\r\n───────────────\r\n"
        encoded = text.encode("utf-16-le")
        units = (ctypes.c_uint16 * (len(encoded) // 2)).from_buffer_copy(encoded)
        written = DWORD()
        if not writer(output, units, len(units), ctypes.byref(written), None) or written.value != len(units):
            raise win.failure("FIXTURE_OUTPUT_FAILED", "假控制台标记写入失败。")
        if claude_prompt:
            position = win.api.SetConsoleCursorPosition
            position.argtypes = [ctypes.c_void_p, Coord]
            position.restype = ctypes.c_int32
            if not position(output, Coord(2, 2)):
                raise win.failure("FIXTURE_OUTPUT_FAILED", "无法定位假控制台输入光标。")
    finally:
        win.api.CloseHandle(output)


def render_editor(win, draft_units, caret, placeholder, editor_text=EDITOR_PLACEHOLDER):
    """A tiny same-colour editor owned only by this disposable fixture."""
    output = win.api.CreateFileW("CONOUT$", 0x80000000 | 0x40000000, 1 | 2, None, 3, 0, None)
    if not output or output == ctypes.c_void_p(-1).value:
        raise win.failure("FIXTURE_OUTPUT_FAILED", "无法打开假编辑器输出。")
    try:
        from console_bridge import ScreenBufferInfo
        info = ScreenBufferInfo()
        if not win.api.GetConsoleScreenBufferInfo(output, ctypes.byref(info)):
            raise win.failure("FIXTURE_OUTPUT_FAILED", "无法读取假编辑器尺寸。")
        width = min(int(info.size.x), 240)
        writer = win.api.WriteConsoleW
        writer.argtypes = [ctypes.c_void_p, ctypes.c_void_p, DWORD, ctypes.POINTER(DWORD), ctypes.c_void_p]
        writer.restype = ctypes.c_int32
        position = win.api.SetConsoleCursorPosition
        position.argtypes = [ctypes.c_void_p, Coord]; position.restype = ctypes.c_int32
        write_at = win.api.WriteConsoleOutputCharacterW
        write_at.argtypes = [ctypes.c_void_p, ctypes.c_void_p, DWORD, Coord, ctypes.POINTER(DWORD)]; write_at.restype = ctypes.c_int32
        fill_attr = win.api.FillConsoleOutputAttribute
        fill_attr.argtypes = [ctypes.c_void_p, ctypes.c_uint16, DWORD, Coord, ctypes.POINTER(DWORD)]; fill_attr.restype = ctypes.c_int32
        attributes = win.api.SetConsoleTextAttribute
        attributes.argtypes = [ctypes.c_void_p, ctypes.c_uint16]; attributes.restype = ctypes.c_int32
        if not attributes(output, 7): raise win.failure("FIXTURE_OUTPUT_FAILED", "无法设置假编辑器字符属性。")
        draft = b"".join(unit.to_bytes(2, "little") for unit in draft_units).decode("utf-16-le", errors="replace")
        body = draft if draft_units else (editor_text if placeholder else "")
        def fixed_text(text, point):
            encoded = text.encode("utf-16-le")
            units = (ctypes.c_uint16 * (len(encoded) // 2)).from_buffer_copy(encoded)
            count = DWORD()
            if not write_at(output, units, len(units), point, ctypes.byref(count)) or count.value != len(units):
                raise win.failure("FIXTURE_OUTPUT_FAILED", "无法渲染自有假编辑器边框。")

        # Busy input rechecks the editor between text and Return. Do not clear
        # its borders/prompt or move the cursor onto a border during repaint:
        # those transient fixture-only frames look exactly like leaving an editor.
        for row in (1, 2, 3):
            count = DWORD()
            if not fill_attr(output, 7, width, Coord(0, row), ctypes.byref(count)) or count.value != width:
                raise win.failure("FIXTURE_OUTPUT_FAILED", "无法设置自有假编辑器属性。")
        for row in (1, 3):
            fixed_text("─" * (width - 1) + " ", Coord(0, row))
        fixed_text(">\u00a0", Coord(0, 2))
        fixed_text(" ", Coord(width - 1, 2))
        # Write the body and its trailing blanks together, keeping the prompt
        # prefix intact. Leave one cell so WriteConsoleW never wraps the cursor
        # onto the lower border, including for wide-character fixture drafts.
        visible, used = [], 0
        for char in body:
            cells = 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
            if used + cells > width - 3: break
            visible.append(char); used += cells
        text = "".join(visible) + " " * (width - 3 - used)
        encoded = text.encode("utf-16-le")
        units = (ctypes.c_uint16 * (len(encoded) // 2)).from_buffer_copy(encoded)
        count = DWORD()
        if not position(output, Coord(2, 2)): raise win.failure("FIXTURE_OUTPUT_FAILED", "无法定位自有假编辑器行。")
        if not writer(output, units, len(units), ctypes.byref(count), None) or count.value != len(units):
            raise win.failure("FIXTURE_OUTPUT_FAILED", "无法渲染自有假编辑器。")
        prefix = b"".join(unit.to_bytes(2, "little") for unit in draft_units[:caret]).decode("utf-16-le", errors="replace")
        caret_cells = sum(2 if unicodedata.east_asian_width(char) in ("W", "F") else 1 for char in prefix)
        if not position(output, Coord(min(width - 1, 2 + caret_cells), 2)):
            raise win.failure("FIXTURE_OUTPUT_FAILED", "无法设置自有假编辑器光标。")
        return {"draft": draft, "caret": caret, "cursorX": min(width - 1, 2 + caret_cells), "placeholderVisible": not draft_units and placeholder,
                "displayText": ">\u00a0" + body, "attributes": 7}
    finally:
        win.api.CloseHandle(output)


def launch(directory, session_id=None, reply_delay=2.0, duration=60, claude_prompt=False,
           editor_mode=None, editor_no_consume=False, editor_change_on_end=False, editor_text=None, editor_caret=0, cli_registration=False):
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = subprocess.SW_HIDE
    command = [sys.executable, str(Path(__file__).resolve()), "--run", "--directory", str(directory), "--duration", str(duration)]
    if session_id:
        command += ["--session-id", session_id, "--reply-delay", str(reply_delay)]
    if claude_prompt:
        command.append("--claude-prompt")
    if cli_registration:
        command.append("--cli-registration")
    if editor_mode:
        command.append("--editor-" + editor_mode)
    if editor_no_consume: command.append("--editor-no-consume")
    if editor_change_on_end: command.append("--editor-change-on-end")
    if editor_text is not None: command += ["--editor-text", editor_text]
    if editor_caret: command += ["--editor-caret", str(editor_caret)]
    child = subprocess.Popen(
        command,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=startup,
        close_fds=True, cwd=str(WORKSPACE),
    )
    print(json.dumps({"ok": True, "fixture": True, "pid": child.pid}))


def run(directory, session_id=None, reply_delay=2.0, duration=60, claude_prompt=False,
        editor_mode=None, editor_no_consume=False, editor_change_on_end=False, editor_text=None, editor_caret=0, cli_registration=False):
    win = Win32()
    console_input = None
    handle = None
    registry_path = None
    registry = None
    try:
        handle = win.open_process(os.getpid())
        identity = win.identity(handle)
        console_input = win.open_console_input()
        mode = DWORD()
        if not win.api.GetConsoleMode(console_input, ctypes.byref(mode)):
            raise win.failure("FIXTURE_MODE_FAILED", "无法读取假控制台模式。")
        # Only this disposable fixture's input mode is changed.
        raw_mode = (mode.value | 0x0080) & ~(0x0040 | 0x0001 | 0x0002 | 0x0004)
        if not win.api.SetConsoleMode(console_input, raw_mode):
            raise win.failure("FIXTURE_MODE_FAILED", "无法设置假控制台模式。")
        write_fixture_screen(win, claude_prompt or bool(editor_mode))
        editor_text = EDITOR_PLACEHOLDER if editor_text is None else editor_text
        initial_draft = editor_text.encode("utf-16-le") if editor_mode == "draft" else b""
        draft_units = [initial_draft[index] | (initial_draft[index + 1] << 8) for index in range(0, len(initial_draft), 2)]
        caret = len(draft_units) if editor_caret == -1 else min(editor_caret, len(draft_units))
        def paint_editor():
            if editor_mode:
                write_json(directory / "editor-state.json", {"fixture": True, **render_editor(win, draft_units, caret, editor_mode == "placeholder", editor_text)})
        paint_editor()
        events_path = directory / "events.jsonl"
        events_path.write_text("", encoding="utf-8")
        ready = {
            "fixture": True, "pid": os.getpid(), "expectedExe": identity["exe"],
            "expectedCreatedAt": identity["createdAt"], "consolePids": win.console_pids(),
            **({"editorMode": editor_mode} if editor_mode else {}),
        }
        session_file = None
        if session_id:
            config_dir = directory / "config"
            registry_dir = config_dir / "sessions"
            project_dir = config_dir / "projects" / "fixture"
            registry_dir.mkdir(parents=True, exist_ok=True)
            project_dir.mkdir(parents=True, exist_ok=True)
            session_file = project_dir / (session_id + ".jsonl")
            session_file.write_text("", encoding="utf-8")
            registry_path = registry_dir / (str(os.getpid()) + ".json")
            registry = {"pid": os.getpid(), "sessionId": session_id, "status": "idle", "kind": "interactive", "entrypoint": "fixture", "createdAt": identity["createdAt"], "procStart": identity["createdAt"], "fixture": True}
            if cli_registration:
                registry.update({"entrypoint": "cli", "cwd": str(Path.cwd())})
            write_json(registry_path, registry)
            ready.update({"sessionFile": str(session_file), "configDir": str(config_dir), "sessionId": session_id, "registryPath": str(registry_path)})
        write_json(directory / "ready.json", ready)

        def set_status(status):
            if registry_path:
                registry["status"] = status
                write_json(registry_path, registry)

        def transcript(role, text):
            # Claude-shaped fixture data only. The text is never evaluated,
            # executed, sent over a network, or handed to any real AI process.
            content = text if role == "user" else [{"type": "text", "text": text}]
            row = {"type": role, "uuid": str(uuid.uuid4()), "sessionId": session_id, "timestamp": datetime.now(timezone.utc).isoformat(), "message": {"role": role, "content": content}, "fixture": True}
            with session_file.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(row, ensure_ascii=True) + "\n")

        pending = None
        deadline = time.monotonic() + duration
        with events_path.open("a", encoding="utf-8", buffering=1) as output:
            while time.monotonic() < deadline and not (directory / "stop").exists():
                if pending is not None and time.monotonic() >= pending["due"]:
                    transcript("assistant", "fixture echo: " + pending["text"])
                    pending = None
                    set_status("idle")
                if editor_no_consume:
                    time.sleep(0.01)
                    continue
                count = DWORD()
                if not win.api.GetNumberOfConsoleInputEvents(console_input, ctypes.byref(count)):
                    raise win.failure("FIXTURE_READ_FAILED", "无法读取假控制台事件数量。")
                if not count.value:
                    time.sleep(0.01)
                    continue
                records = (InputRecord * min(count.value, 256))()
                read = DWORD()
                if not win.api.ReadConsoleInputW(console_input, records, len(records), ctypes.byref(read)):
                    raise win.failure("FIXTURE_READ_FAILED", "无法读取假控制台事件。")
                for index in range(read.value):
                    record = records[index]
                    if record.type == KEY_EVENT:
                        key = record.event.key
                        output.write(json.dumps({
                            "down": bool(key.down), "unit": key.char.unicode,
                            "virtualKey": key.virtual_key, "repeat": key.repeat,
                            "scanCode": key.scan,
                            "controlKeyState": key.control,
                        }) + "\n")
                        if editor_mode and key.down and key.control & 12:
                            if key.virtual_key == 0x45 and key.char.unicode == 5:
                                if editor_change_on_end:
                                    draft_units.extend([ord(char) for char in " changed"])
                                caret = len(draft_units)
                                paint_editor()
                                continue
                            if key.virtual_key == 0x41 and key.char.unicode == 1:
                                caret = 0
                                paint_editor()
                                continue
                        if session_file is None or not key.down:
                            continue
                        if key.virtual_key == VK_ESCAPE and key.scan:
                            if pending is not None:
                                pending = None
                                transcript("assistant", "fixture interrupted")
                                set_status("idle")
                        elif key.virtual_key == VK_RETURN and key.scan:
                            if pending is None and draft_units:
                                text = b"".join(unit.to_bytes(2, "little") for unit in draft_units).decode("utf-16-le", errors="replace")
                                draft_units.clear()
                                caret = 0
                                paint_editor()
                                transcript("user", text)
                                pending = {"text": text, "due": time.monotonic() + reply_delay}
                                set_status("busy")
                        elif key.char.unicode >= 32 or key.char.unicode in (10, 13):
                            incoming = [int(key.char.unicode)] * max(1, int(key.repeat))
                            if editor_mode:
                                draft_units[caret:caret] = incoming
                                caret += len(incoming)
                                paint_editor()
                            else:
                                draft_units.extend(incoming)
    except Exception as error:
        write_json(directory / "error.json", {"error": str(error), "fixture": True})
    finally:
        if console_input:
            win.api.CloseHandle(console_input)
        if handle:
            win.api.CloseHandle(handle)
        if registry_path and registry:
            registry["status"] = "exited"
            write_json(registry_path, registry)
        write_json(directory / "stopped.json", {"fixture": True, "pid": os.getpid()})


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--launch", action="store_true")
    mode.add_argument("--run", action="store_true")
    parser.add_argument("--directory", required=True)
    parser.add_argument("--session-id")
    parser.add_argument("--reply-delay", type=float, default=2.0)
    parser.add_argument("--duration", type=int, default=60)
    parser.add_argument("--claude-prompt", action="store_true")
    parser.add_argument("--cli-registration", action="store_true", help="Publish discoverable CLI metadata in this test fixture.")
    editor = parser.add_mutually_exclusive_group()
    editor.add_argument("--editor-placeholder", action="store_true")
    editor.add_argument("--editor-draft", action="store_true")
    parser.add_argument("--editor-no-consume", action="store_true")
    parser.add_argument("--editor-change-on-end", action="store_true")
    parser.add_argument("--editor-text")
    parser.add_argument("--editor-caret", type=int, default=0)
    options = parser.parse_args()
    directory = checked_directory(options.directory)
    if options.session_id:
        try:
            options.session_id = str(uuid.UUID(options.session_id))
        except ValueError:
            parser.error("--session-id must be a UUID")
    if not math.isfinite(options.reply_delay) or not 0 <= options.reply_delay <= 30:
        parser.error("--reply-delay must be between 0 and 30 seconds")
    if not 10 <= options.duration <= 3600:
        parser.error("--duration must be between 10 and 3600 seconds")
    editor_mode = "placeholder" if options.editor_placeholder else "draft" if options.editor_draft else None
    if (options.editor_no_consume or options.editor_change_on_end) and not editor_mode:
        parser.error("editor rejection modes need --editor-placeholder or --editor-draft")
    if options.editor_text is not None and (not editor_mode or len(options.editor_text) > 2000):
        parser.error("editor text requires an editor fixture and is bounded to 2000 characters")
    if not -1 <= options.editor_caret <= 2000 or (options.editor_caret and not editor_mode):
        parser.error("editor caret requires an editor fixture and must be -1 or 0..2000")
    if options.launch:
        launch(directory, options.session_id, options.reply_delay, options.duration, options.claude_prompt,
               editor_mode, options.editor_no_consume, options.editor_change_on_end, options.editor_text, options.editor_caret, options.cli_registration)
    else:
        run(directory, options.session_id, options.reply_delay, options.duration, options.claude_prompt,
            editor_mode, options.editor_no_consume, options.editor_change_on_end, options.editor_text, options.editor_caret, options.cli_registration)


if __name__ == "__main__":
    main()
