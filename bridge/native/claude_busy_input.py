"""Pure editor-frame comparison for explicitly authorized busy input checks.

This does not establish an empty editor or emit any key. console_bridge retains
the actual empty-input/Ctrl+E checks, identity checks and input-queue checks.
"""


def editor_signature(screen):
    if not isinstance(screen, dict) or screen.get("clipped") or not isinstance(screen.get("text"), str):
        return None
    cursor = screen.get("cursor")
    if not isinstance(cursor, dict) or type(cursor.get("x")) is not int or type(cursor.get("y")) is not int:
        return None
    lines = screen["text"].split("\n")
    y, x = cursor["y"], cursor["x"]
    columns, rows = screen.get("columns"), screen.get("rows")
    if type(columns) is not int or type(rows) is not int or not (0 <= y < len(lines) and 0 <= x < columns) or rows < 3:
        return None

    def border(line):
        value = line.strip()
        return len(value) >= 8 and all(char in "─━" for char in value)

    upper = next((n for n in range(y - 1, -1, -1) if border(lines[n])), None)
    lower = next((n for n in range(y + 1, len(lines)) if border(lines[n])), None)
    if upper is None or lower is None or y != upper + 1 or lower - upper > 32:
        return None
    prompt = lines[y]
    if len(prompt) < 2 or prompt[0] not in (">", "❯", "›") or prompt[1] not in (" ", "\u00a0"):
        return None
    # x deliberately is not compared: Ctrl+E must be allowed to reveal the end
    # of a true draft. Its result is checked independently by console_bridge.
    ends = screen.get("rowEndColumns")
    frame_ends = tuple(ends[upper:lower + 1]) if isinstance(ends, list) and len(ends) > lower else None
    return columns, rows, tuple(lines[upper:lower + 1]), y - upper, frame_ends


def same_editor(before, after):
    original = editor_signature(before)
    return original is not None and original == editor_signature(after)


def has_editor(screen):
    """A writable framed editor, allowing text that wraps after injection."""
    if not isinstance(screen, dict) or screen.get('clipped') or not isinstance(screen.get('text'), str):
        return False
    cursor = screen.get('cursor')
    if not isinstance(cursor, dict) or type(cursor.get('y')) is not int:
        return False
    lines = screen['text'].split('\n')
    y = cursor['y']
    if not 0 <= y < len(lines):
        return False
    border = lambda line: len(line.strip()) >= 8 and all(c in '─━' for c in line.strip())
    upper = next((i for i in range(y - 1, -1, -1) if border(lines[i])), None)
    lower = next((i for i in range(y + 1, len(lines)) if border(lines[i])), None)
    if upper is None or lower is None or not upper < y < lower or lower - upper > 128:
        return False
    prompt = lines[upper + 1]
    return len(prompt) >= 2 and prompt[0] in ('>', '❯', '›') and prompt[1] in (' ', '\u00a0')
