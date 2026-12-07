"""Exact AskUserQuestion recognizer and bounded, observed menu interactions.

No permission dialogs, generic key API, shell commands or default acceptance.
The caller supplies only the transcript-verified questions and explicit answers.
"""
import re
import time
import json


class QuestionError(Exception):
    def __init__(self, code, message, uncertain=False):
        super().__init__(message)
        self.code, self.uncertain = code, uncertain


def norm(text):
    return re.sub(r"\s+", " ", str(text)).strip()


# A legacy Windows console draws the CLI's tick as U+221A and its pointer as
# ">"; Unicode terminals use the heavier glyphs. Both are the same controls.
OPTION_ROW = re.compile(r"\s*([❯›>↑↓])?\s*(\d+)\.\s*(?:\[([ xX✓✔√])\]\s*)?(.*?)\s*")
TICK_SUFFIX = re.compile(r"\s+[✓✔√]$")
SEPARATOR = re.compile(r"\s*[─━]{8,}\s*")
TAB_CHIP = re.compile(r"(?:\[([ ×xX✓✔√])\]|([☐☒☑]))\s+(.*?)(?=\s{2,}(?:\[[ ×xX✓✔√]\]|[☐☒☑])\s|\s{2,}[√✓✔]\s+Submit\s*$|\s*$)")


def numbered_rows(lines, footer):
    """Numbered menu rows above the footer, as (row index, match) pairs.

    The question and the option descriptions are free text and can begin with
    digits and a dot themselves ("0.20.5 测试：…", "2.1 版起…"). The rows of a
    menu keep their numbers in one column (or share the dot's column when the
    numbers are padded), while the question starts at the left edge and a
    description sits deeper. Only lines aligned with the bottom-most numbered
    line are therefore rows; text in any other column never is.
    """
    found = []
    for i in range(max(0, footer - 160), footer):
        match = OPTION_ROW.fullmatch(lines[i])
        if match:
            found.append((i, match))
    if not found:
        return []
    start, dot = found[-1][1].start(2), found[-1][1].end(2)
    return [(i, match) for i, match in found if match.start(2) == start or match.end(2) == dot]


def joined(parts, expected, exact_spacing=False):
    """Match exact displayed text with either word- or cell-wrapped line breaks."""
    clean = str.strip if exact_spacing else norm
    target = clean(expected)
    values = {""}
    for part in parts:
        part = clean(part)
        if not part:
            continue
        values = {candidate for value in values for candidate in
                  ((value + " " + part).strip(), value + part) if target.startswith(candidate)}
        if not values:
            return False
    return target in values


def content(line):
    return re.sub(r"^\s*[│┃]\s?", "", line).strip()


def answer_text(values, multi):
    # Claude's multi-select formatter quotes values containing commas/quotes.
    return ", ".join(json.dumps(v, ensure_ascii=False) if ', ' in v or '"' in v else v for v in values) if multi else values[0]


def menu_footer(line):
    parts = [norm(part).lower() for part in line.split("·")]
    if not parts or parts[0] != "enter to select":
        return False
    if not any(part in ("↑/↓ to navigate", "↑↓ to navigate", "tab/arrow keys to navigate") for part in parts):
        return False
    if "esc to cancel" not in parts:
        return False
    return all(part in ("enter to select", "↑/↓ to navigate", "↑↓ to navigate", "tab/arrow keys to navigate", "esc to cancel") or
               re.fullmatch(r"ctrl\+g to edit in .{1,100}", part) for part in parts)


