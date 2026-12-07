"""Terminal-only AskUserQuestion recognition and one-step answering.

Claude Code 2.1.322 logs a question only after it was answered, so AImix reads
the pending wizard from the terminal. The first half replays frames captured
read-only from that real CLI, in the order the real CLI produced them for the
real keys; the second half is a state machine of the same layout for the
paths the capture does not contain. No Claude process, account or network.
"""
import importlib.util
import json
import sys
import unittest

spec = importlib.util.spec_from_file_location("questions", sys.argv.pop(1))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
with open(sys.argv.pop(1), encoding="utf-8") as stream:
    CAPTURE = json.load(stream)
FRAMES = {frame["name"]: frame for frame in CAPTURE["frames"]}
# The second live question of 2026-11-15, the first one answered from the phone.
LIVE_QUESTION = "诊断测试：请先看手机 15 秒，再回答。你是在哪里看到这个问题的？"
LIVE_LABELS = ["手机，再测多题", "手机，不用再测", "电脑终端"]
RULE = "─" * 60


def screen(frame, lead=6):
    """A full window: unrelated conversation above the captured region."""
    above = ["● An earlier reply with a list:", "  1. first point", "  2. second point", "", "Enter to select · ↑/↓ to navigate · Esc to cancel", ""][:lead]
    lines = above + frame["lines"]
    cursor = None if frame["cursor"] is None else {"x": frame["cursor"]["x"], "y": frame["cursor"]["y"] + len(above)}
    return {"text": "\n".join(lines), "columns": CAPTURE["columns"], "rows": len(lines), "clipped": False, "cursor": cursor}


def card(found):
    return {"requestId": "screen", "questions": [{"id": "question-0", "header": found["header"] or "Question", "question": found["question"],
                                                  "multiSelect": found["multiSelect"], "options": [{"label": item["label"]} for item in found["options"]]}]}


class Replay:
    """Serves recorded frames; a key is accepted only if the real CLI got it."""

    def __init__(self, names):
        self.names, self.index, self.keys = names, 0, []

    def capture(self):
        return screen(FRAMES[self.names[self.index]])

    def key(self, code, character):
        following = FRAMES[self.names[self.index + 1]]
        if following.get("afterKey") != code:
            raise AssertionError("the real CLI was sent %r here, not %r" % (following.get("afterKey"), code))
        self.keys.append(code)
        self.index += 1

    def type_text(self, value):
        raise AssertionError("no text was typed in the recorded session")


