"""Bounded, metadata-only pipe discovery for one pre-authorized Codex GUI."""

import importlib.util
import json
import os
import sys

spec = importlib.util.spec_from_file_location("aimix_codex_pipe", os.path.join(os.path.dirname(__file__), "codex_pipe_bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

MAX_ENTRIES = 4096
MAX_CANDIDATES = 64


def candidate_names(entries):
    values = []
    prefix = "codex-app-tools-"
    for index, entry in enumerate(entries):
        if index >= MAX_ENTRIES:
            bridge.fail("PIPE_DISCOVERY_LIMIT", "本机管道数量超过只读发现上限。")
        name = entry if isinstance(entry, str) else entry.name
        if name.startswith(prefix) and bridge.valid_uuid(name[len(prefix):]):
            values.append(bridge.APP_TOOLS_PREFIX + name[len(prefix):])
            if len(values) > MAX_CANDIDATES:
                bridge.fail("PIPE_DISCOVERY_LIMIT", "应用管道候选过多，未自动选择。")
    return sorted(set(values))


def run_discovery(request, win=None, entries=None):
    process = None
    try:
        if not isinstance(request, dict) or set(request) != {"pid", "executable", "createdAt"}:
            bridge.fail("INVALID_REQUEST", "只读发现必须绑定明确的桌面进程身份。")
        binding = dict(request, appToolsPipePath=bridge.APP_TOOLS_PREFIX + "00000000-0000-4000-8000-000000000000")
        bridge.validate_request({"operation": "identify", "binding": binding})
        win = win or bridge.Win32()
        process = win.open_process(binding["pid"])

        def identity():
            current = win.identity(process)
            if bridge.normalized_exe(current["exe"]) != bridge.normalized_exe(binding["executable"]) or current["createdAt"] != binding["createdAt"]:
                bridge.fail("IDENTITY_MISMATCH", "桌面进程身份在管道发现期间发生变化。")
            return {"pid": binding["pid"], **current}

        identity()
        if entries is None:
            with os.scandir("\\\\.\\pipe\\") as directory:
                names = candidate_names(directory)
        else:
            names = candidate_names(entries)
        matches = []
        for name in names:
            identity()
            result = bridge.run_request({"operation": "identifyRead", "binding": dict(binding, appToolsPipePath=name)}, win)
            if result.get("ok") and result.get("code") in ("CODEX_IDENTITY_VERIFIED", "CODEX_READ_IDENTITY_VERIFIED"):
                matches.append(name)
            elif result.get("code") not in ("PIPE_UNAVAILABLE", "PIPE_IDENTITY_MISMATCH", "PIPE_IDENTITY_UNAVAILABLE"):
                bridge.fail(result.get("code", "PIPE_DISCOVERY_FAILED"), "原桌面管道身份未能核对。")
        return {"ok": True, "code": "CODEX_PIPE_CANDIDATES", "identity": identity(), "pipePaths": matches,
                "acknowledged": False, "uncertain": False}
    except bridge.PipeError as failure:
        return {"ok": False, "code": failure.code, "acknowledged": False, "uncertain": False}
    except Exception:
        return {"ok": False, "code": "PIPE_DISCOVERY_FAILED", "acknowledged": False, "uncertain": False}
    finally:
        if process is not None:
            win.close(process)


def main():
    try:
        raw = sys.stdin.buffer.readline(16385)
        if len(raw) > 16384:
            raise ValueError()
        result = run_discovery(json.loads(raw.decode("utf8")))
    except Exception:
        result = {"ok": False, "code": "INVALID_REQUEST", "acknowledged": False, "uncertain": False}
    sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