def validate(card, answers=None):
    if not isinstance(card, dict) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,199}", card.get("requestId", "")):
        raise QuestionError("QUESTION_REQUEST_INVALID", "问题请求身份无效。")
    questions = card.get("questions")
    if not isinstance(questions, list) or not 1 <= len(questions) <= 4:
        raise QuestionError("QUESTION_REQUEST_INVALID", "问题数量无效。")
    ids = set()
    for q in questions:
        if not isinstance(q, dict) or not re.fullmatch(r"question-[0-3]", q.get("id", "")) or q["id"] in ids:
            raise QuestionError("QUESTION_REQUEST_INVALID", "题目身份无效。")
        ids.add(q["id"])
        for name, limit in (("question", 2000), ("header", 40)):
            value = q.get(name)
            if not isinstance(value, str) or not value.strip() or len(value) > limit or any(ord(c) < 32 for c in value):
                raise QuestionError("QUESTION_REQUEST_INVALID", "题目文本无效。")
        options = q.get("options")
        if not isinstance(options, list) or not 1 <= len(options) <= 8 or type(q.get("multiSelect")) is not bool:
            raise QuestionError("QUESTION_REQUEST_INVALID", "题目选项无效。")
        labels = [item.get("label") if isinstance(item, dict) else None for item in options]
        if any(not isinstance(v, str) or not v.strip() or len(v) > 300 or any(ord(c) < 32 for c in v) for v in labels) or len(set(labels)) != len(labels):
            raise QuestionError("QUESTION_REQUEST_INVALID", "选项文本无效。")
        if answers is not None:
            values = answers.get(q["id"]) if isinstance(answers, dict) else None
            if not isinstance(values, list) or not 1 <= len(values) <= (8 if q["multiSelect"] else 1) or any(not isinstance(v, str) or not v.strip() or len(v) > 1000 or any(ord(c) < 32 for c in v) for v in values) or len(set(values)) != len(values):
                raise QuestionError("QUESTION_ANSWERS_INVALID", "需要明确的单行回答。")
            if len([v for v in values if v not in labels]) > 1:
                raise QuestionError("QUESTION_ANSWERS_INVALID", "每道题最多一条自定义回答。")
    if answers is not None and set(answers) != ids:
        raise QuestionError("QUESTION_ANSWERS_INVALID", "本次问题和回答不匹配。")


def inspect(screen, card, answers=None):
    if not isinstance(screen, dict) or screen.get("clipped") or not isinstance(screen.get("cursor"), dict):
        return None
    lines = screen.get("text", "").split("\n")
    y = screen["cursor"].get("y")
    if type(y) is not int or not 0 <= y < len(lines):
        return None
    review = active_review(lines, y)
    if review:
        entries, _, selected = review
        if len(entries) != len(card["questions"]):
            return None
        for (question_rows, answer_rows), q in zip(entries, card["questions"]):
            if not joined(question_rows, q["question"], exact_spacing=True):
                return None
            if answers is not None and not joined(answer_rows, answer_text(answers[q["id"]], q["multiSelect"]), exact_spacing=True):
                return None
        return {"phase": "review", "selectedRow": y, "selected": selected}
    footers = [i for i, line in enumerate(lines) if menu_footer(line)]
    if not footers or any(line.strip() for line in lines[footers[-1] + 1:]):
        return None
    footer = footers[-1]
    # Stop at the last current wizard separator. Question/label text must match
    # the transcript, and the option's original number is retained when the CLI
    # scrolls a long menu. Arrow markers indicate hidden options, not selections.
    candidates = [{"row": i, "number": int(match[2]), "pointed": match[1] in ("❯", "›", ">"),
                   "scroll": match[1] in ("↑", "↓"), "checkbox": match[3] is not None,
                   "checked": match[3] not in (None, " "), "label": TICK_SUFFIX.sub("", match[4]).strip()}
                  for i, match in numbered_rows(lines, footer)]
    if not candidates:
        return None
    # The numbered Chat-about-this entry is not an answer and can follow Next.
    chat = candidates[-1] if candidates[-1]["label"] == "Chat about this" else None
    rows = candidates[:-1] if chat else candidates
    resets = [i for i in range(1, len(rows)) if rows[i]["number"] <= rows[i - 1]["number"]]
    if resets:
        rows = rows[resets[-1]:]
    for q in card["questions"]:
        count = len(q["options"])
        if not rows or len(rows) > count + 1 or any(not 1 <= row["number"] <= count + 1 for row in rows):
            continue
        if [row["number"] for row in rows] != list(range(rows[0]["number"], rows[-1]["number"] + 1)):
            continue
        if chat and chat["number"] != count + 2:
            continue
        next_rows = [i for i in range(rows[0]["row"], footer) if re.fullmatch(r"\s*([❯›>]\s*)?(?:Next|Submit)\s*", lines[i])]
        if len(next_rows) > 1 or bool(next_rows) != q["multiSelect"]:
            continue
        row_end = min(next_rows + ([chat["row"]] if chat else []) + [footer])
        prefix = lines[max(0, rows[0]["row"] - 60):rows[0]["row"]]
        found_question = False
        for start in range(len(prefix)):
            for end in range(start + 1, len(prefix) + 1):
                if joined([content(line) for line in prefix[start:end]], q["question"]):
                    found_question = True; break
            if found_question:
                break
        if not found_question:
            continue
        matched = [None] * (count + 1)
        custom_value, custom_present = None, False
        valid = True
        for index, row in enumerate(rows):
            number = row["number"] - 1
            end = rows[index + 1]["row"] if index + 1 < len(rows) else row_end
            continuation = [content(line) for line in lines[row["row"] + 1:end]]
            # Separators delimit the separate Chat-about-this control.
            continuation = [line for line in continuation if line and not re.fullmatch(r"[─━-]{3,}", line)]
            if number < count:
                if row["checkbox"] != q["multiSelect"]:
                    valid = False; break
                label = q["options"][number]["label"]
                if not any(joined([row["label"]] + continuation[:length], label) for length in range(len(continuation) + 1)):
                    valid = False; break
            else:
                if row["checkbox"] != q["multiSelect"]:
                    valid = False; break
                custom_present = True
                if row["label"] not in ("Type something", "Type something.") or continuation:
                    if answers is not None:
                        custom = [v for v in answers[q["id"]] if v not in [item["label"] for item in q["options"]]]
                        if custom and joined([row["label"]] + continuation, custom[0]):
                            custom_value = custom[0]
                        else:
                            custom_value = norm(" ".join([row["label"]] + continuation))
                    else:
                        custom_value = norm(" ".join([row["label"]] + continuation))
                    if not custom_value or len(custom_value) > 1000:
                        valid = False; break
                row["endRow"] = end - 1
            matched[number] = row
        if not valid:
            continue
        pointed = [row for row in rows if row["pointed"]]
        next_selected = next((i for i in next_rows if re.match(r"\s*[❯›>]", lines[i])), None)
        chat_selected = chat is not None and chat["pointed"]
        if len(pointed) + (next_selected is not None) + chat_selected != 1:
            continue
        if pointed:
            selected = pointed[0]["number"] - 1
            if selected == count:
                if not pointed[0]["row"] <= y <= pointed[0].get("endRow", pointed[0]["row"]):
                    continue
            elif pointed[0]["row"] != y:
                continue
        elif next_selected is not None:
            # This CLI button does not declare a cursor. Its unique visible
            # focus pointer, exact question, and checked options identify it.
            selected = count + 1
        elif chat_selected:
            selected = count + (2 if q["multiSelect"] else 1)
        else:
            continue
        return {"phase": "question", "questionId": q["id"], "question": q, "rows": matched, "selected": selected,
                "customIndex": count, "customValue": custom_value, "customPresent": custom_present,
                "advanceRow": next_rows[0] if next_rows else None, "cursor": screen["cursor"], "lines": lines}
    return None


