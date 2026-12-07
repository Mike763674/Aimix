"""State-machine fixtures for Claude Code's visible AskUserQuestion controls.

No Claude process, account, or network is used. The model follows the shipped
2.1.304 multi-select transitions, including its non-cursor-declaring Submit
button and custom input which selects Other while typing.
"""
import importlib.util
import sys
import unittest

spec = importlib.util.spec_from_file_location("questions", sys.argv.pop(1))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def question(index, text, labels, multi=False):
    return dict(id="question-" + str(index), header="Question " + str(index + 1),
                question=text, options=[dict(label=label) for label in labels], multiSelect=multi)


class Wizard:
    def __init__(self, questions, answers, visible=9, wrapped=False, review_cancel=False):
        self.card = dict(requestId="toolu_native_layout_fixture", questions=questions)
        self.answers = answers
        self.step = self.selected = self.scroll = 0
        self.checked = set()
        self.custom = ""
        self.done = False
        self.visible = visible
        self.wrapped = wrapped
        self.keys = []
        self.submitted = []
        self.review_cancel = review_cancel
        self.wrong_review = False

    def capture(self):
        if self.done:
            return dict(text="Task resumed", columns=100, rows=1, clipped=False, cursor=dict(x=0, y=0))
        qs = self.card["questions"]
        if self.step == len(qs):
            lines = ["Review your answers", ""]
            for q in qs:
                cut = len(q["question"]) // 2 if self.wrapped else len(q["question"])
                lines += [" ● " + q["question"][:cut], "   " + q["question"][cut:]]
                values = self.answers[q["id"]]
                value = m.answer_text(values, q["multiSelect"])
                if self.wrong_review:
                    value += " changed"
                cut = len(value) // 2 if self.wrapped else len(value)
                lines += ["   → " + value[:cut], "     " + value[cut:]]
            lines += ["", "Ready to submit your answers?",
                      ("  " if self.review_cancel else "❯ ") + "1. Submit answers",
                      ("❯ " if self.review_cancel else "  ") + "2. Cancel"]
            return dict(text="\n".join(lines), columns=100, rows=len(lines), clipped=False,
                        cursor=dict(x=0, y=len(lines) - (1 if self.review_cancel else 2)))
        q = qs[self.step]
        count = len(q["options"])
        lines = ["← ☐ Q1 · ☐ Q2 ✔ Submit →"]
        cut = len(q["question"]) // 2 if self.wrapped else len(q["question"])
        lines += ["│ " + q["question"][:cut], "│ " + q["question"][cut:], ""]
        end = min(count + 1, self.scroll + self.visible)
        y, x = 0, 0
        for index in range(self.scroll, end):
            label = q["options"][index]["label"] if index < count else self.custom or "Type something."
            pointer = "❯ " if self.selected == index else "↑ " if index == self.scroll and self.scroll > 0 else "↓ " if index == end - 1 and end <= count else "  "
            check = "[✓] " if index in self.checked else "[ ] "
            prefix = pointer + str(index + 1) + ". " + (check if q["multiSelect"] else "")
            cut = len(label) // 2 if self.wrapped and (index < count or self.custom) else len(label)
            if self.selected == index:
                y, x = len(lines), len(prefix) if index == count else 0
            lines.append(prefix + label[:cut])
            if cut < len(label):
                lines.append(" " * len(prefix) + label[cut:])
                if self.selected == count:
                    y, x = len(lines) - 1, len(prefix) + len(label[cut:])
        if q["multiSelect"]:
            # Shipped Next/Submit has its own focus pointer and does not call
            # declareCursor, so the native cursor can remain on the first row.
            lines.append(("❯ " if self.selected == count + 1 else "  ") + ("Submit" if self.step == len(qs) - 1 else "Next"))
        lines += ["─────────────", "  " + str(count + 2) + ". Chat about this"]
        footer = "Enter to select · " + ("↑/↓ to navigate" if len(qs) == 1 else "Tab/Arrow keys to navigate")
        if self.selected == count:
            footer += " · Ctrl+G to edit in VS Code"
        lines += [footer + " · Esc to cancel"]
        return dict(text="\n".join(lines), columns=100, rows=len(lines), clipped=False, cursor=dict(x=x, y=y))

    def key(self, code, character):
        self.keys.append(code)
        if self.step == len(self.card["questions"]):
            if code == 0x26 and self.review_cancel:
                self.review_cancel = False
            elif code == 0x0D and not self.review_cancel:
                self.done = True
            else:
                raise AssertionError("unexpected review key")
            return
        q = self.card["questions"][self.step]
        count = len(q["options"])
        if code in (0x26, 0x28):
            self.selected += 1 if code == 0x28 else -1
            if self.selected <= count:
                if self.selected < self.scroll:
                    self.scroll = self.selected
                if self.selected >= self.scroll + self.visible:
                    self.scroll = self.selected - self.visible + 1
            return
        if q["multiSelect"] and self.selected <= count:
            # In the real CLI Enter on a non-submit row toggles it. It does not
            # advance; the old driver incorrectly pressed Enter after typing.
            if code in (0x20, 0x0D):
                self.checked.symmetric_difference_update([self.selected])
                return
        if code == 0x0D:
            expected = self.answers[q["id"]]
            if q["multiSelect"]:
                actual = [o["label"] for index, o in enumerate(q["options"]) if index in self.checked]
                if count in self.checked:
                    actual.append(self.custom)
            else:
                actual = [q["options"][self.selected]["label"] if self.selected < count else self.custom]
            assert actual == expected, (actual, expected)
            self.submitted.append(actual)
            self.step += 1
            self.selected = self.scroll = 0
            self.custom = ""
            self.checked = set()
            if len(self.card["questions"]) == 1 and not q["multiSelect"]:
                self.done = True
            return
        raise AssertionError("unexpected wizard key")

    def type_text(self, value):
        q = self.card["questions"][self.step]
        assert self.selected == len(q["options"]) and not self.custom
        self.custom = value
        if q["multiSelect"]:
            self.checked.add(self.selected)
        return len(value) * 2

    def run(self):
        result = m.run(self.card, self.answers, self.capture, self.key, self.type_text, lambda: None)
        assert result["submitted"] and self.done