class RealFrames(unittest.TestCase):
    def test_single_question_is_read_with_its_header_options_and_descriptions(self):
        found = m.discover(screen(FRAMES["single-visible"]))
        self.assertEqual(found["phase"], "question")
        self.assertEqual(found["header"], "自检")
        self.assertEqual(found["tabs"], [{"header": "自检", "answered": False}])
        self.assertFalse(found["multiSelect"])
        self.assertTrue(found["question"].startswith("AImix 提问自检#1"))
        self.assertEqual([item["label"] for item in found["options"]], ["方案A", "方案B", "方案C"])
        self.assertEqual(found["options"][1]["description"], "自检脚本将自动选择此项")

    def test_live_question_that_was_answered_from_the_phone_is_read(self):
        found = m.discover(screen(FRAMES["live-single"]))
        self.assertEqual(found["header"], "显示测试")
        self.assertEqual(found["question"], LIVE_QUESTION)
        self.assertEqual([item["label"] for item in found["options"]], LIVE_LABELS)
        self.assertEqual(found["options"][2]["description"], "等了 15 秒手机仍没有问题卡，在电脑上回答")
        self.assertEqual(m.inspect(screen(FRAMES["live-single"]), card(found))["selected"], 0)

    def test_free_text_that_begins_like_a_numbered_row_is_not_a_menu_row(self):
        # Live on 2026-11-15: the question "0.20.5 测试：…" was taken for menu row
        # 0, the wizard was refused as a whole and the phone showed nothing for
        # nine minutes. Same real frame, only the free text differs.
        frame = FRAMES["live-single"]
        for wording in ("0.20.5 测试：你是在哪里看到这个问题的？", "0. 第零项是什么？", "3.5 倍够不够？", "100. 最后一题？", "2. 为什么先问第二题？"):
            changed = dict(frame, lines=[wording if line == LIVE_QUESTION else line for line in frame["lines"]])
            self.assertNotEqual(changed["lines"], frame["lines"])
            found = m.discover(screen(changed))
            self.assertIsNotNone(found, wording)
            self.assertEqual(found["question"], wording)
            self.assertEqual([item["label"] for item in found["options"]], LIVE_LABELS, wording)
            self.assertEqual(m.inspect(screen(changed), card(found))["selected"], 0, wording)
        # A description is free text as well; it sits deeper than the numbers.
        for wording in ("2.1.322 及以后的版本都这样", "1. 先看手机", "0.5 秒内出现"):
            changed = dict(frame, lines=["     " + wording if line.strip() == "手机问题卡里看到了；测试到此为止" else line for line in frame["lines"]])
            self.assertNotEqual(changed["lines"], frame["lines"])
            found = m.discover(screen(changed))
            self.assertIsNotNone(found, wording)
            self.assertEqual([item["label"] for item in found["options"]], LIVE_LABELS, wording)
            self.assertEqual(found["options"][1]["description"], wording)
            inspected = m.inspect(screen(changed), card(found))
            self.assertEqual([row["number"] for row in inspected["rows"]], [1, 2, 3, 4], wording)

    def test_numbered_text_aligned_with_the_menu_is_still_refused(self):
        # The alignment rule only removes text that cannot be a row. A numbered
        # line in the menu's own column stays a row, so a menu that does not
        # count 1..n is not offered.
        frame = FRAMES["live-single"]
        changed = dict(frame, lines=["  7. 手机问题卡里看到了" if line.strip() == "手机问题卡里看到了；测试到此为止" else line for line in frame["lines"]])
        self.assertNotEqual(changed["lines"], frame["lines"])
        self.assertIsNone(m.discover(screen(changed)))

    def test_every_question_frame_of_the_multi_question_wizard_is_read(self):
        first = m.discover(screen(FRAMES["multi-q1"]))
        self.assertIsNone(first["header"])
        self.assertEqual(first["tabs"], [{"header": "颜色", "answered": False}, {"header": "功能", "answered": False}])
        self.assertEqual([item["label"] for item in first["options"]], ["红色", "蓝色"])
        for name in ("multi-q2", "multi-q2-space", "multi-q2-down-0", "multi-q2-down-1", "multi-q2-custom", "multi-q2-submit"):
            found = m.discover(screen(FRAMES[name]))
            self.assertTrue(found["multiSelect"], name)
            self.assertEqual([item["label"] for item in found["options"]], ["功能一", "功能二", "功能三"], name)
            self.assertTrue(found["tabs"][0]["answered"], name)
        self.assertFalse(m.discover(screen(FRAMES["multi-q2"]))["tabs"][1]["answered"])
        self.assertTrue(m.discover(screen(FRAMES["multi-q2-space"]))["tabs"][1]["answered"])

    def test_review_and_resumed_task_frames(self):
        review = m.discover(screen(FRAMES["multi-review"]))
        self.assertEqual(review["phase"], "review")
        self.assertEqual(review["selected"], 0)
        self.assertEqual([entry["answer"] for entry in review["entries"]], ["蓝色", "功能一"])
        self.assertEqual(len(review["tabs"]), 2)
        for name in ("single-answered", "multi-submitted"):
            self.assertIsNone(m.discover(screen(FRAMES[name])), name)

    def test_console_tick_glyph_is_a_checked_box_for_the_card_driver_too(self):
        found = m.discover(screen(FRAMES["multi-q2"]))
        checked = m.inspect(screen(FRAMES["multi-q2-space"]), card(found))
        self.assertEqual(checked["phase"], "question")
        self.assertTrue(checked["rows"][0]["checked"])
        self.assertFalse(checked["rows"][1]["checked"])
        self.assertEqual(m.inspect(screen(FRAMES["multi-q2-submit"]), card(found))["selected"], 4)
        self.assertEqual(m.inspect(screen(FRAMES["multi-q2-custom"]), card(found))["selected"], 3)

    def test_recorded_single_select_step_sends_the_keys_the_real_cli_received(self):
        replay = Replay(["multi-q1", "multi-q1-down", "multi-q2"])
        found = m.discover(replay.capture())
        result = m.run(card(found), {"question-0": ["蓝色"]}, replay.capture, replay.key, replay.type_text, lambda: None, step=True)
        self.assertEqual(replay.keys, [0x28, 0x0D])
        self.assertEqual(result, {"eventsWritten": 4, "submitted": True, "next": "question"})

    def test_recorded_multi_select_step_toggles_then_uses_the_submit_row(self):
        replay = Replay(["multi-q2", "multi-q2-space", "multi-q2-down-0", "multi-q2-down-1", "multi-q2-custom", "multi-q2-submit", "multi-review"])
        found = m.discover(replay.capture())
        result = m.run(card(found), {"question-0": ["功能一"]}, replay.capture, replay.key, replay.type_text, lambda: None, step=True)
        self.assertEqual(replay.keys, [0x20, 0x28, 0x28, 0x28, 0x28, 0x0D])
        self.assertEqual(result["next"], "review")

    def test_recorded_review_is_confirmed_once_and_the_task_resumes(self):
        replay = Replay(["multi-review", "multi-submitted"])
        entries = m.discover(replay.capture())["entries"]
        result = m.run_review(entries, replay.capture, replay.key, lambda: None)
        self.assertEqual(replay.keys, [0x0D])
        self.assertEqual(result, {"eventsWritten": 2, "submitted": True, "next": "gone"})

    def test_multiline_question_gutter_and_spaces_on_the_final_review(self):
        # 2.1.326 wraps a multiline question, including its bullet, in a left
        # border. Its answer is rendered separately without that border.
        frame = FRAMES["multi-review"]
        lines = []
        for line in frame["lines"]:
            if line.lstrip().startswith("● AImix 提问自检#2（第1题"):
                lines.extend([" │  ● 要怎样处理", " │    下一步？"])
            else:
                lines.append(line.replace("→ 蓝色", "→ A  B"))
        review = screen(dict(frame, lines=lines, cursor=dict(x=0, y=frame["cursor"]["y"] + 1)))
        entries = m.discover(review)["entries"]
        self.assertEqual(entries[0], {"question": "要怎样处理下一步？", "answer": "A  B"})
        keys = []
        for answer in ("A B", "AB"):
            with self.assertRaises(m.QuestionError) as caught:
                m.run_review([dict(entries[0], answer=answer), entries[1]], lambda: review, lambda *args: keys.append(args), lambda: None)
            self.assertFalse(caught.exception.uncertain)
        self.assertEqual(keys, [])
        def capture():
            return screen(FRAMES["multi-submitted"]) if keys else review
        result = m.run_review(entries, capture, lambda code, char: keys.append(code), lambda: None)
        self.assertEqual(keys, [0x0D])
        self.assertEqual(result["next"], "gone")

    def test_last_question_waits_through_blank_repaint_for_the_review(self):
        replay = Replay(["multi-q2-submit", "multi-review"])
        blank_frames = 9
        def capture():
            nonlocal blank_frames
            if replay.keys and blank_frames:
                blank_frames -= 1
                return dict(replay.capture(), text="", cursor=None)
            return replay.capture()
        current = card(m.discover(capture()))
        result = m.run(current, {"question-0": ["功能一"]}, capture, replay.key, replay.type_text, lambda: None, step=True)
        self.assertEqual(blank_frames, 0)
        self.assertEqual(result["next"], "review")
        self.assertEqual(replay.keys, [0x0D])

    def test_unknown_screen_after_final_enter_is_not_success_and_never_retried(self):
        replay = Replay(["multi-review", "multi-submitted"])
        entries = m.discover(replay.capture())["entries"]
        def capture():
            current = replay.capture()
            return dict(current, text="Permission required", cursor={"x": 0, "y": 0}) if replay.keys else current
        with self.assertRaises(m.QuestionError) as caught:
            m.run_review(entries, capture, replay.key, lambda: None, deadline_seconds=0.35)
        self.assertTrue(caught.exception.uncertain)
        self.assertEqual(replay.keys, [0x0D])

    def test_original_session_must_be_busy_to_accept_its_busy_footer_without_a_caret(self):
        original = screen(FRAMES["multi-review"])
        entries = m.discover(original)["entries"]
        running = dict(screen(FRAMES["single-answered"]), cursor=None)
        for status in ("busy", "waiting", None):
            keys = []
            def confirm():
                return m.run_review(entries, lambda: running if keys else original,
                                    lambda code, char: keys.append(code), lambda: None, 0.45, lambda: status)
            if status == "busy":
                self.assertEqual(confirm()["next"], "gone")
            else:
                with self.assertRaises(m.QuestionError) as caught:
                    confirm()
                self.assertTrue(caught.exception.uncertain)
            self.assertEqual(keys, [0x0D])

    def test_immediate_new_question_completes_only_the_reviewed_group(self):
        original = screen(FRAMES["multi-review"])
        entries = m.discover(original)["entries"]
        for name in ("live-single", "multi-q1", "multi-review"):
            keys = []
            def confirm():
                return m.run_review(entries, lambda: screen(FRAMES[name]) if keys else original,
                                    lambda code, char: keys.append(code), lambda: None, 0.35, lambda: "waiting")
            if name == "live-single":
                self.assertEqual(confirm()["next"], "gone")
            else:
                with self.assertRaises(m.QuestionError) as caught:
                    confirm()
                self.assertTrue(caught.exception.uncertain)
            self.assertEqual(keys, [0x0D])

    def test_a_step_that_is_not_on_screen_receives_no_key(self):
        other = card(m.discover(screen(FRAMES["multi-q2"])))
        replay = Replay(["multi-q1", "multi-q1-down", "multi-q2"])
        with self.assertRaises(m.QuestionError) as caught:
            m.run(other, {"question-0": ["功能一"]}, replay.capture, replay.key, replay.type_text, lambda: None, step=True)
        self.assertEqual(caught.exception.code, "QUESTION_LAYOUT_UNCONFIRMED")
        self.assertFalse(caught.exception.uncertain)
        self.assertEqual(replay.keys, [])

    def test_a_review_that_differs_from_what_was_shown_is_never_submitted(self):
        replay = Replay(["multi-review", "multi-submitted"])
        entries = m.discover(replay.capture())["entries"]
        for changed in ([dict(entries[0], answer="红色"), entries[1]], entries[:1], entries + [entries[0]]):
            with self.assertRaises(m.QuestionError) as caught:
                m.run_review(changed, replay.capture, replay.key, lambda: None)
            self.assertEqual(caught.exception.code, "QUESTION_LAYOUT_UNCONFIRMED")
        self.assertEqual(replay.keys, [])
        question = Replay(["multi-q1", "multi-q1-down"])
        with self.assertRaises(m.QuestionError):
            m.run_review(entries, question.capture, question.key, lambda: None)
        self.assertEqual(question.keys, [])

    def test_unrecognized_or_incomplete_layouts_are_not_offered(self):
        base = screen(FRAMES["single-visible"])
        def changed(old, new, source=base):
            self.assertIn(old, source["text"])
            return dict(source, text=source["text"].replace(old, new))
        self.assertIsNotNone(m.discover(base))
        self.assertIsNone(m.discover(dict(base, clipped=True)))
        self.assertIsNone(m.discover(dict(base, cursor=None)))
        # A permission prompt, an existing custom draft, a scrolled menu, text
        # below the dialog, a missing header chip and duplicate labels.
        self.assertIsNone(m.discover(changed("Enter to select", "Enter to approve")))
        self.assertIsNone(m.discover(changed("4. Type something.", "4. a draft typed at the computer")))
        self.assertIsNone(m.discover(changed("  3. 方案C", "↓ 3. 方案C")))
        self.assertIsNone(m.discover(dict(base, text=base["text"] + "\nmore output", rows=base["rows"] + 1)))
        self.assertIsNone(m.discover(changed(" [ ] 自检", " 自检")))
        self.assertIsNone(m.discover(changed("2. 方案B", "2. 方案A")))
        # The cursor must be on the pointed row of the live dialog.
        self.assertIsNone(m.discover(dict(base, cursor={"x": 0, "y": base["cursor"]["y"] + 2})))
        review = screen(FRAMES["multi-review"])
        self.assertIsNone(m.discover(changed("Ready to submit your answers?", "You have not answered all questions\nReady to submit your answers?", review)))
        self.assertIsNone(m.discover(changed("[×] 颜色", "[ ] 颜色", review)))
        self.assertIsNone(m.discover(changed("2. Cancel", "2. Cancel\n  3. Approve", review)))
        self.assertIsNone(m.discover(dict(review, text=review["text"] + "\nmore output", rows=review["rows"] + 1)))
        # One answered question of two: the CLI's incomplete review.
        self.assertIsNone(m.discover(changed(" ● AImix 提问自检#2（第2题·多选）：脚本将自动勾选「功能一」并提交，无需操作。\n   → 功能一\n", "", review)))