def smart_join(parts):
    """Join wrapped display rows; a space only between two Latin-script runs."""
    text = ""
    for part in (value.strip() for value in parts):
        if not part:
            continue
        if text and text[-1].isascii() and part[0].isascii():
            text += " "
        text += part
    return text


def parse_tabs(line):
    """Header chips of the wizard: one per question, never the active tab."""
    text = line.strip()
    several = re.fullmatch(r"←\s+(.*?)\s+→", text)
    inner = several[1] if several else text
    if not several and not re.match(r"(?:\[[ ×xX✓✔√]\]|[☐☒☑])\s+\S", inner):
        return None
    tabs = []
    for chip in TAB_CHIP.finditer(inner):
        header = norm(chip[3])
        if not header or len(header) > 40:
            return None
        tabs.append({"header": header, "answered": (chip[1] or chip[2]) not in (" ", "☐")})
    return tabs if 1 <= len(tabs) <= 4 and (several or len(tabs) == 1) else None


def active_review(lines, y):
    """Read the live AskUserQuestion review, retaining soft-wrapped rows."""
    reviews = [i for i, line in enumerate(lines) if content(line) == "Review your answers"]
    if not reviews:
        return None
    review = reviews[-1]
    ready = [i for i in range(review + 1, len(lines)) if content(lines[i]) == "Ready to submit your answers?"]
    if len(ready) != 1 or any("You have not answered all questions" in line for line in lines[review:ready[0]]):
        return None
    buttons = [i for i in range(ready[0] + 1, len(lines)) if lines[i].strip()]
    if len(buttons) != 2:
        return None
    row, cancel = buttons
    if not (re.fullmatch(r"\s*[❯›>]?\s*1\.\s*Submit answers\s*", lines[row]) and
            re.fullmatch(r"\s*[❯›>]?\s*2\.\s*Cancel\s*", lines[cancel])):
        return None
    pointed = [i for i in (row, cancel) if re.match(r"\s*[❯›>]", lines[i])]
    # Only the live review at the bottom of the window, never one in scrollback.
    if pointed != [y]:
        return None
    # 2.1.326 puts a left border around multiline display questions, including
    # the bullet on their first row. The answer remains outside that border.
    starts = [i for i in range(review + 1, ready[0]) if re.match(r"[●•]\s+", content(lines[i]))]
    if not 1 <= len(starts) <= 4:
        return None
    entries = []
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else ready[0]
        arrow = next((i for i in range(start + 1, end) if lines[i].strip().startswith("→ ")), None)
        if arrow is None:
            return None
        question = [content(lines[start])[1:].strip()] + [content(line) for line in lines[start + 1:arrow]]
        # Unlike the question gutter, a bar within a wrapped answer is text.
        answer = [lines[arrow].strip()[2:]] + [line.strip() for line in lines[arrow + 1:end]]
        if not answer[0] or not 1 <= len(smart_join(question)) <= 2000 or len(smart_join(answer)) > 4000:
            return None
        entries.append((question, answer))
    tabs = None
    for i in range(review - 1, max(-1, review - 4), -1):
        if lines[i].strip():
            tabs = parse_tabs(lines[i]); break
    # A review that omits a question is the CLI's "not all answered" state.
    if tabs is not None and (len(tabs) != len(entries) or not all(tab["answered"] for tab in tabs)):
        return None
    return entries, tabs, 0 if y == row else 1


