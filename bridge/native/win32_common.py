"""Small Windows helpers shared by the one-shot native helpers.

Loaded by path (the helpers run with -I, which keeps their own directory off
sys.path). Nothing here starts a process, writes a file or touches the network.
"""
import contextlib
import ctypes
import os

GENERIC_READ = 0x80000000
FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_SHARE_DELETE = 0x1, 0x2, 0x4
OPEN_EXISTING = 3
FILE_ATTRIBUTE_NORMAL = 0x80
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


@contextlib.contextmanager
def allocated_bstr(text):
    """Yield a BSTR holding exactly text for one COM call, then free it.

    COM methods such as IUIAutomationValuePattern::SetValue take a BSTR, whose
    length prefix sits in front of the characters. A plain wide string has no
    such prefix, so the callee would read whatever precedes it. The length
    counts UTF-16 units, so characters outside the BMP keep both halves.
    """
    oleaut = ctypes.WinDLL("oleaut32")
    oleaut.SysAllocStringLen.argtypes = [ctypes.c_wchar_p, ctypes.c_uint]
    oleaut.SysAllocStringLen.restype = ctypes.c_void_p
    oleaut.SysFreeString.argtypes = [ctypes.c_void_p]
    value = oleaut.SysAllocStringLen(text, len(text.encode("utf-16-le")) // 2)
    if not value:
        raise MemoryError("BSTR allocation failed")
    try:
        yield ctypes.c_void_p(value)
    finally:
        oleaut.SysFreeString(value)


def open_shared_read(path, mode="rb", encoding=None):
    """Open an existing file for reading without blocking its owner.

    Python's built-in open() shares read and write but not delete. While such a
    handle is open, the original application cannot move or delete its own file
    (Windows answers with a sharing violation). This handle also shares delete.
    Replacing the file by renaming another one over it still waits for the
    handle to close, so callers keep each read to one short pass.
    """
    if os.name != "nt":
        return open(path, mode, encoding=encoding)
    import msvcrt
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
    kernel.CreateFileW.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = kernel.CreateFileW(str(path), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                None, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, None)
    if not handle or handle == INVALID_HANDLE_VALUE:
        error = ctypes.get_last_error()
        raise FileNotFoundError(2, "file unavailable", str(path)) if error in (2, 3) else OSError(error, "file unavailable", str(path))
    try:
        descriptor = msvcrt.open_osfhandle(handle, os.O_RDONLY | (os.O_BINARY if hasattr(os, "O_BINARY") else 0))
    except Exception:
        kernel.CloseHandle(handle)
        raise
    return os.fdopen(descriptor, mode, encoding=encoding)
