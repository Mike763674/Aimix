"""Pure recognizer for the exact selected-project trust menu."""
import os
import re

def folded(value):
    return os.path.normcase(os.path.normpath(value))


def project_trust_choice(screen, project):
    """Recognize only the active first-run trust choice for the exact path."""
    if screen.get("clipped") or not isinstance(screen.get("cursor"), dict): return False
    lines = screen.get("text", "").split("\n")
    y = screen["cursor"].get("y")
    if type(y) is not int or not 0 <= y < len(lines): return False
    selected = lines[y].strip()
    yes_pattern = r"(?:Yes,?\s*(?:I trust this (?:folder|project)|proceed|trust (?:this )?(?:folder|project)))"
    no_pattern = r"No,?\s*(?:exit|cancel)"
    selected_yes = bool(re.fullmatch(r"[>❯›]\s*(?:[12][.)]\s*)?" + yes_pattern, selected, re.I))
    selected_no = bool(re.fullmatch(r"[>❯›]\s*(?:[12][.)]\s*)?" + no_pattern, selected, re.I))
    if not selected_yes and not selected_no: return False
    yes_row = y if selected_yes else next((i for i in range(max(0, y-2), min(len(lines), y+3)) if re.fullmatch(r"\s*(?:[12][.)]\s*)?"+yes_pattern+r"\s*", lines[i], re.I)), None)
    no_row = y if selected_no else next((i for i in range(max(0, y-2), min(len(lines), y+3)) if re.fullmatch(r"\s*(?:[12][.)]\s*)?"+no_pattern+r"\s*", lines[i], re.I)), None)
    if yes_row is None or no_row is None or abs(yes_row-no_row) != 1: return False
    nearby = lines[max(0, y - 18):min(len(lines), y + 5)]
    text = "\n".join(nearby)
    if not re.search(r"(?:Do you trust (?:the )?(?:files|content) in this (?:folder|directory)|(?:Is this|is this) (?:a |the )?(?:project|folder).{0,100}(?:trust|created)|(?:trust (?:this|the) (?:folder|project)))", text, re.I): return False
    menu_end = max(yes_row, no_row)
    if not any("Enter to confirm" in row or "Enter to continue" in row for row in lines[menu_end+1:menu_end+5]): return False
    wanted = folded(project)
    for start in range(max(0, y - 18), y):
        first = lines[start].strip()
        if not re.match(r"^[A-Za-z]:[\\/]", first): continue
        joined = first
        for end in range(start, min(y, start + 6)):
            if end > start: joined += lines[end].strip()
            if folded(joined) == wanted: return {"selected": "yes" if selected_yes else "no", "yesRow": yes_row, "noRow": no_row}
    return False


def project_trust_prompt(screen, project):
    return bool(project_trust_choice(screen, project))


