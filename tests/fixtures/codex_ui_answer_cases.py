import importlib.util
import io
import json
import sys

s = importlib.util.spec_from_file_location("answer", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
r = json.loads(sys.argv[2]); qs = r["expectedQuestions"]; t = r["threadId"]


class Desktop:
    def __init__(self, ids=(t, t), values=None, broken=None):
        self.ids = iter(ids); self.values = values or ["", ""]
        self.com = self; self.closed = False; self.sent = 0; self.broken = broken; self.index = 0
    def probe(self): pass
    def foreground(self): pass
    def selected_chat(self, expected): assert expected == t; return next(self.ids)
    def go(self, index):
        if self.broken == "different-card" and index == 1: m.fail("UI_ANSWER_CARD_CHANGED")
        self.index = index
        return {"index": index, "submit": index + 1, "text": self.values[index] if index else ""}
    def page(self):
        value = self.go(self.index)
        if self.broken == "replaced": value["submit"] = 99
        return value
    def matches(self, value, answer): return self.values[value["index"]] == answer
    def fill(self, value, answer): self.values[value["index"]] = answer
    def final_control(self, value, answer):
        assert self.matches(value, answer)
        return "button", value["submit"]
    def enabled(self, ptr): return self.broken != "disabled"
    def hold(self, ptr): return ptr
    def same_element(self, a, b): return a == b
    def pattern(self, ptr, name): assert name == 10000; return ptr
    def input_stamp(self): return 99
    def verify_focus(self, s): assert s == 99
    def verify(self): return {"pid": r["binding"]["pid"], "exe": r["binding"]["executable"], "createdAt": r["binding"]["createdAt"]}
    def invoke(self, ptr):
        assert ptr == 2
        self.sent += 1
        if self.broken == "uncertain": raise OSError()
    def close(self): self.closed = True


class MountingForm(Desktop):
    def __init__(self, first_error):
        super().__init__()
        self.first_error = first_error
        self.scans = 0

    def page(self):
        self.scans += 1
        if self.scans == 1:
            m.fail(self.first_error)
        return super().page()


mounting = MountingForm("UI_ANSWER_CARD_UNAVAILABLE")
result = m.run(r, lambda: True, mounting)
assert result["ok"] and mounting.scans >= 3 and mounting.sent == 1
changed_window = MountingForm("UI_ANSWER_WINDOW_CHANGED")
result = m.run(r, lambda: True, changed_window)
assert not result["ok"] and not result["uncertain"] and changed_window.scans == 1 and not changed_window.sent


for desk, commit, code, uncertain, sent in [
    (Desktop(), True, "CODEX_UI_ANSWER_SUBMITTED", False, 1),
    (Desktop(broken="different-card"), True, "UI_ANSWER_CARD_CHANGED", False, 0),
    (Desktop(values=["", "untouched desktop draft"]), True, "UI_ANSWER_DRAFT_CHANGED", False, 0),
    (Desktop(ids=(r["callerThreadId"],)), True, "UI_ANSWER_THREAD_CHANGED", False, 0),
    (Desktop(ids=(t, r["callerThreadId"])), True, "UI_ANSWER_THREAD_CHANGED", False, 0),
    (Desktop(), False, "QUESTION_CHANGED", False, 0), (Desktop(broken="replaced"), True, "UI_ANSWER_CARD_CHANGED", False, 0),
    (Desktop(broken="disabled"), True, "UI_ANSWER_SUBMIT_DISABLED", False, 0), (Desktop(broken="uncertain"), True, "QUESTION_ANSWER_UNKNOWN", True, 1),
]:
    result = m.run(r, lambda: commit, desk)
    assert result["code"] == code and result["uncertain"] == uncertain and desk.closed and desk.sent == sent, result
    if sent: assert desk.values == ["绿色", "自定义\n代号"]
    if desk.broken == "different-card": assert desk.values == ["", ""]


# Exercise DOM recognition separately from the submit orchestration. The
# ordinary composer has a Send button too, but no matching question form.
class Tree:
    def __init__(self):
        self.texts = ["Question", "1 of 2", qs[0]["question"]]
        self.radios = ["蓝色", "绿色"]; self.buttons = ["Next", "Previous question", "Next question", "Skip"]
        self.selected = "绿色"
    def find(self, root, kind, limit): return {50020: self.texts, 50013: self.radios, 50000: self.buttons}.get(kind, [])
    def visible(self, el): return True
    def name(self, el): return el
    def property(self, el, prop): return (el == self.selected) if prop == 30079 else ""
    def text(self, el): return ""


desk = m.Desktop.__new__(m.Desktop); desk.com = Tree(); desk.questions = qs; desk.kind = "async"
card = desk.describe("form", "editor")
assert card["index"] == 0 and card["selected"] == "绿色" and desk.matches(card, "绿色")
desk.com.texts[1] = "1 of 3"; assert desk.describe("form", "editor") is None
desk.com.texts[1] = "1 of 2"; desk.com.radios.reverse(); assert desk.describe("form", "editor") is None
desk.com.radios.reverse(); desk.com.texts[-1] = "unrelated"; assert desk.describe("form", "editor") is None
desk.com.texts = ["Question", "2 of 2", qs[1]["question"]]; desk.com.radios = []; desk.com.buttons = ["Skip", "Send"]
assert desk.describe("form", "editor")["submit"] == "Send"
desk.kind = "blocking"; desk.com.buttons = ["Submit", "Skip"]
assert desk.describe("form", "editor")["submit"] == "Submit"

# On the real blocking form, selecting the only page's radio is the
# submission. Its initially checked default and Skip are not a receipt.
desk.questions = [qs[0]]; desk.com.texts = [qs[0]["question"]]; desk.com.radios = ["蓝色", "绿色"]
desk.com.buttons = ["Dismiss", "Skip"]
card = desk.describe("form", "editor")
assert card["submit"] is None and desk.final_control(card, "蓝色") == ("radio", "蓝色")
# The final asynchronous option is already selected: activate the enabled
# Send button. A different option or a disabled Send keeps the radio path.
desk.kind = "async"
ready = dict(card, selected="绿色", text="", submit="Send")
desk.com.enabled = lambda el: True
assert desk.final_control(ready, "绿色") == ("button", "Send")
assert desk.final_control(ready, "蓝色") == ("radio", "蓝色")
desk.com.enabled = lambda el: False
assert desk.final_control(ready, "绿色") == ("radio", "绿色")


class Blocking(Desktop):
    def __init__(self):
        super().__init__(); self.events = []
    def go(self, index):
        assert index == 0
        return {"index": 0, "text": "", "selected": "蓝色", "submit": None, "radios": ["蓝色", "绿色"]}
    def page(self): return self.go(0)
    def fill(self, *args): raise AssertionError("last radio was selected before commit")
    def final_control(self, page, answer): assert answer == "绿色"; return "radio", page["radios"][1]
    def click_radio(self, ptr, mark): assert ptr == "绿色"; mark(); self.events.append("click")


request = dict(r, kind="blocking", expectedQuestions=[dict(qs[0], id="color")], answers={"color": ["绿色"]})
for permit in (False, True):
    desk = Blocking()
    def commit():
        assert not desk.events
        desk.events.append("verify")
        return permit
    result = m.run(request, commit, desk)
    assert result["ok"] == permit and desk.events == (["verify", "click"] if permit else ["verify"]), result

class FailedRelease(Desktop):
    def close(self): self.closed = True; raise OSError("synthetic COM cleanup failure")


for permit, failure, code, unknown in [(True, None, "CODEX_UI_ANSWER_SUBMITTED", False),
                                        (True, "uncertain", "QUESTION_ANSWER_UNKNOWN", True),
                                        (False, None, "QUESTION_CHANGED", False)]:
    desk = FailedRelease(broken=failure); result = m.run(r, lambda:permit, desk)
    assert result["code"] == code and result["submitted"] is permit and result["uncertain"] is unknown
    assert desk.closed and desk.sent == int(permit)

for count in (9, 64):
    sources = ["call_" + str(i) for i in range((count+7)//8)]
    questions = [dict(qs[1], id=json.dumps(["request_user_input_async", sources[i//8], i%8], separators=(",",":")),
                      question="Question " + str(i)) for i in range(count)]
    answers = {item["id"]: ["Answer " + str(i)] for i,item in enumerate(questions)}
    combined = dict(r, expectedSourceItemIds=sources, expectedQuestions=questions, answers=answers)
    del combined["expectedSourceItemId"]
    class Many(Desktop):
        def invoke(self, control): assert control == count; self.sent += 1
    desktop = Many(values=[""]*count); result = m.run(combined, lambda:True, desktop)
    assert result["ok"] and desktop.sent == 1 and desktop.values == [val[0] for val in answers.values()], result
    invalid = dict(combined, expectedSourceItemIds=sources[::-1]); m_result = m.run(invalid, lambda:True, Many(values=[""]*count))
    assert not m_result["ok"] and not m_result["submitted"]
    if count == 64:
        for i,q in enumerate(questions):
            q["question"] = str(i) + "题"*1998
            q["options"] = [{"label":str(j) + "选"*298,"description":""} for j in range(16)]
        packet = json.dumps(combined, ensure_ascii=True).encode("ascii")
        assert 2*1024*1024 < len(packet) < m.MAX_REQUEST_BYTES
        parsed = m.read_request(io.BytesIO(packet + b"\n"))
        m.validate(parsed)
        assert parsed == combined

try: m.read_request(io.BytesIO(b"[" + b" " * m.MAX_REQUEST_BYTES + b"]\n")); raise AssertionError("oversized request accepted")
except ValueError: pass


class Function:
    def __init__(self, fn): self.fn = fn
    def __call__(self, *args): return self.fn(*args)


class PointerWindow:
    def __init__(self, covered=False, moved=False):
        self.cursor = (12, 15); self.point = (90, 80); self.delivered = 0
        self.covered = covered; self.moved = moved; self.cursor_reads = 0
        self.WindowFromPhysicalPoint = Function(lambda p: 14); self.GetAncestor = Function(lambda w, k: 333 if self.covered else 222)
        self.GetPhysicalCursorPos = Function(self.get); self.SetPhysicalCursorPos = Function(self.set)
        self.SendInput = Function(self.send); self.GetForegroundWindow = Function(lambda:222); self.GetAsyncKeyState = Function(lambda k:0)
    def get(self, out):
        self.cursor_reads += 1
        if self.moved and self.cursor_reads > 1: self.cursor = (900, 800)
        out._obj.x, out._obj.y = self.cursor; return 1
    def set(self, x, y): self.cursor = (x, y); return 1
    def send(self, count, events, size):
        assert count == 2 and [e.mouse.flags for e in events] == [2, 4]
        self.delivered += 1; return count


class HitTest:
    uia = "uia"
    def call(self, ptr, method, types, args):
        assert ptr == "radio" and method == 84
        args[0]._obj.x, args[0]._obj.y = 90, 80; args[1]._obj.value = 1
    def visible(self, p): return True
    def enabled(self, p): return True
    def out(self, ptr, method, types, args): assert method == 7; return "label"
    def parent(self, p): assert p == "label"; return "radio"
    def same_element(self, a, b): return a == b


for covered, moved, code in [(False, False, None), (True, False, "UI_ANSWER_POINTER_OBSCURED"), (False, True, "UI_ANSWER_POINTER_CHANGED")]:
    desktop = m.Desktop.__new__(m.Desktop); desktop.com = HitTest(); desktop.hwnd = 222
    desktop.user = PointerWindow(covered, moved); desktop.verify = lambda:True; marks = []
    try:
        desktop.click_radio("radio", lambda:marks.append(True)); assert code is None
    except m.ui.CreateError as err: assert err.code == code
    assert desktop.user.delivered == len(marks) == (0 if code else 1)
    assert desktop.user.cursor == ((900,800) if moved else (12,15))
