"""Synthetic helper for tests/native-runner.test.cjs: warns, then answers."""
import json
import sys
import warnings

# Pipes use the ANSI code page by default on Windows: read UTF-8 bytes and
# answer in ASCII-escaped JSON, as the real helpers do.
request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
warnings.warn("synthetic warning that must never reach stderr", UserWarning)
sys.stdout.write(json.dumps({"ok": True, "echo": request["value"], "isolated": bool(sys.flags.isolated),
                             "bytecode": not sys.dont_write_bytecode}))