def question(text, labels, multi=False, header="题目"):
    return dict(header=header, question=text, options=[dict(label=label, description="说明 " + label) for label in labels], multiSelect=multi)


class Wizard:
    """The 2.1.322 layout as a state machine (console glyphs, Submit row)."""

    def __init__(self, questions, width=100):
        self.questions, self.width = questions, width
        self.step = self.selected = 0
        self.checked, self.custom, self.answers = set(), "", {}
        self.review_cancel = False
        self.done = False
        self.keys = []
        self.frozen = False

    def wrap(self, text, indent):
        room = self.width - indent
        return [text[i:i + room] for i in range(0, len(text), room)] or [""]

    def capture(self):
        if self.done:
            lines = ["● User answered Claude's questions:", "", RULE, ">", RULE, "  ⏵⏵ bypass permissions on"]
            return dict(text="\n".join(lines), columns=self.width, rows=len(lines), clipped=False, cursor=dict(x=2, y=3))
        qs = self.questions
        chips = "  ".join("[" + ("×" if index in self.answers or (index == self.step and self.checked) else " ") + "] " + q["header"] for index, q in enumerate(qs))
        head = "←  " + chips + "  √ Submit  →" if len(qs) > 1 else " " + chips
        lines = ["● earlier reply", RULE, head, ""]
        if self.step == len(qs):
            lines += ["Review your answers", ""]
            for index, q in enumerate(qs):
                rows = self.wrap(q["question"], 3)
                lines += [" ● " + rows[0]] + ["   " + row for row in rows[1:]]
                rows = self.wrap(m.answer_text(self.answers[index], q["multiSelect"]), 5)
                lines += ["   → " + rows[0]] + ["     " + row for row in rows[1:]]
            lines += ["", "Ready to submit your answers?", "", ("  " if self.review_cancel else "> ") + "1. Submit answers",
                      ("> " if self.review_cancel else "  ") + "2. Cancel", "", ""]
            return dict(text="\n".join(lines), columns=self.width, rows=len(lines), clipped=False,
                        cursor=dict(x=0, y=len(lines) - (3 if self.review_cancel else 4)))
        q = qs[self.step]
        count = len(q["options"])
        bar = "│ " if len(qs) == 1 else ""
        lines += [bar + row for row in self.wrap(q["question"], len(bar))] + [""]
        x = y = 0
        for index in range(count + 1):
            box = ("[√] " if index in self.checked else "[ ] ") if q["multiSelect"] else ""
            label = q["options"][index]["label"] if index < count else self.custom or ("Type something" if q["multiSelect"] else "Type something.")
            prefix = ("> " if self.selected == index else "  ") + str(index + 1) + ". " + box
            if self.selected == index:
                y, x = len(lines), len(prefix) + len(self.custom) if index == count else 0
            lines.append(prefix + label)
            if index < count:
                lines += [" " * len(prefix) + row for row in self.wrap(q["options"][index]["description"], len(prefix))]
        if q["multiSelect"]:
            lines.append((">" if self.selected == count + 1 else " ") + "    Submit")
        lines += [RULE, ("> " if self.selected == count + (2 if q["multiSelect"] else 1) else "  ") + str(count + 2) + ". Chat about this", ""]
        footer = "Enter to select · " + ("↑/↓ to navigate" if len(qs) == 1 else "Tab/Arrow keys to navigate")
        lines.append(footer + (" · ctrl+g to edit in Notepad" if self.selected == count else "") + " · Esc to cancel")
        if q["multiSelect"] and self.selected == count + 1:
            y, x = len(lines) - 1, 0
        if self.selected == count + (2 if q["multiSelect"] else 1):
            y, x = len(lines) - 3, 0
        return dict(text="\n".join(lines), columns=self.width, rows=len(lines), clipped=False, cursor=dict(x=x, y=y))

    def key(self, code, character):
        self.keys.append(code)
        if self.frozen:
            return
        qs = self.questions
        if self.step == len(qs):
            if code in (0x26, 0x28):
                self.review_cancel = code == 0x28
            elif code == 0x0D and not self.review_cancel:
                self.done = True
            else:
                raise AssertionError("unexpected review key")
            return
        q = qs[self.step]
        count = len(q["options"])
        last = count + (2 if q["multiSelect"] else 1)
        if code in (0x26, 0x28):
            self.selected = max(0, min(last, self.selected + (1 if code == 0x28 else -1)))
            return
        if q["multiSelect"] and self.selected <= count:
            if code in (0x20, 0x0D):
                self.checked.symmetric_difference_update([self.selected])
                return
        if code == 0x0D and self.selected != last:
            if q["multiSelect"]:
                value = [o["label"] for index, o in enumerate(q["options"]) if index in self.checked] + ([self.custom] if count in self.checked else [])
            else:
                value = [q["options"][self.selected]["label"] if self.selected < count else self.custom]
            assert value and all(value), value
            self.answers[self.step] = value
            self.step += 1
            self.selected, self.checked, self.custom = 0, set(), ""
            if len(qs) == 1 and not q["multiSelect"]:
                self.done = True
            return
        raise AssertionError("unexpected wizard key")

    def type_text(self, value):
        q = self.questions[self.step]
        assert self.selected == len(q["options"]) and not self.custom
        self.custom = value
        if q["multiSelect"]:
            self.checked.add(self.selected)
        return len(value) * 2

    def answer(self, values):
        found = m.discover(self.capture())
        assert found and found["phase"] == "question", found
        return m.run(card(found), {"question-0": values}, self.capture, self.key, self.type_text, lambda: None, step=True)

    def confirm(self):
        found = m.discover(self.capture())
        assert found and found["phase"] == "review", found
        return m.run_review(found["entries"], self.capture, self.key, lambda: None)