def discover_review(lines, y):
    review = active_review(lines, y)
    if not review:
        return None
    entries, tabs, selected = review
    return {"phase": "review", "entries": [{"question": smart_join(q), "answer": smart_join(a)} for q, a in entries],
            "tabs": tabs, "selected": selected}


def discover(screen):
    """Read the visible wizard without a transcript card.

    Newer CLIs write the AskUserQuestion record only after it is answered, so
    the terminal is the only place the pending question exists. Nothing is
    returned unless the whole current layout is recognized, and a question is
    additionally confirmed by the strict card recognizer above: whatever this
    reports can be matched again, key by key, before any input.
    """
    if not isinstance(screen, dict) or screen.get("clipped") or not isinstance(screen.get("cursor"), dict):
        return None
    lines = screen.get("text", "").split("\n")
    y = screen["cursor"].get("y")
    if type(y) is not int or not 0 <= y < len(lines):
        return None
    footers = [i for i, line in enumerate(lines) if menu_footer(line)]
    if not footers or any(line.strip() for line in lines[footers[-1] + 1:]):
        return discover_review(lines, y)
    footer = footers[-1]
    candidates = [{"row": i, "number": int(match[2]), "scroll": match[1] in ("↑", "↓"),
                   "checkbox": match[3] is not None, "label": TICK_SUFFIX.sub("", match[4]).strip()}
                  for i, match in numbered_rows(lines, footer)]
    if candidates and candidates[-1]["label"] == "Chat about this":
        chat = candidates.pop()
    else:
        chat = None
    firsts = [i for i, row in enumerate(candidates) if row["number"] == 1]
    if not firsts:
        return None
    rows = candidates[firsts[-1]:]
    # Every option and the untouched custom row must be visible: a scrolled
    # menu or an existing custom draft cannot be offered as a complete card.
    if not 2 <= len(rows) <= 9 or [row["number"] for row in rows] != list(range(1, len(rows) + 1)) or any(row["scroll"] for row in rows):
        return None
    multi = rows[0]["checkbox"]
    if any(row["checkbox"] != multi for row in rows) or (chat and (chat["number"] != len(rows) + 1 or chat["checkbox"])):
        return None
    advance = [i for i in range(rows[0]["row"], footer) if re.fullmatch(r"\s*([❯›>]\s*)?(?:Next|Submit)\s*", lines[i])]
    if len(advance) != (1 if multi else 0):
        return None
    limit = min(advance + ([chat["row"]] if chat else []) + [footer])
    options = []
    for index, row in enumerate(rows):
        end = rows[index + 1]["row"] if index + 1 < len(rows) else limit
        extra = [content(line) for line in lines[row["row"] + 1:end]]
        extra = [line for line in extra if line and not re.fullmatch(r"[─━-]{3,}", line)]
        if index == len(rows) - 1:
            if row["label"] not in ("Type something", "Type something.") or extra:
                return None
            break
        description = smart_join(extra)[:600]
        if not row["label"] or len(row["label"]) > 300:
            return None
        options.append({"label": row["label"], "description": description})
    labels = [item["label"] for item in options]
    if len(set(labels)) != len(labels):
        return None
    top = next((i for i in range(rows[0]["row"] - 1, max(-1, rows[0]["row"] - 80), -1) if SEPARATOR.fullmatch(lines[i])), None)
    if top is None:
        return None
    block = lines[top + 1:rows[0]["row"]]
    head = next((i for i, line in enumerate(block) if line.strip()), None)
    if head is None:
        return None
    tabs = parse_tabs(block[head])
    if tabs is None:
        return None
    question = smart_join(content(line) for line in block[head + 1:])
    if not question or len(question) > 2000:
        return None
    header = tabs[0]["header"] if len(tabs) == 1 else None
    card = {"requestId": "screen", "questions": [{"id": "question-0", "header": header or "Question", "question": question,
                                                  "multiSelect": multi, "options": [{"label": label} for label in labels]}]}
    try:
        validate(card)
    except QuestionError:
        return None
    confirmed = inspect(screen, card)
    if not confirmed or confirmed.get("phase") != "question":
        return None
    return {"phase": "question", "header": header, "question": question, "multiSelect": multi, "options": options, "tabs": tabs}


