"""Terminate descendants of a child process on Windows when taskkill is unavailable."""

import os
import signal
import sys


def stop_windows_descendants(pid: int) -> None:
    """Fall back to a native process snapshot when taskkill is unavailable."""
    import _winapi
    import ctypes
    from ctypes import wintypes

    class ProcessEntry(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    snapshot = kernel.CreateToolhelp32Snapshot
    snapshot.argtypes = (wintypes.DWORD, wintypes.DWORD)
    snapshot.restype = wintypes.HANDLE
    first, next_process = kernel.Process32FirstW, kernel.Process32NextW
    for call in (first, next_process):
        call.argtypes = (wintypes.HANDLE, ctypes.POINTER(ProcessEntry))
        call.restype = wintypes.BOOL
    handle = snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    children: dict[int, list[int]] = {}
    try:
        entry = ProcessEntry(dwSize=ctypes.sizeof(ProcessEntry))
        present = first(handle, ctypes.byref(entry))
        while present:
            children.setdefault(entry.th32ParentProcessID, []).append(entry.th32ProcessID)
            present = next_process(handle, ctypes.byref(entry))
    finally:
        _winapi.CloseHandle(handle)

    tree = [pid]
    seen = {pid}
    for parent in tree:
        for child in children.get(parent, ()):
            if child not in seen:
                seen.add(child)
                tree.append(child)
    for child in reversed(tree[1:]):
        try:
            os.kill(child, signal.SIGTERM)
        except OSError:
            # The snapshot may include processes that have already exited.
            pass


if __name__ == "__main__":
    stop_windows_descendants(int(sys.argv[1]))