class Steps(unittest.TestCase):
    def test_single_question_is_answered_in_one_step(self):
        wizard = Wizard([question("选择哪个方案？", ["方案A", "方案B", "方案C"], header="方案")])
        self.assertEqual(m.discover(wizard.capture())["header"], "方案")
        self.assertEqual(wizard.answer(["方案C"])["next"], "gone")
        self.assertEqual(wizard.answers, {0: ["方案C"]})
        self.assertEqual(wizard.keys, [0x28, 0x28, 0x0D])

    def test_three_questions_then_review_with_custom_text_and_multi_select(self):
        wizard = Wizard([question("Which color should it use?", ["Red", "Green"], header="Color"),
                         question("需要哪些功能？", ["功能一", "功能二", "功能三"], True, header="功能"),
                         question("还有什么要求？", ["没有"], header="其他")])
        self.assertEqual(wizard.answer(["Green"])["next"], "question")
        found = m.discover(wizard.capture())
        self.assertEqual([tab["answered"] for tab in found["tabs"]], [True, False, False])
        self.assertEqual(wizard.answer(["功能一", "功能三", "再加一个导出"])["next"], "question")
        self.assertEqual(wizard.answer(["手机上填写的回答"])["next"], "review")
        self.assertEqual(wizard.answers, {0: ["Green"], 1: ["功能一", "功能三", "再加一个导出"], 2: ["手机上填写的回答"]})
        review = m.discover(wizard.capture())
        self.assertEqual([entry["answer"] for entry in review["entries"]], ["Green", "功能一, 功能三, 再加一个导出", "手机上填写的回答"])
        wizard.review_cancel = True
        before = len(wizard.keys)
        self.assertEqual(wizard.confirm()["next"], "gone")
        self.assertEqual(wizard.keys[before:], [0x26, 0x0D])
        self.assertTrue(wizard.done)

    def test_wrapped_question_and_descriptions_keep_their_labels(self):
        text = "这是一个很长的问题，" * 9 + "到底选哪个？"
        wizard = Wizard([question(text, ["短标签", "另一个"], header="长题")], width=64)
        found = m.discover(wizard.capture())
        self.assertEqual(found["question"], text)
        self.assertEqual([item["label"] for item in found["options"]], ["短标签", "另一个"])
        self.assertEqual(wizard.answer(["另一个"])["next"], "gone")

    def test_step_that_does_not_leave_the_screen_is_reported_as_uncertain(self):
        wizard = Wizard([question("选择哪个方案？", ["方案A", "方案B"])])
        found = m.discover(wizard.capture())
        wizard.selected = 1
        wizard.frozen = True
        with self.assertRaises(m.QuestionError) as caught:
            m.run(card(found), {"question-0": ["方案B"]}, wizard.capture, wizard.key, wizard.type_text, lambda: None, deadline_seconds=1, step=True)
        self.assertEqual(caught.exception.code, "QUESTION_TRANSITION_UNCONFIRMED")
        self.assertTrue(caught.exception.uncertain)
        self.assertEqual(wizard.keys, [0x0D])

    def test_one_step_never_confirms_a_review_and_accepts_only_one_question(self):
        wizard = Wizard([question("需要哪些功能？", ["功能一", "功能二"], True)])
        found = m.discover(wizard.capture())
        self.assertEqual(wizard.answer(["功能二"])["next"], "review")
        before = len(wizard.keys)
        with self.assertRaises(m.QuestionError) as caught:
            m.run(card(found), {"question-0": ["功能二"]}, wizard.capture, wizard.key, wizard.type_text, lambda: None, step=True)
        self.assertEqual(caught.exception.code, "QUESTION_LAYOUT_UNCONFIRMED")
        self.assertEqual(len(wizard.keys), before)
        two = dict(card(found), questions=card(found)["questions"] + [dict(card(found)["questions"][0], id="question-1")])
        with self.assertRaises(m.QuestionError) as caught:
            m.run(two, {"question-0": ["功能二"], "question-1": ["功能二"]}, wizard.capture, wizard.key, wizard.type_text, lambda: None, step=True)
        self.assertEqual(caught.exception.code, "QUESTION_REQUEST_INVALID")
        self.assertEqual(wizard.confirm()["next"], "gone")

    def test_whole_card_driver_still_answers_the_new_layout(self):
        qs = [question("Which color should it use?", ["Red", "Green"], header="Color"), question("需要哪些功能？", ["功能一", "功能二"], True, header="功能")]
        wizard = Wizard(qs)
        whole = {"requestId": "toolu_layout_fixture", "questions": [dict(id="question-" + str(index), header=q["header"], question=q["question"],
                 multiSelect=q["multiSelect"], options=[dict(label=o["label"]) for o in q["options"]]) for index, q in enumerate(qs)]}
        result = m.run(whole, {"question-0": ["Green"], "question-1": ["功能一", "功能二"]}, wizard.capture, wizard.key, wizard.type_text, lambda: None)
        self.assertTrue(result["submitted"] and wizard.done)
        self.assertEqual(wizard.answers, {0: ["Green"], 1: ["功能一", "功能二"]})


unittest.main()