def same_step(found, card):
    q = card["questions"][0]
    return (found.get("phase") == "question" and found["question"] == q["question"] and
            found["multiSelect"] == q["multiSelect"] and
            [item["label"] for item in found["options"]] == [item["label"] for item in q["options"]])


def validate_review(entries):
    if not isinstance(entries, list) or not 1 <= len(entries) <= 4:
        raise QuestionError("QUESTION_REQUEST_INVALID", "核对内容无效。")
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {"question", "answer"}:
            raise QuestionError("QUESTION_REQUEST_INVALID", "核对内容无效。")
        for name, limit in (("question", 2000), ("answer", 4000)):
            value = entry[name]
            if not isinstance(value, str) or not value.strip() or len(value) > limit or any(ord(c) < 32 for c in value):
                raise QuestionError("QUESTION_REQUEST_INVALID", "核对内容无效。")


def run_review(entries, capture, key, verify, deadline_seconds=10, read_status=None):
    """Confirm exactly the review the user was shown; nothing else is pressed."""
    validate_review(entries)
    deadline = time.monotonic() + deadline_seconds
    events = 0

    def matching(value):
        return bool(value) and value.get("phase") == "review" and value["entries"] == entries

    def new_wizard(value):
        # An immediately following group may replace the composer before a
        # frame can be read. A fresh question outside all reviewed questions
        # with every tab unanswered cannot be a return to this review's group.
        if (value["phase"] == "question" and not any(tab["answered"] for tab in value["tabs"]) and
                all(item["question"] != value["question"] for item in entries)):
            return "gone"

    def press(code, character="\0"):
        nonlocal events
        if time.monotonic() >= deadline: raise QuestionError("QUESTION_ANSWER_TIMEOUT", "核对界面未能及时确认，不会自动重试。", events > 0)
        verify(); key(code, character); events += 2

    for _ in range(3):
        verify()
        current = discover(capture())
        if not matching(current): raise QuestionError("QUESTION_LAYOUT_UNCONFIRMED", "原终端的核对内容与手机所见不一致，未提交。", events > 0)
        if current["selected"] != 0:
            press(0x26)
            limit = min(deadline, time.monotonic() + 2)
            while time.monotonic() < limit:
                time.sleep(0.04); verify()
                moved = discover(capture())
                if matching(moved) and moved["selected"] == 0: break
            else: raise QuestionError("QUESTION_TRANSITION_UNCONFIRMED", "按键后的目标状态尚未确认，未重复或追加按键。", True)
            continue
        press(0x0D, "\r")
        return {"eventsWritten": events, "submitted": True,
                "next": after_enter(capture, verify, deadline, True, new_wizard, read_status)}
    raise QuestionError("QUESTION_ANSWER_TIMEOUT", "核对步骤超出有界范围，不会自动重试。", events > 0)


