#!/usr/bin/env python3
"""Read-only remote probe for Deck Core Remote MCP.

Reads a single JSON request from stdin and writes a single JSON response to stdout.
Uses Python standard library only (Python 3.8+), forbids arbitrary shell execution,
and enforces realpath containment and sensitive-file blacklisting.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

MAX_WORKSPACE_FILE_BYTES = 5 * 1024 * 1024
MAX_READ_LINES = 300
MAX_READ_CHARS = 32_000
MAX_GREP_BYTES = 1 * 1024 * 1024

IGNORED_DIRS = {
    ".git",
    "node_modules",
    "__pycache__",
    "dist",
    ".venv",
    ".pytest_cache",
}

UNCONDITIONAL_SENSITIVE_EXTENSIONS = {
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
    ".crt",
    ".cer",
    ".der",
    ".ppk",
    ".kdbx",
    ".db",
    ".db-wal",
    ".db-shm",
    ".sqlite",
    ".sqlite3",
}

UNCONDITIONAL_SENSITIVE_FILENAMES = {
    ".npmrc",
    ".pypirc",
    ".netrc",
    "_netrc",
    ".htpasswd",
    ".pgpass",
    ".git-credentials",
    "authorized_keys",
    "known_hosts",
}

SSH_KEY_RE = re.compile(r"^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$", re.I)

CONFIG_LIKE_EXTENSIONS = {
    ".json",
    ".jsonc",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
    ".properties",
    ".xml",
    ".txt",
    ".sh",
    ".bash",
    ".zsh",
    ".ps1",
    ".cmd",
    ".bat",
    ".rc",
    ".plist",
    ".hcl",
    ".tfvars",
    ".local",
}

CONFIG_SECRET_WORD_RE = re.compile(
    r"(?:^|[^a-z0-9])(?:secrets?|credentials?|passwords?|passwd|api[_-]?keys?)(?:[^a-z0-9]|$)",
    re.I,
)

CONFIG_TOKEN_RE = re.compile(
    r"^(?:\.?tokens?|.*(?:auth|api|access|refresh|oauth|bearer|github|pat|session|mcp|remote|agentdeck)[_-]?tokens?)$",
    re.I,
)

SAFE_USER_RE = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")


class ProbeError(Exception):
    def __init__(self, message: str, code: str = "probe_error") -> None:
        super().__init__(message)
        self.code = code


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def is_path_within_root(root: str, candidate: str) -> bool:
    norm_root = os.path.realpath(root)
    norm_cand = os.path.realpath(candidate)
    try:
        rel = os.path.relpath(norm_cand, norm_root)
    except ValueError:
        return False
    return rel == "." or (rel != ".." and not rel.startswith(".." + os.sep) and not os.path.isabs(rel))


def is_sensitive_relative_path(relative_path: str) -> tuple[bool, str]:
    normalized = relative_path.replace("\\", "/").lstrip("/")
    segments = [seg for seg in normalized.split("/") if seg]
    if not segments:
        return False, ""
    lower_segments = [seg.lower() for seg in segments]
    file_name = segments[-1]
    lower_name = file_name.lower()

    if ".ssh" in lower_segments:
        return True, "SSH directory is blocked"
    for idx in range(len(lower_segments) - 1):
        pair = f"{lower_segments[idx]}/{lower_segments[idx + 1]}"
        if pair in (".git/config", ".aws/credentials", ".docker/config.json"):
            return True, f'Sensitive path "{pair}" is blocked'
        if lower_segments[idx:idx + 2] == [".agentdeck", "state"] and lower_segments[idx + 2:idx + 3] and lower_segments[idx + 2].startswith("remote-"):
            return True, "Deck Core remote config/telemetry files are blocked"

    if lower_name == ".env" or lower_name.startswith(".env."):
        return True, "Environment file (.env*) is blocked"
    if lower_name in UNCONDITIONAL_SENSITIVE_FILENAMES:
        return True, f'Credential file "{file_name}" is blocked'
    if SSH_KEY_RE.match(lower_name):
        return True, f'SSH key file "{file_name}" is blocked'
    if lower_name.endswith(".db-wal") or lower_name.endswith(".db-shm"):
        return True, "SQLite database file is blocked"

    _, ext = os.path.splitext(lower_name)
    if ext in UNCONDITIONAL_SENSITIVE_EXTENSIONS:
        return True, f'Sensitive file extension "{ext}" is blocked'

    is_config_like = ext in CONFIG_LIKE_EXTENSIONS or (lower_name.startswith(".") and not ext)
    if is_config_like:
        stem = lower_name[: -len(ext)] if ext else lower_name
        if CONFIG_SECRET_WORD_RE.search(stem):
            return True, f'Sensitive config file "{file_name}" is blocked'
        if CONFIG_TOKEN_RE.match(stem):
            return True, f'Token config file "{file_name}" is blocked'

    return False, ""


def is_likely_binary(file_path: str) -> bool:
    with open(file_path, "rb") as handle:
        sample = handle.read(8192)
    return b"\x00" in sample


def resolve_root_path(root_path: str) -> str:
    if not isinstance(root_path, str) or not root_path.strip() or "\x00" in root_path:
        raise ProbeError("Invalid allowed root path.", "invalid_root")
    expanded = os.path.expanduser(root_path.strip())
    if not os.path.isabs(expanded):
        raise ProbeError("Allowed root path must be absolute.", "invalid_root")
    if not os.path.exists(expanded):
        raise ProbeError(f'Allowed root does not exist: "{root_path}".', "missing_root")
    real = os.path.realpath(expanded)
    if not os.path.isdir(real):
        raise ProbeError(f'Allowed root is not a directory: "{root_path}".', "invalid_root")
    return real


def resolve_safe_path(real_root: str, rel_path: str, expect: str | None = None) -> tuple[str, str]:
    if "\x00" in rel_path:
        raise ProbeError("Path must not contain NUL bytes.", "invalid_path")
    trimmed = rel_path.strip() or "."
    if os.path.isabs(trimmed) or re.match(r"^[A-Za-z]:", trimmed):
        raise ProbeError("Path must be relative to the allowed root.", "invalid_path")
    candidate = os.path.abspath(os.path.join(real_root, trimmed))
    if not is_path_within_root(real_root, candidate):
        raise ProbeError(f'Path "{rel_path}" escapes the allowed root.', "path_escape")
    if not os.path.exists(candidate):
        raise ProbeError(f'Path does not exist: "{rel_path}".', "not_found")
    real_target = os.path.realpath(candidate)
    if not is_path_within_root(real_root, real_target):
        raise ProbeError(f'Resolved path "{rel_path}" escapes the allowed root via symlink.', "path_escape")
    rel = os.path.relpath(real_target, real_root).replace("\\", "/")
    if rel == ".":
        rel = "."
    else:
        blocked, reason = is_sensitive_relative_path(rel)
        if blocked:
            raise ProbeError(f"Access denied: {reason}.", "sensitive_file")
    if expect == "file" and not os.path.isfile(real_target):
        raise ProbeError(f'Path "{rel_path}" is not a regular file.', "not_file")
    if expect == "directory" and not os.path.isdir(real_target):
        raise ProbeError(f'Path "{rel_path}" is not a directory.', "not_dir")
    return real_target, rel


def run_cmd(args: list[str], timeout_sec: float = 4.0, stdin_text: str | None = None) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            args,
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            shell=False,
            timeout=timeout_sec,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except FileNotFoundError:
        return 127, "", f"command not found: {args[0]}"
    except subprocess.TimeoutExpired:
        return 124, "", f"command timed out: {args[0]}"
    except OSError as exc:
        return 1, "", str(exc)


def parse_nvidia_smi() -> dict[str, Any]:
    if not shutil.which("nvidia-smi"):
        return {"available": False, "gpus": [], "compute_apps": []}
    rc, out, err = run_cmd(
        [
            "nvidia-smi",
            "--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu",
            "--format=csv,noheader,nounits",
        ],
        timeout_sec=4.0,
    )
    gpus: list[dict[str, Any]] = []
    if rc == 0:
        for line in out.splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) < 6:
                continue
            def to_num(val: str) -> float | int | None:
                try:
                    return int(val) if val.isdigit() else float(val)
                except ValueError:
                    return None
            gpus.append({
                "index": to_num(parts[0]),
                "name": parts[1],
                "memory_used_mib": to_num(parts[2]),
                "memory_total_mib": to_num(parts[3]),
                "utilization_percent": to_num(parts[4]),
                "temperature_c": to_num(parts[5]),
            })
    apps: list[dict[str, Any]] = []
    arc, aout, _ = run_cmd(
        [
            "nvidia-smi",
            "--query-compute-apps=pid,process_name,used_memory",
            "--format=csv,noheader,nounits",
        ],
        timeout_sec=4.0,
    )
    if arc == 0:
        for line in aout.splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) < 3:
                continue
            apps.append({
                "pid": int(parts[0]) if parts[0].isdigit() else parts[0],
                "process_name": parts[1],
                "used_memory_mib": int(parts[2]) if parts[2].isdigit() else parts[2],
            })
    return {
        "available": rc == 0,
        "gpus": gpus,
        "compute_apps": apps,
        **({"error": err.strip()} if rc != 0 and err.strip() else {}),
    }


def read_memory_info() -> dict[str, Any]:
    meminfo = Path("/proc/meminfo")
    if not meminfo.is_file():
        return {}
    values: dict[str, int] = {}
    try:
        for line in meminfo.read_text(encoding="utf-8", errors="replace").splitlines():
            if ":" not in line:
                continue
            k, v = line.split(":", 1)
            tokens = v.strip().split()
            if tokens and tokens[0].isdigit():
                values[k.strip()] = int(tokens[0])  # KiB
    except OSError:
        return {}
    total_kib = values.get("MemTotal")
    avail_kib = values.get("MemAvailable", values.get("MemFree"))
    if total_kib is None:
        return {}
    total_mib = round(total_kib / 1024, 1)
    avail_mib = round((avail_kib or 0) / 1024, 1)
    used_mib = round(max(0.0, total_mib - avail_mib), 1)
    return {
        "total_mib": total_mib,
        "available_mib": avail_mib,
        "used_mib": used_mib,
    }


def handle_telemetry(req: dict[str, Any]) -> dict[str, Any]:
    allowed_roots = req.get("allowed_roots") or {}
    include_processes = bool(req.get("include_processes", True))
    load_avg = list(os.getloadavg()) if hasattr(os, "getloadavg") else []
    disks: dict[str, Any] = {}
    if isinstance(allowed_roots, dict):
        for alias, raw_root in allowed_roots.items():
            try:
                real_root = resolve_root_path(str(raw_root))
                usage = shutil.disk_usage(real_root)
                disks[str(alias)] = {
                    "total_gib": round(usage.total / (1024 ** 3), 2),
                    "free_gib": round(usage.free / (1024 ** 3), 2),
                    "used_gib": round(usage.used / (1024 ** 3), 2),
                }
            except ProbeError as exc:
                disks[str(alias)] = {"error": str(exc)}

    result: dict[str, Any] = {
        "hostname": os.uname().nodename if hasattr(os, "uname") else os.environ.get("COMPUTERNAME", ""),
        "cpu": {
            "cores": os.cpu_count(),
            "load_avg": [round(x, 2) for x in load_avg],
        },
        "memory": read_memory_info(),
        "gpu": parse_nvidia_smi(),
        "disks": disks,
    }

    if include_processes:
        procs: list[dict[str, Any]] = []
        if shutil.which("ps"):
            prc, pout, _ = run_cmd(
                ["ps", "-eo", "pid,ppid,user,%cpu,%mem,etime,args", "--no-headers"],
                timeout_sec=3.0,
            )
            if prc == 0:
                for line in pout.splitlines():
                    parts = line.strip().split(None, 6)
                    if len(parts) < 7:
                        continue
                    cmd = parts[6]
                    lower_cmd = cmd.lower()
                    if "agentdeck_remote_probe.py" in lower_cmd:
                        continue
                    if "python" in lower_cmd or "tmux" in lower_cmd or "torchrun" in lower_cmd:
                        procs.append({
                            "pid": int(parts[0]) if parts[0].isdigit() else parts[0],
                            "user": parts[2],
                            "cpu_percent": parts[3],
                            "mem_percent": parts[4],
                            "elapsed": parts[5],
                            "command": cmd[:240],
                        })
                        if len(procs) >= 30:
                            break
        tmux_sessions: list[dict[str, Any]] = []
        if shutil.which("tmux"):
            trc, tout, _ = run_cmd(
                ["tmux", "list-sessions", "-F", "#{session_name}|#{session_windows}|#{session_attached}"],
                timeout_sec=3.0,
            )
            if trc == 0:
                for line in tout.splitlines():
                    parts = line.split("|")
                    if len(parts) >= 3:
                        tmux_sessions.append({
                            "name": parts[0],
                            "windows": int(parts[1]) if parts[1].isdigit() else parts[1],
                            "attached": parts[2] == "1",
                        })
        result["processes"] = procs
        result["tmux_sessions"] = tmux_sessions

    return result


def handle_queue(req: dict[str, Any]) -> dict[str, Any]:
    queue_cfg = req.get("queue_config") or {"type": "none"}
    if not isinstance(queue_cfg, dict):
        raise ProbeError("Invalid queue_config.", "invalid_queue_config")
    adapter_type = str(queue_cfg.get("type") or "none").strip().lower()
    include_recent = bool(req.get("include_recent", True))
    limit = max(1, min(100, int(req.get("limit") or 30)))

    running: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    dependency_waiting: list[dict[str, Any]] = []
    recent_finished: list[dict[str, Any]] = []
    note: str | None = None

    if adapter_type == "none":
        note = "Queue adapter is configured as 'none'."
    elif adapter_type == "slurm":
        if not shutil.which("squeue"):
            raise ProbeError("Slurm 'squeue' command is not available on remote host.", "adapter_unavailable")
        cmd = ["squeue", "-h", "-o", "%i|%j|%T|%M|%l|%D|%R|%E|%u"]
        user = queue_cfg.get("user")
        if isinstance(user, str) and user.strip():
            if not SAFE_USER_RE.match(user.strip()):
                raise ProbeError("Invalid Slurm user filter.", "invalid_queue_config")
            cmd.extend(["-u", user.strip()])
        rc, out, err = run_cmd(cmd, timeout_sec=5.0)
        if rc != 0:
            raise ProbeError(f"squeue failed: {err.strip() or f'exit {rc}'}", "adapter_error")
        for line in out.splitlines():
            parts = line.split("|")
            if len(parts) < 9:
                continue
            item = {
                "job_id": parts[0],
                "name": parts[1],
                "state": parts[2],
                "elapsed": parts[3],
                "time_limit": parts[4],
                "nodes": parts[5],
                "reason": parts[6],
                "dependency": parts[7],
                "user": parts[8],
            }
            st = parts[2].upper()
            if st in ("RUNNING", "COMPLETING", "CONFIGURING"):
                if len(running) < limit:
                    running.append(item)
            elif "DEPENDENCY" in parts[6].upper() or (parts[7] and parts[7] != "(null)"):
                if len(dependency_waiting) < limit:
                    dependency_waiting.append(item)
            else:
                if len(pending) < limit:
                    pending.append(item)

        if include_recent and shutil.which("sacct"):
            scmd = ["sacct", "-n", "-P", "-X", "-S", "now-2days", "-o", "JobID,JobName,State,Elapsed,ExitCode"]
            if isinstance(user, str) and user.strip() and SAFE_USER_RE.match(user.strip()):
                scmd.extend(["-u", user.strip()])
            src, sout, _ = run_cmd(scmd, timeout_sec=5.0)
            if src == 0:
                for line in sout.splitlines():
                    parts = line.split("|")
                    if len(parts) < 5:
                        continue
                    st = parts[2].upper()
                    if st in ("RUNNING", "PENDING"):
                        continue
                    recent_finished.append({
                        "job_id": parts[0],
                        "name": parts[1],
                        "state": parts[2],
                        "elapsed": parts[3],
                        "exit_code": parts[4],
                    })
                    if len(recent_finished) >= limit:
                        break
    elif adapter_type == "tmux":
        if not shutil.which("tmux"):
            return {
                "adapter": "tmux",
                "running": [],
                "pending": [],
                "dependency_waiting": [],
                "recent_finished": [],
                "note": "tmux is not installed or no tmux server is running.",
            }
        rc, out, err = run_cmd(
            ["tmux", "list-panes", "-a", "-F", "#{session_name}|#{window_index}|#{pane_pid}|#{pane_current_command}|#{pane_current_path}"],
            timeout_sec=4.0,
        )
        if rc != 0:
            note = err.strip() or "No active tmux sessions."
        else:
            for line in out.splitlines():
                parts = line.split("|")
                if len(parts) < 5:
                    continue
                running.append({
                    "session": parts[0],
                    "window": parts[1],
                    "pid": int(parts[2]) if parts[2].isdigit() else parts[2],
                    "command": parts[3],
                    "cwd": parts[4],
                })
                if len(running) >= limit:
                    break
    elif adapter_type == "json-file":
        raw_file = queue_cfg.get("path")
        if not isinstance(raw_file, str) or not raw_file.strip():
            raise ProbeError("json-file queueAdapter requires 'path'.", "invalid_queue_config")
        allowed_roots = req.get("allowed_roots") or {}
        real_candidates = [resolve_root_path(str(v)) for v in allowed_roots.values()] if isinstance(allowed_roots, dict) else []
        expanded = os.path.expanduser(raw_file.strip())
        if not os.path.isabs(expanded) or not os.path.exists(expanded):
            raise ProbeError(f'Queue JSON file not found: "{raw_file}".', "not_found")
        real_file = os.path.realpath(expanded)
        matched_root = next((r for r in real_candidates if is_path_within_root(r, real_file)), None)
        if not matched_root:
            raise ProbeError("Queue JSON file must reside inside an allowedRoot.", "path_escape")
        rel = os.path.relpath(real_file, matched_root).replace("\\", "/")
        blocked, reason = is_sensitive_relative_path(rel)
        if blocked:
            raise ProbeError(f"Access denied: {reason}.", "sensitive_file")
        if os.path.getsize(real_file) > MAX_WORKSPACE_FILE_BYTES:
            raise ProbeError("Queue JSON file exceeds size limit.", "file_too_large")
        data = json.loads(Path(real_file).read_text(encoding="utf-8"))
        if isinstance(data, dict):
            running = list(data.get("running") or [])[:limit]
            pending = list(data.get("pending") or [])[:limit]
            dependency_waiting = list(data.get("dependency_waiting") or [])[:limit]
            if include_recent:
                recent_finished = list(data.get("recent_finished") or [])[:limit]
    elif adapter_type == "custom-script":
        script_cmd = queue_cfg.get("command")
        if not isinstance(script_cmd, str) or not script_cmd.strip():
            raise ProbeError("custom-script queueAdapter requires 'command'.", "invalid_queue_config")
        if any(ch in script_cmd for ch in (" ", "\t", "\n", ";", "&", "|", "$", "`", ">", "<")):
            raise ProbeError("custom-script command must be a single executable path without spaces or shell metacharacters.", "invalid_queue_config")
        if not os.path.isabs(script_cmd) or not os.path.isfile(script_cmd):
            raise ProbeError(f'custom-script not found: "{script_cmd}".', "not_found")
        rc, out, err = run_cmd(
            [script_cmd],
            timeout_sec=5.0,
            stdin_text=json.dumps({"action": "queue", "limit": limit, "include_recent": include_recent}),
        )
        if rc != 0:
            raise ProbeError(f"custom-script failed: {err.strip() or f'exit {rc}'}", "adapter_error")
        data = json.loads(out)
        if isinstance(data, dict):
            running = list(data.get("running") or [])[:limit]
            pending = list(data.get("pending") or [])[:limit]
            dependency_waiting = list(data.get("dependency_waiting") or [])[:limit]
            if include_recent:
                recent_finished = list(data.get("recent_finished") or [])[:limit]
    else:
        raise ProbeError(f'Unsupported queueAdapter type "{adapter_type}".', "invalid_queue_config")

    payload: dict[str, Any] = {
        "adapter": adapter_type,
        "running": running,
        "pending": pending,
        "dependency_waiting": dependency_waiting,
        "recent_finished": recent_finished if include_recent else [],
    }
    if note:
        payload["note"] = note
    return payload


def normalize_extensions(raw: Any) -> set[str] | None:
    if not raw:
        return None
    if not isinstance(raw, list):
        return None
    out: set[str] = set()
    for item in raw:
        if isinstance(item, str) and item.strip():
            ext = item.strip().lower()
            if not ext.startswith("."):
                ext = "." + ext
            out.add(ext)
    return out or None


def handle_list_files(req: dict[str, Any]) -> dict[str, Any]:
    real_root = resolve_root_path(str(req.get("root_path") or ""))
    subdir = str(req.get("subdir") or ".")
    start_dir, rel_subdir = resolve_safe_path(real_root, subdir, expect="directory")
    max_depth = max(1, min(4, int(req.get("max_depth") or 2)))
    limit = max(1, min(200, int(req.get("limit") or 100)))
    ext_filter = normalize_extensions(req.get("extensions"))

    entries: list[dict[str, Any]] = []
    total_files = 0
    truncated = False

    def visit(current_dir: str, depth: int) -> None:
        nonlocal total_files, truncated
        try:
            with os.scandir(current_dir) as it:
                items = sorted(it, key=lambda e: e.name)
        except OSError:
            return
        for entry in items:
            if entry.is_symlink():
                continue
            if entry.is_dir(follow_symlinks=False) and entry.name.lower() in IGNORED_DIRS:
                continue
            full = os.path.join(current_dir, entry.name)
            try:
                real_item = os.path.realpath(full)
            except OSError:
                continue
            if not is_path_within_root(real_root, real_item):
                continue
            rel = os.path.relpath(real_item, real_root).replace("\\", "/")
            blocked, _ = is_sensitive_relative_path(rel)
            if blocked:
                continue

            if entry.is_dir(follow_symlinks=False):
                if not ext_filter:
                    if len(entries) < limit:
                        entries.append({"path": rel, "kind": "dir"})
                    else:
                        truncated = True
                if depth < max_depth:
                    visit(real_item, depth + 1)
            elif entry.is_file(follow_symlinks=False):
                if ext_filter:
                    _, ext = os.path.splitext(entry.name.lower())
                    if ext not in ext_filter:
                        continue
                total_files += 1
                if len(entries) < limit:
                    try:
                        st = entry.stat(follow_symlinks=False)
                        entries.append({
                            "path": rel,
                            "kind": "file",
                            "size": st.st_size,
                            "mtime": dt.datetime.fromtimestamp(st.st_mtime, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        })
                    except OSError:
                        entries.append({"path": rel, "kind": "file"})
                else:
                    truncated = True

    visit(start_dir, 1)
    return {
        "subdir": rel_subdir,
        "max_depth": max_depth,
        "total_files": total_files,
        "returned": len(entries),
        "truncated": truncated,
        "entries": entries,
    }


def slice_text_lines(text: str, start_line: int, max_lines: int) -> dict[str, Any]:
    normalized = text.replace("\r\n", "\n")
    all_lines = [] if normalized == "" else normalized.split("\n")
    total_lines = len(all_lines)
    clamped_start = max(1, start_line)
    clamped_max = max(1, min(MAX_READ_LINES, max_lines))
    if total_lines == 0 or clamped_start > total_lines:
        return {
            "start_line": clamped_start,
            "end_line": clamped_start - 1,
            "total_lines": total_lines,
            "truncated": False,
            "content": "",
        }
    selected = all_lines[clamped_start - 1 : min(total_lines, clamped_start - 1 + clamped_max)]
    out_lines: list[str] = []
    char_count = 0
    truncated_chars = False
    for line in selected:
        addition = (1 if out_lines else 0) + len(line)
        if char_count + addition > MAX_READ_CHARS:
            if not out_lines:
                out_lines.append(line[:MAX_READ_CHARS])
            truncated_chars = True
            break
        out_lines.append(line)
        char_count += addition
    end_line = clamped_start - 1 + len(out_lines)
    return {
        "start_line": clamped_start,
        "end_line": end_line,
        "total_lines": total_lines,
        "truncated": truncated_chars or end_line < total_lines,
        "content": "\n".join(out_lines),
    }


def read_tail_lines(file_path: str, tail_lines: int) -> dict[str, Any]:
    clamped_tail = max(1, min(MAX_READ_LINES, tail_lines))
    size = os.path.getsize(file_path)
    window_bytes = min(size, MAX_READ_CHARS * 4)
    with open(file_path, "rb") as handle:
        if size > window_bytes:
            handle.seek(size - window_bytes)
        raw = handle.read(window_bytes)
    if b"\x00" in raw[:8192]:
        raise ProbeError("Target file appears to be binary and cannot be read as text.", "binary_file")
    text = raw.decode("utf-8", errors="replace").replace("\r\n", "\n")
    lines = text.split("\n")
    if size > window_bytes and lines:
        lines = lines[1:]  # Drop partial first line when seeking mid-file.
    selected = lines[-clamped_tail:]
    joined = "\n".join(selected)
    truncated_chars = len(joined) > MAX_READ_CHARS
    if truncated_chars:
        joined = joined[-MAX_READ_CHARS:]
    return {
        "tail_lines": len(selected),
        "total_lines": len(lines) if size <= window_bytes else None,
        "file_bytes": size,
        "truncated": truncated_chars or len(lines) > clamped_tail or size > window_bytes,
        "content": joined,
    }


def handle_read_or_search(req: dict[str, Any]) -> dict[str, Any]:
    real_root = resolve_root_path(str(req.get("root_path") or ""))
    mode = str(req.get("mode") or "").strip().lower()
    raw_path = str(req.get("path") or ("." if mode == "grep" else "")).strip()
    if mode not in ("slice", "tail", "grep"):
        raise ProbeError(f'Unsupported read_or_search mode "{mode}".', "invalid_mode")
    if mode in ("slice", "tail") and not raw_path:
        raise ProbeError(f'Mode "{mode}" requires a non-empty file path.', "invalid_path")

    if mode == "slice":
        real_file, rel_path = resolve_safe_path(real_root, raw_path, expect="file")
        if os.path.getsize(real_file) > MAX_WORKSPACE_FILE_BYTES:
            raise ProbeError(f'File "{rel_path}" exceeds {MAX_WORKSPACE_FILE_BYTES}-byte limit.', "file_too_large")
        if is_likely_binary(real_file):
            raise ProbeError(f'File "{rel_path}" appears to be binary.', "binary_file")
        text = Path(real_file).read_text(encoding="utf-8", errors="replace")
        sliced = slice_text_lines(text, int(req.get("start_line") or 1), int(req.get("max_lines") or 200))
        return {"mode": "slice", "path": rel_path, **sliced}

    if mode == "tail":
        real_file, rel_path = resolve_safe_path(real_root, raw_path, expect="file")
        tailed = read_tail_lines(real_file, int(req.get("tail_lines") or 100))
        return {"mode": "tail", "path": rel_path, **tailed}

    # mode == "grep" (plain substring search, no regex)
    query = req.get("query")
    if not isinstance(query, str) or not query:
        raise ProbeError('Mode "grep" requires a non-empty query string.', "invalid_query")
    case_sensitive = bool(req.get("case_sensitive", False))
    limit = max(1, min(100, int(req.get("limit") or 50)))
    needle = query if case_sensitive else query.lower()

    real_target, rel_target = resolve_safe_path(real_root, raw_path or ".")
    matches: list[dict[str, Any]] = []
    searched_files = 0
    truncated = False

    def search_file(file_path: str, rel_file: str) -> None:
        nonlocal searched_files, truncated
        if truncated:
            return
        try:
            size = os.path.getsize(file_path)
            if size > MAX_GREP_BYTES or is_likely_binary(file_path):
                return
            searched_files += 1
            with open(file_path, "r", encoding="utf-8", errors="replace") as handle:
                for line_no, raw_line in enumerate(handle, start=1):
                    line = raw_line.rstrip("\r\n")
                    hay = line if case_sensitive else line.lower()
                    if needle in hay:
                        matches.append({
                            "path": rel_file,
                            "line": line_no,
                            "text": line[:300],
                        })
                        if len(matches) >= limit:
                            truncated = True
                            return
        except OSError:
            return

    if os.path.isfile(real_target):
        search_file(real_target, rel_target)
    else:
        def walk_dir(current_dir: str) -> None:
            if truncated:
                return
            try:
                with os.scandir(current_dir) as it:
                    items = sorted(it, key=lambda e: e.name)
            except OSError:
                return
            for entry in items:
                if truncated:
                    return
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False) and entry.name.lower() in IGNORED_DIRS:
                    continue
                full = os.path.join(current_dir, entry.name)
                try:
                    real_item = os.path.realpath(full)
                except OSError:
                    continue
                if not is_path_within_root(real_root, real_item):
                    continue
                rel = os.path.relpath(real_item, real_root).replace("\\", "/")
                blocked, _ = is_sensitive_relative_path(rel)
                if blocked:
                    continue
                if entry.is_dir(follow_symlinks=False):
                    walk_dir(real_item)
                elif entry.is_file(follow_symlinks=False):
                    search_file(real_item, rel)

        walk_dir(real_target)

    return {
        "mode": "grep",
        "path": rel_target,
        "query": query,
        "searched_files": searched_files,
        "match_count": len(matches),
        "truncated": truncated,
        "matches": matches,
    }


def main() -> int:
    action = ""
    try:
        raw = sys.stdin.read()
        req = json.loads(raw) if raw.strip() else {}
        if not isinstance(req, dict):
            raise ProbeError("Request payload must be a JSON object.", "invalid_request")
        action = str(req.get("action") or "").strip()
        if action == "telemetry":
            data = handle_telemetry(req)
        elif action == "queue":
            data = handle_queue(req)
        elif action == "list_files":
            data = handle_list_files(req)
        elif action == "read_or_search":
            data = handle_read_or_search(req)
        else:
            raise ProbeError(f'Unknown action "{action}".', "unknown_action")
        sys.stdout.write(json.dumps({"ok": True, "action": action, "timestamp": utc_now_iso(), "data": data}, ensure_ascii=False))
        sys.stdout.write("\n")
        return 0
    except ProbeError as exc:
        sys.stdout.write(json.dumps({"ok": False, "action": action, "timestamp": utc_now_iso(), "code": exc.code, "error": str(exc)}, ensure_ascii=False))
        sys.stdout.write("\n")
        return 0
    except Exception as exc:  # noqa: BLE001
        sys.stdout.write(json.dumps({"ok": False, "action": action, "timestamp": utc_now_iso(), "code": "internal_error", "error": str(exc)}, ensure_ascii=False))
        sys.stdout.write("\n")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
