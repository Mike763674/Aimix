"""Answer an identified, visible question form in the bound Codex desktop."""

import ctypes
import importlib.util
import json
from pathlib import Path
import re
import sys
import time

spec = importlib.util.spec_from_file_location("aimix_ui_stop", Path(__file__).with_name("codex_stop_ui.py"))
stop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stop)
ui = stop.ui
fail = ui.fail
PREVIOUS = ("Previous question", "上一个问题")
NEXT = ("Next question", "下一个问题")
ADVANCE = ("Next", "下一步", "Continue", "继续")
SEND = {"async": ("Send", "发送"), "blocking": ("Submit", "提交", "Continue", "继续")}
MAX_REQUEST_BYTES = 8 * 1024 * 1024


def plain(value, maximum):
    return isinstance(value, str) and 0 < len(value) <= maximum and all(ord(ch) >= 32 or ch in "\r\n\t" for ch in value)


class Point(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class Mouse(ctypes.Structure):
    _fields_ = [("dx", ctypes.c_long), ("dy", ctypes.c_long), ("data", ui.UINT),
                ("flags", ui.UINT), ("time", ui.UINT), ("extra", ctypes.c_size_t)]


class MouseInput(ctypes.Structure):
    _fields_ = [("type", ui.UINT), ("mouse", Mouse)]


def validate(r):
    if not isinstance(r, dict) or set(r) - {"operation", "binding", "threadId", "expectedTurnId", "callerThreadId",
            "allowCallerThread", "kind", "questionRequestId", "expectedSourceItemId", "expectedSourceItemIds", "expectedQuestions", "answers"}:
        fail("INVALID_UI_ANSWER_REQUEST")
    stop.base.validate_request({"operation": "stop", **{k: r[k] for k in
        ("binding", "threadId", "expectedTurnId", "callerThreadId", "allowCallerThread") if k in r}})
    qs, answers = r.get("expectedQuestions"), r.get("answers")
    sources = r.get("expectedSourceItemIds", [r.get("expectedSourceItemId")])
    if (r.get("operation") != "answer" or r.get("kind") not in SEND or
            not re.fullmatch(r"codex-question-[a-f0-9]{40}", r.get("questionRequestId", "")) or
            not isinstance(sources, list) or not 1 <= len(sources) <= 8 or any(not ui.clean(v, 200) for v in sources) or
            len(set(sources)) != len(sources) or ("expectedSourceItemId" in r and sources[0] != r["expectedSourceItemId"]) or
            (r["kind"] == "blocking" and len(sources) != 1) or not isinstance(qs, list) or not 1 <= len(qs) <= 8 * len(sources) or
            not isinstance(answers, dict) or len(answers) != len(qs)):
        fail("INVALID_UI_ANSWER_REQUEST")
    seen = []
    last_index = -1
    for q in qs:
        if (not isinstance(q, dict) or not plain(q.get("question"), 2000) or not ui.clean(q.get("id"), 256) or
                not isinstance(q.get("options"), list) or len(q["options"]) > 16 or
                any(not isinstance(o, dict) or not plain(o.get("label"), 300) for o in q["options"])):
            fail("INVALID_UI_ANSWER_REQUEST")
        a = answers.get(q["id"])
        if not isinstance(a, list) or len(a) != 1 or not plain(a[0], 4000) or not a[0].strip(): fail("INVALID_UI_ANSWER_REQUEST")
        if r["kind"] == "async":
            parts = json.loads(q["id"])
            if (not isinstance(parts, list) or len(parts) != 3 or parts[0] != "request_user_input_async" or parts[1] not in sources
                    or type(parts[2]) is not int or not 0 <= parts[2] < 8): fail("INVALID_UI_ANSWER_REQUEST")
            if not seen or seen[-1] != parts[1]: seen.append(parts[1]); last_index = -1
            if parts[2] <= last_index: fail("INVALID_UI_ANSWER_REQUEST")
            last_index = parts[2]
    if r["kind"] == "async" and seen != sources: fail("INVALID_UI_ANSWER_REQUEST")


class Desktop(stop.Desktop):
    def __init__(self, request):
        duration = min(96000, max(30000, 12000 + 1800 * len(request["expectedQuestions"])))
        super().__init__(request["binding"], duration - 1500)
        self.kind = request["kind"]
        self.questions = request["expectedQuestions"]
        self.confirmation_button = None
        self.last_link_sequence = None
        self.leave_link = False

    def selected_chat(self, expected):
        clipboard = stop.clip.Clipboard()
        try:
            if self.leave_link:
                # A second fresh copy is mandatory before Submit. If someone
                # copied anything since our first link, leave their copy alone.
                before, restore = self.last_link_sequence, False
            else:
                before, restore = clipboard.capture_for_link(replace_unsupported=self.last_link_sequence is None,
                                                             expected_sequence=self.last_link_sequence)
            def changed():
                return self.user.GetForegroundWindow() != self.hwnd or self.input_stamp() != stamp

            for attempt in range(2):
                try:
                    self.copy_deeplink(clipboard, before)
                except ui.CreateError as exc:
                    if exc.code == "UI_STOP_LINK_UNAVAILABLE": fail("UI_ANSWER_LINK_SHORTCUT_UNAVAILABLE")
                    raise
                stamp = self.input_stamp()
                try:
                    link, sequence = clipboard.read_copied_link(before, self.binding["pid"], expected, changed,
                                                                restore=restore, guard_input=True)
                    break
                except Exception as exc:
                    # A newly navigated window may show the form before its
                    # shortcut is active. Retry only the copy command, only
                    # when it provably made no clipboard change.
                    if getattr(exc, "code", "") != "UI_ANSWER_LINK_NOT_COPIED" or attempt or changed():
                        raise
                    self.page()
                    if changed() or clipboard.user.GetClipboardSequenceNumber() != before:
                        fail("UI_STOP_CLIPBOARD_CHANGED")
            self.verify()
            if self.user.GetForegroundWindow() != self.hwnd: fail("UI_ANSWER_WINDOW_CHANGED")
            self.last_link_sequence = sequence
            self.leave_link = not restore
            return link
        finally:
            clipboard.close()

    def hold(self, button):
        # Other element and pattern references belong to a single page scan.
        # Keep just the final submit button alive across the manager handshake.
        table = ctypes.cast(button, ctypes.POINTER(ctypes.POINTER(ui.PTR))).contents
        ui.CALL(ctypes.c_uint32, ui.PTR)(table[1])(button)
        self.confirmation_button = button
        return button

    def close(self):
        try:
            if self.confirmation_button: self.com.release(self.confirmation_button)
        finally: super().close()

    def visible(self, root, control, limit):
        return [el for el in self.com.find(root, control, limit) if self.com.visible(el)]

    def describe(self, group, editor):
        texts = [self.com.name(e).strip() for e in self.visible(group, 50020, 60)]
        pages = [m for text in texts if (m := re.fullmatch(r"(\d+)\s*(?:of|/)\s*(\d+)", text, re.I))]
        if pages:
            if len(pages) != 1 or int(pages[0][2]) != len(self.questions): return None
            index = int(pages[0][1]) - 1
        elif len(self.questions) == 1: index = 0
        else: return None
        if not 0 <= index < len(self.questions): return None
        q = self.questions[index]
        if texts.count(q["question"].strip()) != 1: return None
        buttons = {}
        for button in self.visible(group, 50000, 55): buttons.setdefault(self.com.name(button), []).append(button)
        final = index == len(self.questions) - 1
        labels = SEND[self.kind] if final else ADVANCE
        submit = [e for label in labels for e in buttons.get(label, [])]
        if len(submit) > 1: return None
        if not set(buttons).intersection(("Skip", "跳过", "Dismiss", "忽略", *PREVIOUS, *NEXT)): return None
        radios = self.visible(group, 50013, 20)
        if len(radios) != len(q["options"]): return None
        # A fresh blocking form shows only Skip until custom text is
        # entered. Choosing a radio can itself advance or submit that form.
        if not submit and self.kind == "async": return None
        selected = None
        for radio, option in zip(radios, q["options"]):
            name = self.com.name(radio).strip()
            if name != option["label"]:
                parts = [self.com.name(e).strip() for e in self.visible(radio, 50020, 10)]
                if option["label"] not in parts or (option.get("description") and option["description"] not in parts): return None
            if bool(self.com.property(radio, 30079)) or "checked=true" in (self.com.property(radio, 30102) or "").split(";"):
                if selected is not None: return None
                selected = option["label"]
        return {"index": index, "group": group, "editor": editor, "buttons": buttons, "radios": radios,
                "selected": selected, "text": self.com.text(editor), "submit": submit[0] if submit else None}

    def page(self):
        self.verify()
        self.com.reset_snapshot()
        if self.user.GetForegroundWindow() != self.hwnd or not self.user.IsWindowEnabled(self.hwnd): fail("UI_ANSWER_WINDOW_CHANGED")
        root = self.com.out(self.com.uia, 6, (ui.PTR,), (self.hwnd,))
        docs = [d for d in self.com.find(root, 50030, 40) if (self.com.property(d, 30045) or "").startswith("app://-/")]
        if len(docs) != 1: fail("UI_ANSWER_WINDOW_CHANGED")
        found = []
        for editor in self.visible(docs[0], 50004, 100):
            if not self.com.enabled(editor): continue
            group = editor
            for _ in range(6):
                group = self.com.parent(group)
                # Never treat the transcript or the ordinary message composer
                # as a question form, even when it contains the same words.
                if self.com.same_element(group, docs[0]) or len(self.visible(group, 50004, 100)) != 1: break
                try: value = self.describe(group, editor)
                except ui.CreateError: break
                if value:
                    found.append(value); break
        if len(found) != 1: fail("UI_ANSWER_CARD_UNAVAILABLE")
        return found[0]

    def wait_page(self, index, answer=None):
        until = time.monotonic() + 1.3
        while True:
            try:
                value = self.page()
                if value["index"] == index and (answer is None or self.matches(value, answer)): return value
            except ui.CreateError as exc:
                if exc.code not in ("CREATE_UIA_CALL_FAILED", "UI_ANSWER_CARD_UNAVAILABLE"): raise
            if time.monotonic() >= until: fail("UI_ANSWER_CARD_CHANGED")
            time.sleep(.04)

    def go(self, index):
        value = self.page()
        while value["index"] != index:
            step = 1 if value["index"] < index else -1
            controls = [e for label in (NEXT if step == 1 else PREVIOUS) for e in value["buttons"].get(label, [])]
            if len(controls) != 1 or not self.com.enabled(controls[0]): fail("UI_ANSWER_CARD_CHANGED")
            self.invoke(self.com.pattern(controls[0], 10000))
            value = self.wait_page(value["index"] + step)
        return value

    def matches(self, value, answer):
        options = self.questions[value["index"]]["options"]
        if any(option["label"] == answer for option in options):
            return ((value["selected"] == answer and value["text"] in ("", answer)) or
                    (self.kind == "async" and value["selected"] is None and value["text"] == answer))
        return value["text"] == answer and value["selected"] is None

    def fill(self, value, answer):
        if self.matches(value, answer): return
        if value["text"] and value["text"] != answer: fail("UI_ANSWER_DRAFT_CHANGED")
        options = self.questions[value["index"]]["options"]
        matching = [radio for radio, option in zip(value["radios"], options) if option["label"] == answer]
        if matching and self.kind == "blocking":
            if len(matching) != 1 or value["index"] == len(self.questions) - 1: fail("UI_ANSWER_OPTIONS_AMBIGUOUS")
            self.click_radio(matching[0], lambda: None)
            # The blocking desktop advances after a choice on a non-final
            # page. Revisit that page to verify what it actually retained.
            self.wait_page(value["index"] + 1)
            if not self.matches(self.go(value["index"]), answer): fail("UI_ANSWER_DRAFT_CHANGED")
        else:
            # Async option clicks can immediately submit. The card's own
            # free-text editor updates its draft without triggering selection
            # activation. Codex maps an exact option label to its radio value.
            self.com.set_value(self.com.pattern(value["editor"], 10002), answer)
            self.wait_page(value["index"], answer)

    def hit(self, control, point):
        self.user.WindowFromPhysicalPoint.argtypes = [Point]; self.user.WindowFromPhysicalPoint.restype = ui.PTR
        self.user.GetAncestor.argtypes = [ui.PTR, ui.UINT]; self.user.GetAncestor.restype = ui.PTR
        window = self.user.WindowFromPhysicalPoint(point)
        if not window or self.user.GetAncestor(window, 2) != self.hwnd: fail("UI_ANSWER_POINTER_OBSCURED")
        hit = self.com.out(self.com.uia, 7, (Point,), (point,))
        for _ in range(8):
            if self.com.same_element(hit, control): return
            hit = self.com.parent(hit)
        fail("UI_ANSWER_POINTER_OBSCURED")

    def click_radio(self, control, mark):
        # Chromium reports a successful default accessibility action even
        # when the form does not accept the choice. Use the visible radio's
        # real click point only after Windows and UIA agree on its owner.
        point, previous, current = Point(), Point(), Point()
        usable = ctypes.c_int()
        self.com.call(control, 84, (ctypes.POINTER(Point), ctypes.POINTER(ctypes.c_int)),
                      (ctypes.byref(point), ctypes.byref(usable)))
        if not usable.value or not self.com.visible(control) or not self.com.enabled(control): fail("UI_ANSWER_POINTER_OBSCURED")
        self.hit(control, point)
        self.user.GetAsyncKeyState.argtypes = [ctypes.c_int]; self.user.GetAsyncKeyState.restype = ctypes.c_int16
        self.user.GetPhysicalCursorPos.argtypes = [ctypes.POINTER(Point)]
        self.user.SetPhysicalCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
        self.user.SendInput.argtypes = [ui.UINT, ctypes.POINTER(MouseInput), ctypes.c_int]
        if any(self.user.GetAsyncKeyState(key) & 0x8000 for key in (1, 2, 4, 5, 6, 16, 17, 18, 91, 92)):
            fail("UI_ANSWER_POINTER_BUSY")
        if not self.user.GetPhysicalCursorPos(ctypes.byref(previous)) or not self.user.SetPhysicalCursorPos(point.x, point.y):
            fail("UI_ANSWER_POINTER_UNAVAILABLE")
        try:
            self.verify()
            if self.user.GetForegroundWindow() != self.hwnd: fail("UI_ANSWER_WINDOW_CHANGED")
            self.hit(control, point)
            if not self.user.GetPhysicalCursorPos(ctypes.byref(current)) or (current.x, current.y) != (point.x, point.y):
                fail("UI_ANSWER_POINTER_CHANGED")
            events = (MouseInput * 2)()
            events[0].mouse.flags = 2   # LEFTDOWN
            events[1].mouse.flags = 4   # LEFTUP
            mark()
            if self.user.SendInput(2, events, ctypes.sizeof(MouseInput)) != 2: fail("UI_ANSWER_POINTER_FAILED")
        finally:
            if self.user.GetPhysicalCursorPos(ctypes.byref(current)) and (current.x, current.y) == (point.x, point.y):
                self.user.SetPhysicalCursorPos(previous.x, previous.y)

    def final_control(self, page, answer):
        labels = [o["label"] for o in self.questions[page["index"]]["options"]]
        if answer in labels:
            if labels.count(answer) != 1: fail("UI_ANSWER_OPTIONS_AMBIGUOUS")
            # An active option can already be the verified draft. Some desktop
            # forms do nothing when the same radio is clicked a second time.
            if self.kind == "async" and page["submit"] and self.matches(page, answer) and self.com.enabled(page["submit"]):
                return "button", page["submit"]
            return "radio", page["radios"][labels.index(answer)]
        if not self.matches(page, answer) or not page["submit"]: fail("UI_ANSWER_SUBMIT_DISABLED")
        return "button", page["submit"]


def wait_for_initial_page(desktop, timeout=2.0):
    # Navigation can finish before the matching form appears in accessibility.
    # Poll only its state. A window/identity change or any later error is final.
    deadline = time.monotonic() + timeout
    while True:
        try:
            return desktop.page()
        except ui.CreateError as error:
            if error.code != "UI_ANSWER_CARD_UNAVAILABLE" or time.monotonic() >= deadline:
                raise
            time.sleep(0.08)


def run(request, commit, desktop=None):
    submitted = False
    try:
        validate(request)
        desktop = desktop or Desktop(request)
        desktop.probe(); desktop.foreground()
        thread = request["threadId"]
        # Wait for the question to mount after navigation before invoking the
        # app's keyboard shortcut. This read never authorizes editing a form.
        wait_for_initial_page(desktop)
        if desktop.selected_chat(thread) != thread: fail("UI_ANSWER_THREAD_CHANGED")
        answers = [request["answers"][q["id"]][0] for q in request["expectedQuestions"]]
        # Inspect every page before changing a draft. A combined desktop card
        # with a different question count, order, title or options is refused.
        initial = wait_for_initial_page(desktop)
        for index, answer in enumerate(answers):
            state = initial if index == 0 and initial["index"] == 0 else desktop.go(index)
            if state["text"] and state["text"] != answer: fail("UI_ANSWER_DRAFT_CHANGED")
        # The preflight ends on the last page. Walk backwards to fill the
        # drafts and forwards to review, avoiding two full extra traversals.
        for index in reversed(range(len(answers))):
            answer = answers[index]
            page = desktop.go(index)
            if index < len(answers)-1 or answer not in [o["label"] for o in request["expectedQuestions"][index]["options"]]:
                desktop.fill(page, answer)
        for index, answer in enumerate(answers):
            final = desktop.go(index)
            if index < len(answers)-1 and not desktop.matches(final, answer): fail("UI_ANSWER_DRAFT_CHANGED")
        action, control = desktop.final_control(final, answers[-1])
        if not desktop.com.enabled(control): fail("UI_ANSWER_SUBMIT_DISABLED")
        button = desktop.hold(control)
        if not commit(): fail("QUESTION_CHANGED")
        if desktop.selected_chat(thread) != thread: fail("UI_ANSWER_THREAD_CHANGED")
        stamp = desktop.input_stamp()
        current = desktop.page()
        if current["index"] != len(answers) - 1: fail("UI_ANSWER_CARD_CHANGED")
        actual, control = desktop.final_control(current, answers[-1])
        if (actual != action or not desktop.com.same_element(control, button) or not desktop.com.enabled(control)):
            fail("UI_ANSWER_CARD_CHANGED")
        identity = desktop.verify(); desktop.verify_focus(stamp)
        def mark():
            nonlocal submitted
            submitted = True
        if action == "radio": desktop.click_radio(control, mark)
        else:
            pattern = desktop.com.pattern(control, 10000)
            mark(); desktop.invoke(pattern)
        return {"ok": True, "code": "CODEX_UI_ANSWER_SUBMITTED", "uncertain": False, "submitted": True, "identity": identity,
                "threadId": thread, "requestedTurnId": request["expectedTurnId"], "questionRequestId": request["questionRequestId"]}
    except Exception as exc:
        return {"ok": False, "code": "QUESTION_ANSWER_UNKNOWN" if submitted else getattr(exc, "code", "UI_ANSWER_FAILED"),
                "uncertain": submitted, "submitted": submitted}
    finally:
        stop.close_desktop(desktop)


def read_request(stream):
    raw = stream.readline(MAX_REQUEST_BYTES + 2)
    if len(raw.removesuffix(b"\n")) > MAX_REQUEST_BYTES: raise ValueError()
    return json.loads(raw.decode("utf-8"))


if __name__ == "__main__":
    try:
        request = read_request(sys.stdin.buffer)
    except Exception:
        result = {"ok": False, "code": "INVALID_UI_ANSWER_REQUEST", "uncertain": False, "submitted": False}
    else:
        result = run(request, stop.commit)
    print(json.dumps(result, ensure_ascii=True), flush=True)
    sys.exit(0 if result["ok"] else 2)