def resumed_task(screen, status):
    """Recognize the framed composer or the original session's busy footer."""
    if not isinstance(screen, dict) or screen.get("clipped"):
        return False
    lines = screen.get("text", "").split("\n")
    if status == "busy":
        tail = [line for line in lines if line.strip()][-2:]
        if any(re.search(r"\besc to interrupt\b", line, re.IGNORECASE) for line in tail):
            return True
    cursor = screen.get("cursor") or {}
    y = cursor.get("y")
    if cursor.get("x") != 2 or type(y) is not int or not 0 < y < len(lines) - 1 or not SEPARATOR.fullmatch(lines[y - 1]):
        return False
    return bool(re.fullmatch(r"[❯›>](?:[ \u00a0].*)?", lines[y]) and SEPARATOR.fullmatch(lines[y + 1]))


def after_enter(capture, verify, deadline, allow_completion, next_phase, read_status):
    """Wait for a positively recognized next step or resumed editor, never a blank repaint."""
    limit = min(deadline, time.monotonic() + 3)
    editor_since = None
    while time.monotonic() < limit:
        time.sleep(0.04); verify()
        screen = capture()
        found = discover(screen)
        status = read_status() if read_status else None
        if read_status and status is None:
            editor_since = None
            continue
        if found:
            phase = next_phase(found)
            if phase:
                return phase
        if not found and allow_completion and status != "waiting" and resumed_task(screen, status):
            if editor_since is None:
                editor_since = time.monotonic()
            if time.monotonic() - editor_since >= 0.2:
                return "gone"
        else:
            editor_since = None
    raise QuestionError("QUESTION_TRANSITION_UNCONFIRMED", "按键后的目标状态尚未确认，未重复或追加按键。", True)


