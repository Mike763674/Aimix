"""Resident identity checks for live Claude windows.

The bridge re-verifies each bound window's process identity every few
seconds. A fresh helper per check costs about 70 ms of interpreter startup;
this worker answers the same requests through console_bridge.execute(), one
JSON line in and one JSON line out per request, for as long as its stdin
stays open (it ends with the bridge).

Only operation "identify" is accepted. It opens the target process for a
query, compares its executable and creation time with the binding and closes
it again: no console is attached, nothing is typed, read from a screen or
written. Any malformed or oversized line ends the worker; the bridge starts a
new one for the next check.

Request:  {"serial": <int>, "request": {<console_bridge identify request>}}
Answer:   {"serial": <int>, "result": {<console_bridge answer>}}
"""
import importlib.util
import json
import sys
from pathlib import Path

_spec = importlib.util.spec_from_file_location("aimix_console_bridge", Path(__file__).with_name("console_bridge.py"))
bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bridge)


def answer(request):
    if not isinstance(request, dict) or request.get("operation") != "identify":
        return {"ok": False, "code": "INVALID_OPERATION", "reason": "常驻核对只接受身份查询。"}
    try:
        return bridge.execute(request)
    except bridge.BridgeError as error:
        return {"ok": False, "code": error.code, "reason": error.reason, **error.details}
    except Exception:
        return {"ok": False, "code": "HELPER_ERROR", "reason": "身份核对未完成。"}


def main():
    stdin, stdout = sys.stdin.buffer, sys.stdout.buffer
    while True:
        raw = stdin.readline(bridge.MAX_REQUEST_BYTES + 1)
        if not raw:
            return 0
        if len(raw) > bridge.MAX_REQUEST_BYTES or not raw.endswith(b"\n"):
            return 2
        try:
            frame = json.loads(raw.decode("utf-8"), object_pairs_hook=bridge.unique_object)
        except (ValueError, UnicodeError):
            return 2
        serial = frame.get("serial") if isinstance(frame, dict) else None
        if not isinstance(serial, int) or isinstance(serial, bool) or serial < 1 or set(frame) != {"serial", "request"}:
            return 2
        stdout.write((json.dumps({"serial": serial, "result": answer(frame["request"])}, ensure_ascii=True) + "\n").encode("ascii"))
        stdout.flush()


if __name__ == "__main__":
    sys.exit(main())
