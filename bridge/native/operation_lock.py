"""Stale operation lock recovery for bridge/codex-operation-store.cjs.

One JSON request on stdin ({"operation": "recover", "path", "owner"}), one
JSON answer on stdout ({"ok": true, "recovered": bool}).

The helper deletes one operation lock left behind by a writer that no longer
exists. The lock is opened with no sharing at all, so no reader, writer,
renamer or other reaper can hold it meanwhile (every writer keeps its handle
for its whole transaction, so the open itself fails while one is active), and
without following a link substituted after the bridge's own checks. It is
deleted through that same handle, and only when it is empty (a crash before
the first write), a legacy owner-only record of the expected owner, or a
version 2 record of the expected owner whose process is gone (exited, or its
PID now belongs to a process with another creation time). Anything else, and
any error, leaves the lock in place.
"""
import ctypes
import json
import os
import re
import sys
from ctypes import wintypes

GENERIC_READ, DELETE = 0x80000000, 0x00010000
OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT = 3, 0x00200000
FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT = 0x10, 0x400
PROCESS_QUERY_LIMITED_INFORMATION, SYNCHRONIZE = 0x1000, 0x00100000
ERROR_INVALID_PARAMETER, FILE_DISPOSITION_INFO_CLASS = 87, 4
MAX_LOCK_BYTES, MAX_PATH_CHARS = 256, 32768
UUID_TEXT = re.compile(r"[0-9a-f-]{36}", re.IGNORECASE)
LOCK_NAME = re.compile(r"[0-9a-f-]{36}\.lock", re.IGNORECASE)
FILETIME_TEXT = re.compile(r"[1-9][0-9]{0,19}")


class FILETIME(ctypes.Structure):
    _fields_ = [("low", wintypes.DWORD), ("high", wintypes.DWORD)]

    @property
    def value(self):
        return (self.high << 32) | self.low


class FILE_INFO(ctypes.Structure):
    _fields_ = [("attributes", wintypes.DWORD), ("creation", FILETIME), ("access", FILETIME), ("write", FILETIME),
                ("volume", wintypes.DWORD), ("size_high", wintypes.DWORD), ("size_low", wintypes.DWORD),
                ("links", wintypes.DWORD), ("index_high", wintypes.DWORD), ("index_low", wintypes.DWORD)]


class DISPOSITION(ctypes.Structure):
    _fields_ = [("delete", wintypes.BOOLEAN)]


kernel = ctypes.WinDLL("kernel32", use_last_error=True)
INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value
kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel.OpenProcess.restype = wintypes.HANDLE
kernel.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(FILETIME)] * 4
kernel.GetProcessTimes.restype = wintypes.BOOL
kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
kernel.WaitForSingleObject.restype = wintypes.DWORD
kernel.CloseHandle.argtypes = [wintypes.HANDLE]
kernel.CloseHandle.restype = wintypes.BOOL
kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
kernel.CreateFileW.restype = wintypes.HANDLE
kernel.GetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.POINTER(FILE_INFO)]
kernel.GetFileInformationByHandle.restype = wintypes.BOOL
kernel.GetFinalPathNameByHandleW.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
kernel.GetFinalPathNameByHandleW.restype = wintypes.DWORD
kernel.ReadFile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
kernel.ReadFile.restype = wintypes.BOOL
kernel.SetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
kernel.SetFileInformationByHandle.restype = wintypes.BOOL


def process_times(handle):
    creation, exited, kernel_time, user_time = FILETIME(), FILETIME(), FILETIME(), FILETIME()
    if not kernel.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(exited), ctypes.byref(kernel_time), ctypes.byref(user_time)):
        return None
    return creation.value


def gone(pid, expected_creation):
    handle = kernel.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not handle:
        # Only "no such process" proves absence; access denied does not.
        return ctypes.get_last_error() == ERROR_INVALID_PARAMETER
    try:
        created = process_times(handle)
        if created is None:
            return False
        return created != expected_creation or kernel.WaitForSingleObject(handle, 0) == 0
    finally:
        kernel.CloseHandle(handle)


def open_exclusive(path):
    handle = kernel.CreateFileW(path, GENERIC_READ | DELETE, 0, None, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, None)
    if not handle or handle == INVALID_HANDLE_VALUE:
        return None
    keep = False
    try:
        info = FILE_INFO()
        if (not kernel.GetFileInformationByHandle(handle, ctypes.byref(info)) or info.links != 1 or
                info.attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) or
                info.size_high != 0 or info.size_low > MAX_LOCK_BYTES):
            return None
        buffer = ctypes.create_unicode_buffer(MAX_PATH_CHARS)
        length = kernel.GetFinalPathNameByHandleW(handle, buffer, MAX_PATH_CHARS, 0)
        resolved = buffer.value[4:] if buffer.value.startswith("\\\\?\\") else buffer.value
        if length == 0 or length >= MAX_PATH_CHARS or os.path.normcase(resolved) != os.path.normcase(os.path.abspath(path)):
            return None
        keep = True
        return handle
    finally:
        if not keep:
            kernel.CloseHandle(handle)


def read_held(handle):
    buffer = ctypes.create_string_buffer(MAX_LOCK_BYTES + 1)
    count = wintypes.DWORD()
    if not kernel.ReadFile(handle, buffer, MAX_LOCK_BYTES + 1, ctypes.byref(count), None):
        raise OSError(ctypes.get_last_error(), "lock unreadable")
    return buffer.raw[:count.value]


def delete_held(handle):
    value = DISPOSITION(1)
    return bool(kernel.SetFileInformationByHandle(handle, FILE_DISPOSITION_INFO_CLASS, ctypes.byref(value), ctypes.sizeof(value)))


def recover(path, owner):
    if (not isinstance(path, str) or not os.path.isabs(path) or path.startswith("\\\\") or
            not LOCK_NAME.fullmatch(os.path.basename(path))):
        return False
    handle = open_exclusive(path)
    if handle is None:
        return False
    try:
        contents = read_held(handle).decode("utf-8")
        if not contents and owner is None:
            return delete_held(handle)
        record = json.loads(contents)
        if not isinstance(record, dict):
            return False
        recorded = record.get("owner")
        expected = isinstance(owner, str) and isinstance(recorded, str) and recorded == owner and UUID_TEXT.fullmatch(recorded) is not None
        if expected and len(record) == 1:
            return delete_held(handle)
        pid, created = record.get("pid"), record.get("createdAt")
        if (expected and record.get("version") == 2 and isinstance(pid, int) and not isinstance(pid, bool) and 0 < pid <= 0x7FFFFFFF and
                isinstance(created, str) and FILETIME_TEXT.fullmatch(created) and int(created) <= 0xFFFFFFFFFFFFFFFF and gone(pid, int(created))):
            return delete_held(handle)
        return False
    finally:
        kernel.CloseHandle(handle)


def main():
    request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    if request.get("operation") != "recover":
        return 2
    try:
        recovered = recover(request.get("path"), request.get("owner"))
    except Exception:
        recovered = False
    sys.stdout.write(json.dumps({"ok": True, "recovered": recovered}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
