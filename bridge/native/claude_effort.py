"""Recognize the observed effort/cache confirmation for one explicit level."""
import re

LEVELS = ("low", "medium", "high", "xhigh", "max", "auto")

def confirmation(screen, level):
    if level not in LEVELS or screen.get("clipped") or not isinstance(screen.get("cursor"), dict): return None
    lines = screen.get("text", "").split("\n"); y = screen["cursor"].get("y")
    if type(y) is not int or not 0 <= y < len(lines): return None
    yes = re.compile(r"\s*([>❯›])?\s*1\.\s*Yes, switch to " + level + r"\s*")
    no = re.compile(r"\s*([>❯›])?\s*2\.\s*No, go back\s*")
    yes_row = next((i for i,line in enumerate(lines) if yes.fullmatch(line)), None)
    no_row = next((i for i,line in enumerate(lines) if no.fullmatch(line)), None)
    if yes_row is None or no_row != yes_row + 1: return None
    if not ((y == yes_row and yes.fullmatch(lines[y])[1]) or (y == no_row and no.fullmatch(lines[y])[1])): return None
    above = " ".join(lines[max(0, yes_row-10):yes_row])
    if "Change effort level?" not in above or "Switching to " + level + " means the full history gets re-read" not in above: return None
    return {"selected": "yes" if y == yes_row else "no", "level": level}