class QuestionCases(unittest.TestCase):
    def test_custom_footer_and_single_immediate_submission(self):
        q = question(0, "Choose an answer?", ["Red", "Green"])
        wizard = Wizard([q], {q["id"]: ["自己的中文回答"]})
        wizard.run()
        self.assertEqual(wizard.keys.count(0x0D), 1)

    def test_multi_custom_uses_submit_button_and_exact_quoted_review(self):
        qs = [question(0, "需要哪些改动？", ['One, two', 'Quote "label"', 'Other choice'], True),
              question(1, "然后怎么做？", ['Continue', 'Stop'])]
        answers = {"question-0": ['One, two', 'Quote "label"', '附加中文回答'], "question-1": ['Continue']}
        wizard = Wizard(qs, answers, wrapped=True, review_cancel=True)
        wizard.run()
        # Two question advances plus final review; custom input gets no Enter.
        self.assertEqual(wizard.keys.count(0x0D), 3)
        self.assertEqual(wizard.keys.count(0x20), 2)

    def test_long_menu_scrolls_and_matches_original_numbers(self):
        q = question(0, "Which options should this use?", ["Choice " + str(i) for i in range(7)], True)
        answers = {q["id"]: ["Choice 0", "Choice 6"]}
        wizard = Wizard([q], answers, visible=3)
        wizard.run()
        self.assertEqual(wizard.keys.count(0x20), 2)
        self.assertEqual(wizard.keys.count(0x0D), 2)

    def test_custom_existing_content_is_not_cleared(self):
        q = question(0, "Choose an answer?", ["Red", "Green"])
        wizard = Wizard([q], {q["id"]: ["new text"]})
        wizard.selected = 2
        wizard.custom = "original draft"
        with self.assertRaises(m.QuestionError) as caught:
            wizard.run()
        self.assertEqual(caught.exception.code, "QUESTION_CUSTOM_NOT_EMPTY")
        self.assertEqual(wizard.keys, [])
        self.assertEqual(wizard.custom, "original draft")

    def test_changed_review_is_never_submitted(self):
        q = question(0, "Choose an answer?", ["Red", "Green"], True)
        wizard = Wizard([q], {q["id"]: ["Red"]})
        wizard.step = 1
        wizard.wrong_review = True
        with self.assertRaises(m.QuestionError):
            wizard.run()
        self.assertEqual(wizard.keys, [])

    def test_wrong_question_and_permission_footer_refuse_input(self):
        q = question(0, "Choose an answer?", ["Red", "Green"])
        wizard = Wizard([q], {q["id"]: ["Red"]})
        for old, new in [(q["question"], "Permission required?"), ("Enter to select", "Enter to approve"), ("1. Red", "1. Blue")]:
            screen = wizard.capture()
            screen["text"] = screen["text"].replace(old, new)
            self.assertIsNone(m.inspect(screen, wizard.card))


unittest.main()