def run(card, answers, capture, key, type_text, verify, deadline_seconds=20, step=False, read_status=None):
    validate(card, answers)
    if step and len(card["questions"]) != 1:
        raise QuestionError("QUESTION_REQUEST_INVALID", "逐题作答每次只接受当前一题。")
    deadline = time.monotonic() + deadline_seconds
    checked_options = {}
    events = 0
    if step:
        verify()
        initial = discover(capture())
        if not initial or not same_step(initial, card):
            raise QuestionError("QUESTION_LAYOUT_UNCONFIRMED", "原终端问题布局与本次题目不一致，未继续按键。")

    def read():
        verify()
        value = inspect(capture(), card, answers)
        if not value: raise QuestionError("QUESTION_LAYOUT_UNCONFIRMED", "原终端问题布局与本次题目不一致，未继续按键。", events > 0)
        return value

    def press(code, character="\0"):
        nonlocal events
        if time.monotonic() >= deadline: raise QuestionError("QUESTION_ANSWER_TIMEOUT", "答题界面未能及时确认，不会自动重试。", events > 0)
        verify(); key(code, character); events += 2

    def observed(predicate, allow_gone=False):
        limit = min(deadline, time.monotonic() + 2)
        missing_since = None
        while time.monotonic() < limit:
            time.sleep(0.04); verify()
            value = inspect(capture(), card, answers)
            if value is None and allow_gone:
                if missing_since is None: missing_since = time.monotonic()
                if time.monotonic() - missing_since >= 0.16: return None
            else:
                missing_since = None
            if value is not None and predicate(value): return value
        raise QuestionError("QUESTION_TRANSITION_UNCONFIRMED", "按键后的目标状态尚未确认，未重复或追加按键。", events > 0)

    for _ in range(160):
        current = read()
        if current["phase"] == "review":
            # One visible step never confirms a review; that is its own request.
            if step: raise QuestionError("QUESTION_LAYOUT_UNCONFIRMED", "原终端已进入核对页，未继续按键。", events > 0)
            if current["selected"] != 0:
                press(0x26)
                observed(lambda value: value.get("phase") == "review" and value.get("selected") == 0)
                continue
            press(0x0D, "\r")
            return {"eventsWritten": events, "submitted": True}
        q = current["question"]
        desired = answers[q["id"]]
        labels = [item["label"] for item in q["options"]]
        custom = [value for value in desired if value not in labels]
        # Checked before any key: a character outside the BMP is not read back
        # from the console as typed, so it could never be confirmed.
        if custom and any(ord(char) > 0xFFFF or 0xD800 <= ord(char) <= 0xDFFF for char in custom[0]):
            raise QuestionError("QUESTION_REQUEST_INVALID", "自定义回答含有终端无法读回确认的字符，未输入。", events > 0)
        if current["customValue"] is not None and (not custom or norm(current["customValue"]) != norm(custom[0])):
            raise QuestionError("QUESTION_CUSTOM_NOT_EMPTY", "原问题已有不同的自定义回答，已保留原内容。", events > 0)
        if q["multiSelect"]:
            checked = checked_options.setdefault(q["id"], {})
            for i, row in enumerate(current["rows"][:len(labels)]):
                if row is not None:
                    checked[i] = row["checked"]
            mismatches = [i for i in range(len(labels)) if checked.get(i) != (labels[i] in desired)]
            target = mismatches[0] if mismatches else current["customIndex"] if custom and (not current["customPresent"] or current["customValue"] is None) else len(labels) + 1
            if target == len(labels) + 1 and current["advanceRow"] is None: raise QuestionError("QUESTION_LAYOUT_UNCONFIRMED", "未识别明确的下一题或提交选项。", events > 0)
        else:
            target = labels.index(desired[0]) if not custom else current["customIndex"]
        if current["selected"] != target:
            next_index = current["selected"] + (1 if current["selected"] < target else -1)
            press(0x28 if current["selected"] < target else 0x26)
            observed(lambda value: value.get("questionId") == q["id"] and value.get("selected") == next_index)
            continue
        if target <= current["customIndex"] and current["rows"][target] is None:
            raise QuestionError("QUESTION_LAYOUT_UNCONFIRMED", "目标选项尚未完整显示，未提交回答。", events > 0)
        if target == current["customIndex"] and custom and current["customValue"] is None:
            # Type-something is an inline editor. Only its untouched placeholder
            # and caret at the start authorize text; never clear an existing draft.
            row = current["rows"][target]
            raw = current["lines"][row["row"]]
            start = raw.index(row["label"])
            if current["cursor"].get("x") != start: raise QuestionError("QUESTION_CUSTOM_INPUT_UNCONFIRMED", "自定义回答输入位置未确认，原内容保持不变。", events > 0)
            verify(); count = type_text(custom[0]); events += count
            verified = observed(lambda value: value.get("questionId") == q["id"] and value.get("customValue") == custom[0])
            if verified.get("questionId") != q["id"] or verified.get("customValue") != custom[0]: raise QuestionError("QUESTION_CUSTOM_INPUT_UNCONFIRMED", "自定义回答尚未完整读回，未按回车。", True)
            if q["multiSelect"]:
                if not verified["rows"][target]["checked"]:
                    raise QuestionError("QUESTION_CUSTOM_INPUT_UNCONFIRMED", "自定义回答尚未确认选中，未继续提交。", True)
                # Typing selects Other automatically. Enter here toggles the
                # checkbox; leave this editor and use the explicit Next button.
                continue
        if q["multiSelect"] and target < len(labels):
            wanted = not current["rows"][target]["checked"]
            press(0x20, " ")
            observed(lambda value: value.get("questionId") == q["id"] and value.get("selected") == target and value["rows"][target]["checked"] == wanted)
            continue
        press(0x0D, "\r")
        if step:
            # A multi-question wizard must advance to another question or its
            # review. A blank repaint, or an editor opened on the desktop, does
            # not prove this step completed.
            return {"eventsWritten": events, "submitted": True,
                    "next": after_enter(capture, verify, deadline, len(initial["tabs"]) == 1,
                                        lambda found: None if same_step(found, card) else found["phase"], read_status)}
        # Single-question versions may submit immediately; the session verifies
        # the matching tool_result afterwards. Never send another key to a task.
        following = observed(lambda value: value.get("phase") == "review" or value.get("questionId") != q["id"], allow_gone=len(card["questions"]) == 1 and not q["multiSelect"])
        if following is None and len(card["questions"]) == 1:
            return {"eventsWritten": events, "submitted": True}
        if following is None: raise QuestionError("QUESTION_LAYOUT_UNCONFIRMED", "切题结果未确认，未继续按键。", True)
    raise QuestionError("QUESTION_ANSWER_TIMEOUT", "答题步骤超出有界范围，不会自动重试。", events > 0)
