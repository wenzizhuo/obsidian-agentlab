"""AgentDeck multi-agent dispatcher and Obsidian Markdown logger.

Stores user-facing notes cleanly under `项目/<项目>/` and `其他任务/`,
while keeping scripts, templates, and raw JSONL streams hidden inside `.agentdeck/`.
"""

from __future__ import annotations

import argparse
import datetime as dt
import errno
import hashlib
import html
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).parent / "core/src/core"))
import card_codes
from windows_process import stop_windows_descendants

_DEFAULT_HUB_ROOT = Path(__file__).resolve().parent.parent
HUB_ROOT = Path(os.environ.get("AGENTDECK_HUB_ROOT") or _DEFAULT_HUB_ROOT)
_OBSIDIAN_ROOT = Path(os.environ.get("AGENTDECK_OBSIDIAN_DIR") or HUB_ROOT)
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
META_DIR = HUB_ROOT / ".agentdeck"
RAW_ROOT = META_DIR / "raw"
DECK_LABELS = card_codes.DECK_LABELS
VAULT_LANG = card_codes.resolve_deck_lang(HUB_ROOT, _OBSIDIAN_ROOT)
LABELS = DECK_LABELS[VAULT_LANG]
PROJECTS_ROOT = _OBSIDIAN_ROOT / LABELS["projects"]
OTHER_TASKS_ROOT = _OBSIDIAN_ROOT / card_codes.resolve_inbox_folder(_OBSIDIAN_ROOT, VAULT_LANG)
SUMMARY_NAMES = tuple(labels["summary"] for labels in DECK_LABELS.values())
TRANSCRIPT_NAMES = tuple(labels["transcript"] for labels in DECK_LABELS.values())
PROGRESS_HEADINGS = "|".join(re.escape(value) for value in (
    *(labels["progress"] for labels in DECK_LABELS.values()), "交互记录"))
DETAIL_HEADINGS = "|".join(re.escape(labels["details"]) for labels in DECK_LABELS.values())
OVERVIEW_HEADINGS = "|".join(re.escape(labels["overview"]) for labels in DECK_LABELS.values())
ROUND_LIMIT = 15
DEFAULT_TIMEOUT = 3600
ACTIVE_RUN_STATES = {"starting", "running"}
SUMMARY_TEMPLATE = Path(__file__).with_name("templates") / "断点摘要模板.md"
ROUTING = card_codes.load_routes(HUB_ROOT, card_codes.state_path(HUB_ROOT))
card_codes.ROUTES = ROUTING
INTERACTIONS_HEADING = LABELS["progress"]
INTERACTIONS = f"---\n\n# {INTERACTIONS_HEADING}\n\n<!-- ad:interactions -->"
HISTORY_HEADER = re.compile(
    rf"(?m)^---[ \t]*\r?\n\r?\n#{{1,2}} (?:{PROGRESS_HEADINGS})[ \t]*\r?\n(?:[ \t]*\r?\n)?<!-- ad:interactions -->[ \t]*(?:\r?\n|$)")
DETAILS_HEADER = re.compile(
    rf"(?m)^---[ \t]*\r?\n\r?\n# (?:{DETAIL_HEADINGS})[ \t]*(?:\r?\n|$)")
LEGACY_ROUND = re.compile(r"^## (?:Round\s+(\d+)\s+\(|第\s*(\d+)\s*轮(?=\s*[·（(]|$))")
VOLUME = re.compile(r"^<!-- ad:volume:(\d+) -->$")
def _load_status_contract() -> dict[str, Any]:
    """Single shared status contract (also read by TS and the Obsidian reader)."""
    return json.loads((Path(__file__).resolve().parent / "status-contract.json").read_text(encoding="utf-8"))


STATUS_CONTRACT = _load_status_contract()
STATUS_LABELS = dict(STATUS_CONTRACT["card"]["labels"])
CARD_STATUSES = list(STATUS_CONTRACT["card"]["statuses"])
CARD_STATUS_ALIASES = dict(STATUS_CONTRACT["card"]["aliases"])
RUN_REFUSED_STATUSES = set(STATUS_CONTRACT["card"]["runRefused"])
REVIEW_LABELS = {"pending": "◷ 待审", "passed": "✓ 已通过", "failed": "× 未通过"}
SUMMARY_SECTIONS = {
    "任务目标与范围": ("goal", "ad-goal", "核心目标"),
    "关键决定与约束": ("constraints", "ad-constraint", "方案边界与关键约束"),
    "验收标准": ("acceptance", "ad-acceptance", "验收标准"),
    "未完成 / 下一步": ("next", "ad-next", "下一步"),
    "已完成": ("done", "ad-evidence", "已完成"),
    "验证与证据路径": ("evidence", "ad-reference", "验证与证据（点击展开）"),
    "实验调度与回执": ("experiment", "ad-reference", "实验调度与回执"),
}

if os.name == "nt":
    import msvcrt
else:
    import fcntl

AGENT_LABELS = {
    "claude": "Claude Code",
    "codex": "Codex",
    "antigravity": "Antigravity",
}
CARD_LABELS = {**AGENT_LABELS, "dsh": "DSH"}
CARD_AGENTS = (*AGENT_LABELS, "dsh")
CARD_AGENT_ALIASES = {
    "antigravity-cli": "antigravity", "agy": "antigravity", "gemini": "antigravity",
    "claude?": "claude", "claude code": "claude", "claude-code": "claude",
    "claude code · deepseek": "claude", "deepseek": "dsh", "deepseek-direct": "dsh",
}


def normalize_card_agent(value: str) -> str:
    key = value.strip().casefold()
    return CARD_AGENT_ALIASES.get(key, key)


def infer_card_agent() -> str | None:
    configured = normalize_card_agent(os.environ.get("AGENTDECK_AGENT", ""))
    if configured in CARD_AGENTS:
        return configured
    for variable, agent in (
        ("CODEX_THREAD_ID", "codex"),
        ("CLAUDE_CODE_SESSION_ID", "claude"),
        ("DSH_SESSION_ID", "dsh"),
        ("ANTIGRAVITY_CONVERSATION_ID", "antigravity"),
        ("CLAUDECODE", "claude"),
        ("DSH_HOME", "dsh"),
    ):
        if os.environ.get(variable, "").strip():
            return agent
    return None


def missing_card_agent(meta: dict[str, str]) -> bool:
    return (meta.get("agent") or "").strip().casefold() in {"", "null", "~"}


def is_web_agent(value: str | None) -> bool:
    return bool(re.match(r"^[a-z0-9]+-web(?:[:@_-].*)?$", str(value or "").strip(), flags=re.IGNORECASE))


def resolve_web_ai_label(agent: str | None, model: str | None = None) -> str | None:
    """Resolve the concrete Web AI: OAuth client id first, then model keywords."""
    m = re.match(r"^(gemini|chatgpt|openai|claude)-web(?:[:@_-].*)?$", str(agent or "").strip(), flags=re.IGNORECASE)
    if m:
        return {"gemini": "Gemini", "claude": "Claude"}.get(m.group(1).lower(), "ChatGPT")
    text = str(model or "").lower()
    if "gemini" in text:
        return "Gemini"
    if re.search(r"chatgpt|gpt|openai", text):
        return "ChatGPT"
    if "claude" in text:
        return "Claude"
    return None


def agent_label(agent: str, model: str = "") -> str:
    if agent == "antigravity" and model:
        return f"Antigravity ({model})"
    return CARD_LABELS.get(agent, agent)


class LockBusy(Exception):
    """The requested AgentDeck lock is held by another process."""


def native_file_path(path: Path) -> Path:
    """Use Windows extended paths for file operations in nested worktrees."""
    if os.name != "nt":
        return path
    absolute = os.path.abspath(path)
    extended = "\\\\?\\"
    if len(absolute) < 240 or absolute.startswith(extended):
        return path
    if absolute.startswith("\\\\"):
        return Path(extended + "UNC\\" + absolute[2:])
    return Path(extended + absolute)


@contextmanager
def file_lock(path: Path, wait_seconds: float = 10):
    """Use an OS lock that is released even if the owner exits abruptly."""
    path = native_file_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        deadline = time.monotonic() + wait_seconds
        while True:
            try:
                if os.name == "nt":
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                if time.monotonic() >= deadline:
                    raise LockBusy(f"操作进行中，无法获取锁：{path}") from exc
                time.sleep(0.05)
        yield


def atomic_write(path: Path, text: str | bytes) -> None:
    """Replace a complete file after writing its contents in the same directory."""
    path = native_file_path(path)
    handle = tempfile.NamedTemporaryFile(mode="wb",
                                        dir=path.parent, prefix=".ad-", delete=False)
    temporary = Path(handle.name)
    try:
        with handle:
            handle.write(text if isinstance(text, bytes) else text.encode("utf-8"))
        deadline = time.monotonic() + 2
        while True:
            try:
                os.replace(temporary, path)
                break
            except PermissionError:
                # Windows readers can briefly hold a destination open without sharing deletes.
                if os.name != "nt" or time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)
    finally:
        temporary.unlink(missing_ok=True)


def task_lock_path(task_dir: Path, purpose: str) -> Path:
    base = task_dir.resolve()
    for root in (OTHER_TASKS_ROOT.parent.resolve(), HUB_ROOT.resolve()):
        if base.is_relative_to(root):
            relative = raw_key(task_dir) if task_dir.suffix == ".md" else base.relative_to(root)
            return META_DIR / "locks" / relative / f"{purpose}.lock"
    digest = hashlib.sha1(str(base).encode("utf-8")).hexdigest()[:16]
    return META_DIR / "locks" / f"ext-{digest}" / f"{purpose}.lock"


def now_iso() -> str:
    """Return local ISO timestamp with second precision."""
    return dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def sanitize_folder_name(name: str) -> str:
    """Sanitize a human-readable folder name for Windows paths."""
    cleaned = re.sub(r'[<>:"/\\|?*]+', "-", name).strip().rstrip(".")
    return cleaned or "未命名任务"


def resolve_cli(name: str) -> str:
    """Locate the agent executable or its Windows command shim."""
    found = shutil.which(f"{name}.cmd") or shutil.which(name)
    if not found:
        raise FileNotFoundError(f"Cannot find CLI executable for '{name}'")
    return found


def to_callout(kind: str, title: str, body: str, collapsed: bool = False) -> str:
    """Format an Obsidian callout block safely handling multi-line body text."""
    marker = "-" if collapsed else ""
    header = f"> [!{kind}]{marker} {title}".rstrip()
    lines = body.strip("\n").splitlines() if body.strip() else ["（无输出）"]
    quoted = "\n".join(f"> {line}" if line else ">" for line in lines)
    return f"{header}\n{quoted}\n"


def _yaml_scalar(raw: str) -> str:
    """Decode one YAML flow scalar (plain, 'single' or "double" quoted)."""
    value = raw.strip()
    if len(value) >= 2 and value.startswith('"') and value.endswith('"'):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, str) else value
        except json.JSONDecodeError:
            return value[1:-1]
    if len(value) >= 2 and value.startswith("'") and value.endswith("'"):
        return value[1:-1].replace("''", "'")
    return value


def _unwrap_model_names(value: Any, depth: int = 0) -> list[str]:
    """Recursively unwrap JSON/escaped layers around model names down to plain strings."""
    if isinstance(value, (list, tuple)):
        out: list[str] = []
        for item in value:
            out.extend(_unwrap_model_names(item, depth + 1))
        return out
    text = value if isinstance(value, str) else str(value)
    text = text.strip()
    if not text:
        return []
    if depth < 40 and (text[0] in "[\"'" or "\\" in text):
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if isinstance(parsed, (list, str)):
            return _unwrap_model_names(parsed, depth + 1)
        if '\\"' in text:
            return _unwrap_model_names(text.replace('\\"', '"').replace("\\\\", "\\"), depth + 1)
        if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
            return _unwrap_model_names(text[1:-1], depth + 1)
    return [text]


def normalize_model_list(*values: Any) -> list[str]:
    """Flatten, unwrap and de-duplicate (order preserved) model names."""
    items: list[str] = []
    for value in values:
        for name in _unwrap_model_names(value):
            if name not in items:
                items.append(name)
    return items


def _yaml_list_item(item: str) -> str:
    if re.fullmatch(r"[\w][\w .()/+\-]*", item) and item.casefold() not in {"null", "true", "false", "yes", "no", "on", "off", "~"}:
        return item
    return json.dumps(item, ensure_ascii=False)


def format_frontmatter_entry(key: str, value: Any, newline: str = "\n") -> str:
    """Render one frontmatter entry; `models` lists become clean YAML block lists."""
    if key == "models" and isinstance(value, (list, tuple)):
        items = normalize_model_list(list(value))
        if not items:
            return "models: []"
        return "models:" + "".join(f"{newline}  - {_yaml_list_item(i)}" for i in items)
    return f"{key}: {json.dumps(value, ensure_ascii=False)}"


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    """Parse simple flat YAML frontmatter (scalars plus block lists) used in task cards."""
    cleaned = text.lstrip("\ufeff")
    match = re.match(r"^---\r?\n(.*?)\r?\n---\r?\n(.*)$", cleaned, flags=re.DOTALL)
    if not match:
        return {}, text
    meta: dict[str, Any] = {}
    header_lines = match.group(1).splitlines()
    idx = 0
    while idx < len(header_lines):
        line = header_lines[idx]
        idx += 1
        if re.match(r"^[\w-]+:", line):
            k, v = line.split(":", 1)
            value = v.strip()
            if value == "":
                block: list[str] = []
                while idx < len(header_lines) and re.match(r"^[ \t]+-(?:[ \t]+|$)", header_lines[idx]):
                    block.append(_yaml_scalar(header_lines[idx].split("-", 1)[1]))
                    idx += 1
                meta[k] = block if block else value
                continue
            if value.startswith('"') and value.endswith('"'):
                try:
                    meta[k] = json.loads(value)
                except json.JSONDecodeError:
                    meta[k] = value[1:-1]
            else:
                meta[k] = value[1:-1].replace("''", "'") if value.startswith("'") and value.endswith("'") else value
    return meta, match.group(2)


def update_frontmatter(text: str, changes: dict[str, Any]) -> str:
    """Update known metadata fields and preserve the rest of the original YAML."""
    match = re.match(r"^(\ufeff?---)(\r?\n)(.*?)\r?\n---(?:\r?\n|$)", text, flags=re.DOTALL)
    if match is None:
        kept = [(key, value) for key, value in changes.items() if value is not None]
        if not kept:
            return text
        return "".join(["---\n", *(format_frontmatter_entry(key, value) + "\n"
                                  for key, value in kept), "---\n", text])
    prefix, newline, header = match.groups()
    for key, value in changes.items():
        if value is None:
            header = re.sub(rf"(?:\r?\n)?^{re.escape(key)}:[^\r\n]*(?:\r?\n[ \t]*-[ \t]+[^\r\n]*)*(?=\r?$)",
                            "", header, count=1, flags=re.MULTILINE)
            header = header.lstrip("\r\n")
            continue
        line = format_frontmatter_entry(key, value, newline)
        header, count = re.subn(rf"^{re.escape(key)}:[^\r\n]*(?:\r?\n[ \t]*-[ \t]+[^\r\n]*)*(?=\r?$)",
                                lambda _: line, header, count=1, flags=re.MULTILINE)
        if not count:
            header += (newline if header else "") + line
    return prefix + newline + header + newline + "---" + newline + text[match.end():]


def checkpoint_pattern(key: str) -> re.Pattern[str]:
    return re.compile(rf"^<!-- ad:{key} -->\r?\n(.*?)^<!-- /ad:{key} -->$", re.MULTILINE | re.DOTALL)


def replace_checkpoint(text: str, key: str, content: str) -> str:
    block = f"<!-- ad:{key} -->\n{content}<!-- /ad:{key} -->"
    return checkpoint_pattern(key).sub(lambda _: block, text, count=1)


def order_checkpoints(text: str, status: str) -> str:
    """Reorder only a contiguous set of managed blocks. Leave manual sections in place."""
    keys = ["alert", "goal", "constraints", "acceptance", "status", "next", "done", "evidence", "experiment"]
    blocks = {key: checkpoint_pattern(key).search(text) for key in keys}
    if not all(blocks.values()):
        return text
    found = sorted(blocks.values(), key=lambda match: match.start())
    if any(text[left.end():right.start()].strip() for left, right in zip(found, found[1:])):
        return text
    ordered = "\n\n".join(blocks[key].group() for key in keys)
    return text[:found[0].start()] + ordered + text[found[-1].end():]


_PROTECTED_INLINE = re.compile(
    r"(`+[^`]+`+|\[\[[^\]]+\]\]|\[[^\]]+\]\([^\n]*?\)|https?://[^\s<>)\]]+|&[A-Za-z0-9#]+;|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|\"[^\"\n]*\"|(?<!\w)'[^'\n]*'(?!\w)|（(?!\d+）)(?:[^（）\n]|\([^()\n]*\))*）|\((?!\d+\))(?:[^()\n]|\([^()\n]*\))*\))"
)
_REDUNDANT_PREFIX = re.compile(r"^(?:[-*+]\s+|(?:\(\d+\)|（\d+）|\d+[)）、])\s*|\d+\.\s+)")
_LIST_ITEM_LINE = re.compile(r"^([ \t]*)[-*+]\s+\S")
# Full-width colons may be followed by content directly; half-width colons
# need a following space. This keeps times (12:30), drive paths (C:\...),
# URLs and quoted keys from being mangled into "**12**:30".
_LABEL_COLON_FULL = re.compile(r"^([^\[*`：:\n]{2,20})：(?=\S|\s|$)")
_LABEL_COLON_HALF = re.compile(r"^([^\[*`：:\n]{2,20}):(?=\s|$)")


def _bold_leading_label(text: str) -> str:
    match = _LABEL_COLON_FULL.match(text) or _LABEL_COLON_HALF.match(text)
    if not match:
        return text
    prefix = match[1].strip()
    if not prefix or re.fullmatch(r"[\d\s.\-T]+", prefix) or prefix[0] in "\"'":
        return text
    colon = text[match.end(1)]
    rest = text[match.end(1) + 1:]
    if rest.startswith(("/", "\\")):
        return text
    return f"**{prefix}**{colon}{rest}"


def _clean_item_text(piece: str, *, bold_labels: bool = False) -> str:
    text = _REDUNDANT_PREFIX.sub("", piece.strip()).strip()
    if not text:
        return ""
    if bold_labels:
        text = _bold_leading_label(text)
    return text


def split_structured_prose(values: str | list[str]) -> tuple[str, list[str], bool]:
    """Split multiline/numbered/semicolon prose into (overview, items, is_single) while protecting URLs, quotes, parens, wikilinks and backticks."""
    raw_list = [values] if isinstance(values, str) else list(values)
    raw_pieces: list[str] = []
    for raw in raw_list:
        text = (raw or "").replace("\r\n", "\n").strip()
        if not text:
            continue
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line or re.match(r"^>\s*\[!ad-goal\b", line, flags=re.IGNORECASE):
                continue
            if line.startswith(">"):
                line = re.sub(r"^>\s?", "", line).strip()
                if not line:
                    continue
            if line.startswith(("|", ">", "#", "```", "~~~")):
                raw_pieces.append(line)
                continue
            if list_match := _LIST_ITEM_LINE.match(raw_line):
                indent = "  " if len(list_match.group(1)) >= 2 else ""
                if indent:
                    stripped_item = re.sub(r"^[-*+]\s+", "", line)
                    raw_pieces.append(f"{indent}- {stripped_item}")
                else:
                    raw_pieces.append(line)
                continue
            chunks = _PROTECTED_INLINE.split(line)
            rebuilt = []
            for idx, chunk in enumerate(chunks):
                if idx % 2 == 0:
                    part = re.sub(r"；|;", "\n", chunk)
                    part = re.sub(r"([\s：:])(?=(?:\(\d+\)|（\d+）|\d+[)）]))", r"\1\n", part)
                    part = re.sub(r"([\u4e00-\u9fff])(?=(?:\(\d+\)|（\d+）))", r"\1\n", part)
                    part = re.sub(r"(^|[\s。！？!?：:])(?=\d+\.\s+)", r"\1\n", part)
                    rebuilt.append(part)
                else:
                    rebuilt.append(chunk)
            for piece in "".join(rebuilt).splitlines():
                trimmed = piece.strip()
                if trimmed:
                    raw_pieces.append(trimmed)
    if not raw_pieces:
        return "", [], True
    if len(raw_pieces) == 1:
        only = raw_pieces[0]
        if re.match(r"^[ \t]+[-*+]\s+", only):
            return "", [only], False
        has_prefix = bool(_REDUNDANT_PREFIX.match(only))
        cleaned = _clean_item_text(only)
        return "", ([cleaned] if cleaned else []), not has_prefix
    first = raw_pieces[0]
    first_is_item = bool(_REDUNDANT_PREFIX.match(first)) or bool(re.match(r"^[ \t]+[-*+]\s+", first))
    has_explicit_follower = any(_REDUNDANT_PREFIX.match(p) or re.match(r"^[ \t]+[-*+]\s+", p) for p in raw_pieces[1:])
    preserve = lambda p: p if re.match(r"^[ \t]+[-*+]\s+", p) else _clean_item_text(p)
    if not first_is_item and (first.endswith(("：", ":")) or has_explicit_follower):
        items = [c for p in raw_pieces[1:] if (c := preserve(p))]
        return first, items, False
    items = [c for p in raw_pieces if (c := preserve(p))]
    return "", items, False


def goal_items(values: list[str] | str) -> str:
    """Format ad:goal body: keep single short sentence on one line, or render overview + bullet list."""
    overview, items, is_single = split_structured_prose(values)
    if not overview and is_single and len(items) == 1:
        return items[0]
    lines: list[str] = []
    if overview:
        lines.append(overview)
    for item in items:
        lines.append(item if re.match(r"^(?:[ \t]+[-*+]\s+|\||>|#|```|~~~)", item) else f"- {item}")
    return "\n".join(lines)


def split_progress_items(values: str | list[str], *, bold_labels: bool = False) -> list[str]:
    """Split append/multiline/numbered/semicolon clauses into flat items while protecting URLs, quotes, parens and existing list items."""
    raw_list = [values] if isinstance(values, str) else list(values)
    items: list[str] = []
    for raw in raw_list:
        text = (raw or "").strip()
        if not text:
            continue
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            if _LIST_ITEM_LINE.match(raw_line):
                cleaned = _clean_item_text(line, bold_labels=bold_labels)
                if cleaned:
                    items.append(cleaned)
                continue
            chunks = _PROTECTED_INLINE.split(line)
            rebuilt = []
            for idx, chunk in enumerate(chunks):
                if idx % 2 == 0:
                    part = re.sub(r"；|;", "\n", chunk)
                    part = re.sub(r"\s+(?=(?:\(\d+\)|（\d+）|\d+[)）])\s+)", "\n", part)
                    part = re.sub(r"([\u4e00-\u9fff])(?=(?:\(\d+\)|（\d+）))", r"\1\n", part)
                    part = re.sub(r"(^|[\s。！？!?：:])(?=\d+\.\s+)", r"\1\n", part)
                    rebuilt.append(part)
                else:
                    rebuilt.append(chunk)
            for piece in "".join(rebuilt).splitlines():
                cleaned = _clean_item_text(piece, bold_labels=bold_labels)
                if cleaned:
                    items.append(cleaned)
    return items


def structured_markdown(text: str) -> bool:
    return "\n" in text and bool(re.search(
        r"(?m)^(?:[ \t]*(?:`{3,}|~{3,}|[-*+]\s|\d+[.)]\s)|[#>|]|[ \t]{2,}\S)", text))


def brief_items(values: list[str] | str) -> str:
    text = "\n".join(values) if isinstance(values, list) else values
    if structured_markdown(text):
        return text.rstrip()
    """Split plain checkpoint prose at clause boundaries and retain Markdown blocks."""
    raw_list = [values] if isinstance(values, str) else list(values)
    items = []
    for value in raw_list:
        value = (value or "").strip()
        if not value:
            continue
        if value.startswith(("|", ">", "#", "```", "~~~")):
            items.append(value)
            continue
        for piece in split_progress_items([value], bold_labels=True):
            items.append("- " + piece)
    return "\n".join(items)


def update_summary_section(text: str, heading: str, values: list[str]) -> str:
    key, kind, title = SUMMARY_SECTIONS[heading]
    labels = labels_for_card(text)
    if labels is DECK_LABELS["en"]:
        title = labels["callouts"].get(key, labels.get(key, title))
    if checkpoint_pattern(key).search(text):
        formatter = goal_items if key == "goal" else brief_items
        body = sanitize_obsidian_links(formatter(values))
        return replace_checkpoint(text, key, to_callout(kind, title, body, collapsed=(key == "evidence")))
    # Historical summaries use indented bullets and may contain hand-written sections.
    expanded = split_progress_items(values) if len(values) == 1 else [
        item for v in values for item in (split_progress_items([v]) or [v.strip()]) if item
    ]
    block = f"- **{heading}**：\n" + "".join("  - " + value.replace("\n", "\n    ") + "\n" for value in expanded)
    match = re.search(rf"^- \*\*{re.escape(heading)}\*\*：\n(?:[ \t]+[^\n]*(?:\n|$))*", text, re.MULTILINE)
    if match is None:
        return f"{text.rstrip()}\n\n{block}"
    return text[:match.start()] + block + text[match.end():]


def labels_for_card(body: str) -> dict:
    return next((labels for labels in DECK_LABELS.values()
                 if re.search(rf'^# {re.escape(labels["overview"])}[ \t]*$', body, re.MULTILINE)), LABELS)


def update_displayed_status(
    text: str,
    status: str,
    review: str = "",
    *,
    alert_meta: dict[str, Any] | None = None,
    cause: str = "",
    recovery: str = "",
) -> str:
    if checkpoint_pattern("status").search(text):
        labels = labels_for_card(text)
        badge = labels["statusLabels"].get(status, status)
        english = labels is DECK_LABELS["en"]
        review_labels = labels["reviewLabels"] if english else REVIEW_LABELS
        review_badge = review_labels.get(review, review or ("— Unrecorded" if english else "— 未记录"))
        review_heading = "Review" if english else "复核"
        state_line = f"`{badge}` · {review_heading} `{review_badge}`"
        attention = status == "blocked" or review == "failed"
        normal = "" if attention else to_callout("ad-status", labels["current"], state_line)
        if attention:
            meta_payload = alert_meta or {
                "code": "ERR_REVIEW_FAILED" if review == "failed" else f"ERR_TASK_{status.upper()}",
                "category": "review" if review == "failed" else "execution",
                "round": 1,
            }
            block_type = "复核未通过" if review == "failed" else badge
            reason_line = cause or state_line
            anchor_id = meta_payload.get("anchor_id")
            rec_line = recovery or (
                f"请检查异常日志并修订或回滚；回滚锚点 `{anchor_id}`"
                if anchor_id else "请检查异常日志与任务状态后决定重试、改派或关闭"
            )
            body = (
                f"- **阻塞类型**：{block_type}\n"
                f"- **触发原因**：{reason_line}\n"
                f"- **恢复建议与回滚锚点**：{rec_line}"
            )
            alert = f"<!-- ad:alert-meta {json.dumps(meta_payload, ensure_ascii=False)} -->\n" + to_callout(
                "ad-alert", "当前状态 · 需要处理", body
            )
        else:
            alert = ""
        text = replace_checkpoint(text, "status", normal)
        return order_checkpoints(replace_checkpoint(text, "alert", alert), status)
    return re.sub(r"^- \*\*当前状态\*\*：`[^`\n]*`", lambda _: f"- **当前状态**：`{status}`",
                  text, count=1, flags=re.MULTILINE)


def normalize_yaml_path(value: str) -> str:
    """Use forward slashes for Windows paths so YAML double quotes never fail."""
    return value.replace("\\", "/") if re.match(r"^[A-Za-z]:\\", value) else value


FRONTMATTER_PRESERVED_RELATIONS = {"parent", "merged_task_ids"}


def relation_link(value: str) -> str:
    reference = value.strip()
    wrapped = False
    while reference.startswith("[[") and reference.endswith("]]"):
        reference = reference[2:-2]
        wrapped = True
    if wrapped:
        reference = re.split(r"[|#]", reference, maxsplit=1)[0].strip()
    if reference.lower().endswith(".md"):
        reference = reference[:-3]
    if not reference:
        return ""
    vault = Path(os.environ.get("AGENTDECK_OBSIDIAN_DIR") or HUB_ROOT)
    found = card_codes.lookup(vault, reference)
    target = Path(found["path"]).stem if found else reference
    return "[[" + target + "]]"


def merge_relation_values(existing: list[str], additions: list[str]) -> list[str]:
    return list(dict.fromkeys(filter(None, (relation_link(value) for value in [*existing, *additions]))))


def sync_card_relations(summary: str) -> str:
    fields = card_codes.metadata(summary)
    self_task_id = str(fields.get("task_id") or "").strip()
    entries = []
    changes = {}
    labels = labels_for_card(summary)
    for key, label in labels["relationLabels"].items():
        original = card_codes.values(fields, key)
        if key == "merged_task_ids" and self_task_id:
            original = [value for value in original if value.strip() != self_task_id]
        links = list(dict.fromkeys(filter(None, (relation_link(value) for value in original))))
        if links:
            entries.append((label, links))
            if key not in FRONTMATTER_PRESERVED_RELATIONS:
                changes[key] = links if isinstance(fields.get(key), list) else links[0]
    if changes:
        summary = update_frontmatter(summary, changes)
    total = sum(len(links) for _, links in entries)
    english = labels is DECK_LABELS["en"]
    separator = ": " if english else "："
    heading = f"**{labels['callouts']['relations']}**{separator}"
    if total == 0:
        rendered = heading + ("None" if english else "无") + "\n"
    elif total == 1:
        label, links = entries[0]
        rendered = f"{heading}{label} {links[0]}\n"
    else:
        joiner = ", " if english else "、"
        rendered = "\n".join(f"- **{label}**{separator}" + joiner.join(links) for label, links in entries) + "\n"
    if checkpoint_pattern("relations").search(summary):
        return replace_checkpoint(summary, "relations", rendered)
    block = f"<!-- ad:relations -->\n{rendered}<!-- /ad:relations -->"
    unclosed = re.compile(r"^<!-- ad:relations -->[ \t]*\r?\n[\s\S]*?(?=^<!-- ad:|^# |\Z)", re.MULTILINE)
    if unclosed.search(summary):
        return unclosed.sub(lambda _: block + "\n\n", summary, count=1)
    meta_block = checkpoint_pattern("meta").search(summary)
    if meta_block:
        return summary[:meta_block.end()] + "\n\n" + block + summary[meta_block.end():]
    overview = re.search(rf"^# (?:{OVERVIEW_HEADINGS})", summary, re.MULTILINE)
    if overview:
        return summary[:overview.start()] + block + "\n\n" + summary[overview.start():]
    return summary


def style_card_summary(summary: str) -> str:
    """Refresh the managed title and the short metadata row without rewriting YAML."""
    meta, _ = parse_frontmatter(summary)
    header = summary.split("\n---\n", 1)[0]
    if not meta or not ("ad-card" in meta.get("cssclasses", "") or re.search(r"^\s*- ad-card$", header, re.MULTILINE)):
        return summary
    ad_header = re.search(r'^<div class="ad-header">.*?</div>[ \t]*$', summary, re.MULTILINE)
    heading = re.search(r"^# (?:断点摘要[：:]\s*)?(.+)$", summary, re.MULTILINE)
    if not ad_header and not heading:
        return summary
    status = meta.get("status", "")
    attention = status in {"blocked", "failed", "needs_reassignment", "orphaned"} or meta.get("review_status") == "failed"
    focus = "alert" if attention else "evidence" if status in {"closed", "completed"} else "next"
    stamp = meta.get("updated_at") or meta.get("created_at") or ""
    try:
        # Accept both Python local timestamps and Deck Core/Remote ISO "Z" stamps.
        updated = dt.datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        if updated.tzinfo:
            updated = updated.astimezone(dt.timezone(dt.timedelta(hours=8)))
        stamp = updated.strftime("%m-%d %H:%M")
    except ValueError:
        stamp = stamp.replace("T", " ")[:16]
    workspace = normalize_yaml_path(meta.get("workspace", ""))
    project = meta.get("project", "")
    card_labels = labels_for_card(summary)
    labels = card_labels["statusLabels"]
    status_text = labels.get(status, status)
    if status in STATUS_LABELS and " " in status_text:
        status_text = status_text.split(" ", 1)[1]
    card_lang = "en" if card_labels is DECK_LABELS["en"] else "zh"
    inbox = card_codes.resolve_inbox_folder(OTHER_TASKS_ROOT.parent, card_lang)
    parts = [(card_labels["project"], project if project and project != "null" else inbox, ""),
             (card_labels["status"], status_text, ""), (card_labels["updated"], stamp, ""),
             (card_labels["workspace"], workspace.rstrip("/").rsplit("/", 1)[-1], workspace)]
    row = "".join(
        f'<span title="{html.escape(full, quote=True)}"><b>{label}</b> {html.escape(value)}</span>'
        for label, value, full in parts if value
    )
    block = f'<div class="ad-meta" data-focus="{focus}" data-status="{html.escape(status, quote=True)}">{row}</div>\n'
    if ad_header:
        code = html.escape(meta.get("code", "") or "")
        title = html.escape(" ".join((meta.get("title") or "").splitlines()) or "任务")
        header_html = f'<div class="ad-header"><span class="ad-code">{code}</span><span class="ad-title">{title}</span></div>'
        summary = summary[:ad_header.start()] + header_html + summary[ad_header.end():]
    elif heading:
        summary = summary[:heading.start()] + "# " + heading[1] + summary[heading.end():]
    if checkpoint_pattern("meta").search(summary):
        summary = replace_checkpoint(summary, "meta", block)
        summary = sync_card_relations(summary)
    elif heading:
        end = heading.start() + len("# " + heading[1])
        summary = (summary[:end] + "\n\n<!-- ad:meta -->\n" + block + "<!-- /ad:meta -->\n\n" +
                   summary[end:].lstrip("\n"))
    summary = re.sub(r"^(> \[!)ad-status(\] (?:关键约束|方案与关键约束))$", r"\1ad-constraint\2", summary, flags=re.MULTILINE)
    summary = re.sub(r"^(> \[!)ad-evidence(\] (?:验证与证据|实验调度与回执))$",
                     r"\1ad-reference\2", summary, flags=re.MULTILINE)
    return order_checkpoints(summary, status)


def dump_frontmatter(meta: dict[str, str], body: str) -> str:
    """Serialize flat YAML frontmatter back to Markdown."""
    lines = ["---"]
    for k, v in meta.items():
        if isinstance(v, (list, tuple)):
            lines.append(format_frontmatter_entry(k, list(v)) if k == "models"
                         else f"{k}:" + "".join(f"\n  - {_yaml_list_item(str(i))}" for i in v))
        elif v.startswith("[") and v.endswith("]"):
            lines.append(f"{k}: {v}")
        else:
            cleaned = normalize_yaml_path(v) if k in ("workspace", "worktree") else v
            escaped = cleaned.replace("\\", "\\\\").replace('"', '\\"')
            lines.append(f'{k}: "{escaped}"')
    lines.append("---")
    return "\n".join(lines) + "\n" + body.lstrip("\r\n")


def format_relative_time(ts_str: str) -> str:
    """Format timestamp with today/yesterday emphasis so recent edits stand out."""
    clean = ts_str.strip()
    if len(clean) < 16:
        return clean or "—"
    try:
        parsed_dt = dt.datetime.strptime(clean[:19], "%Y-%m-%d %H:%M:%S")
    except ValueError:
        try:
            parsed_dt = dt.datetime.strptime(clean[:16], "%Y-%m-%d %H:%M")
        except ValueError:
            return clean
    today = dt.date.today()
    hm = parsed_dt.strftime("%H:%M")
    if parsed_dt.date() == today:
        return f"**今天 {hm}**"
    if parsed_dt.date() == today - dt.timedelta(days=1):
        return f"昨天 {hm}"
    return parsed_dt.strftime("%m-%d %H:%M")


def _clean_snippet(raw: str, limit: int = 44) -> str:
    """Strip markdown syntax into a single-line table-safe summary."""
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", raw)
    text = re.sub(r"\[\[((?:(?!\]\])[^\r\n])*?)\]\]", lambda match: match[1].split("|", 1)[-1], text)
    text = text.replace("**", "").replace("`", "").replace("|", "｜")
    text = re.sub(r"\s+", " ", text).strip(" -·。，")
    if len(text) > limit:
        text = text[: limit - 1] + "…"
    return text or "—"


def extract_overview_focus(body: str, status: str) -> str:
    """Pick the most informative 1-line progress/next-step note from 断点摘要.md."""
    preferred = (
        ["未完成 / 下一步", "接续", "最近调度回读", "已完成"]
        if status != "closed"
        else ["已完成", "验证与证据路径"]
    )
    for heading in preferred:
        if heading in SUMMARY_SECTIONS:
            section = checkpoint_pattern(SUMMARY_SECTIONS[heading][0]).search(body)
            if section:
                for line in section.group(1).splitlines():
                    candidate = line.removeprefix(">").strip().removeprefix("- ").strip()
                    if candidate and not candidate.startswith(("[!", "（")):
                        return _clean_snippet(candidate)
        m = re.search(rf"^- \*\*{re.escape(heading)}[^*\n]*\*\*[:：]?[ \t]*(.*)$", body, re.MULTILINE)
        if not m:
            continue
        inline = m.group(1).strip()
        if inline and not inline.startswith("（"):
            return _clean_snippet(inline)
        rest = body[m.end():]
        for line in rest.splitlines():
            if not line.strip():
                continue
            if not line.startswith((" ", "\t")):
                break
            candidate = line.strip().lstrip("-").strip()
            if candidate and not candidate.startswith("（"):
                return _clean_snippet(candidate)
    for line in body.splitlines():
        s = line.strip()
        if s and not s.startswith(("#", ">", "|", "<!--", "- **当前状态", "- **交互记录")):
            if re.match(r"^[-*\d.]+\s+", s):
                s = re.sub(r"^[-*\d.]+\s+", "", s)
                return _clean_snippet(s)
    return "—"


def cards():
    for folder in card_codes.PROJECT_FOLDERS:
        yield from (PROJECTS_ROOT.parent / folder).glob("*/*.md")
    for folder in card_codes.INBOX_FOLDERS:
        yield from (OTHER_TASKS_ROOT.parent / folder).glob("*.md")


def fields(path: Path) -> dict[str, str]:
    return parse_frontmatter(path.read_text(encoding="utf-8-sig"))[0]


def split_card(text: str) -> tuple[str, str]:
    for match in HISTORY_HEADER.finditer(text):
        # An example inside fenced Markdown cannot separate the checkpoint from its history.
        if list(markdown_lines(text[:match.start()] + "---"))[-1][1]:
            before, after = text[:match.start()], text[match.end():]
            for dmatch in DETAILS_HEADER.finditer(after):
                if list(markdown_lines(after[:dmatch.start()] + "---"))[-1][1]:
                    return before.rstrip() + "\n\n" + after[dmatch.start():].lstrip(), after[:dmatch.start()]
            return before, after
    return text, ""


def card_heading(text: str) -> str:
    """Keep a legacy card's section title until it is intentionally rewritten."""
    match = re.search(rf"(?m)^(#{{1,2}} (?:{PROGRESS_HEADINGS}))[ \t]*\r?$", text)
    return match[1] if match else f"# {INTERACTIONS_HEADING}"


def join_card(summary: str, history: str, heading: str = f"# {INTERACTIONS_HEADING}") -> str:
    header = f"---\n\n{heading}\n\n<!-- ad:interactions -->"
    for dmatch in DETAILS_HEADER.finditer(summary):
        if list(markdown_lines(summary[:dmatch.start()] + "---"))[-1][1]:
            upper = summary[:dmatch.start()].rstrip()
            details = summary[dmatch.start():].lstrip()
            body = style_history(history).rstrip()
            parts = [upper, header]
            if body:
                parts.append(body)
            parts.append(details)
            return "\n\n".join(parts)
    return summary.rstrip() + "\n\n" + header + "\n\n" + style_history(history)


_UNKNOWN_PROGRESS_TOKENS = {"未知", "默认", "unknown", "default"}


def _clean_progress_token(value: str | None) -> str:
    text = (value or "").strip()
    return "" if not text or text.casefold() in _UNKNOWN_PROGRESS_TOKENS else text


def default_progress_model(label: str) -> str:
    return ""


def progress_heading(
    controller: str,
    stamp: str,
    model: str = "",
    effort: str = "",
    sub_agent: str = "",
    sub_model: str = "",
    sub_effort: str = "",
) -> str:
    """Render one pure-timestamp progress H2 (`## YYYY-MM-DD HH:mm:ss`)."""
    return f"## {stamp}"


def format_model_token_line(
    agent: str,
    model: str = "",
    effort: str = "",
    status_suffix: str = "",
) -> str:
    """Format a backtick-wrapped identity capsule line, omitting unknown/default items."""
    raw = (agent or "主控").strip() or "主控"
    if is_web_agent(raw) or raw.casefold() == "web":
        label = resolve_web_ai_label(raw, model)
        return f"`Web` · `{label}`" if label else "`Web`"
    tokens = [
        raw,
        _clean_progress_token(model),
        _clean_progress_token(effort),
        (status_suffix or "").strip(),
    ]
    return " · ".join(f"`{t}`" for t in tokens if t)


def format_model_callout(
    controller: str,
    model: str = "",
    effort: str = "",
    subagents: list[dict[str, str]] | None = None,
) -> str:
    """Render > [!ad-model] callout for single-agent or multi-agent rounds."""
    if not subagents:
        line = format_model_token_line(controller, model, effort)
        return to_callout("ad-model", "model", line).rstrip()
    lines = [f"- **总控**：{format_model_token_line(controller, model, effort)}"]
    for idx, sub in enumerate(subagents, start=1):
        lines.append(
            f"- **Subagent {idx}**："
            + format_model_token_line(
                sub.get("agent", ""),
                sub.get("model", ""),
                sub.get("effort", ""),
                sub.get("status_suffix", ""),
            )
        )
    return to_callout("ad-model", "协同模型", "\n".join(lines)).rstrip()


def comment_heading(agent: str, stamp: str, detail: str = "", model: str = "", effort: str = "") -> str:
    """Compatibility wrapper: standalone note carries H2 + [!ad-model]."""
    heading = progress_heading(agent, stamp)
    model_box = format_model_callout(agent, model=model, effort=effort)
    parts = [heading, model_box]
    if detail:
        parts.append(f"**{detail}**")
    return "\n\n".join(parts)


def prepend_history(history: str, block: str) -> str:
    """Insert a new timeline entry at the top of history (newest first)."""
    entry = block.strip()
    existing = history.strip()
    if not existing:
        return entry + "\n"
    match = re.match(r"^<!-- ad:volume:\d+ -->[ \t]*(?:\r?\n### 第 \d+ 卷[ \t]*)?\r?\n", existing)
    if match:
        prefix = existing[:match.end()].rstrip()
        rest = existing[match.end():].lstrip()
        return f"{prefix}\n\n{entry}\n\n---\n\n{rest}\n" if rest else f"{prefix}\n\n{entry}\n"
    return f"{entry}\n\n---\n\n{existing}\n"


def _split_latest_h2(history: str) -> tuple[str, str, str]:
    existing = history.strip()
    if not existing:
        return "", "", ""
    vol_match = re.match(r"^<!-- ad:volume:\d+ -->[ \t]*(?:\r?\n### 第 \d+ 卷[ \t]*)?\r?\n", existing)
    prefix = existing[:vol_match.end()] if vol_match else ""
    rest = existing[vol_match.end():] if vol_match else existing
    sep = re.search(r"\r?\n---\r?\n", rest)
    head = rest[:sep.start()].rstrip() if sep else rest.rstrip()
    tail = rest[sep.start():] if sep else ""
    return prefix, head, tail


def attach_subagent_to_latest_h2(history: str, subagent_block: str) -> str:
    """Legacy wrapper: append a raw sub-agent block to the newest H2 entry."""
    existing = history.strip()
    if not existing:
        return subagent_block.strip() + "\n"
    prefix, head, tail = _split_latest_h2(existing)
    if not re.search(r"(?m)^## ", head):
        return prepend_history(history, subagent_block)
    return f"{prefix}{head}\n\n{subagent_block.strip()}{tail}\n"


def attach_subagent_structured(
    history: str,
    sub_agent: str,
    sub_model: str = "",
    sub_effort: str = "",
    status_suffix: str = "",
    sub_summary: str = "",
    callouts: list[str] | None = None,
    force_h3: bool = False,
    show_inline_summary: bool = False,
) -> str:
    """Attach a sub-agent to the latest H2, upgrading [!ad-model] and rendering H3 for >=2 subagents, child backfills, or Web rounds."""
    callout_body = "\n\n".join(c.strip() for c in (callouts or []) if c.strip())
    sub_line = format_model_token_line(sub_agent, sub_model, sub_effort, status_suffix)
    existing = history.strip()
    if not existing:
        model_box = format_model_callout("主控", subagents=[{
            "agent": sub_agent, "model": sub_model, "effort": sub_effort, "status_suffix": status_suffix,
        }])
        parts = [progress_heading("主控", now_iso()), model_box]
        if force_h3:
            parts.append("### Subagent 1")
        if sub_summary.strip():
            parts.append(sub_summary.strip())
        if callout_body:
            parts.append(callout_body)
        return "\n\n".join(parts) + "\n"

    prefix, head, tail = _split_latest_h2(existing)
    if not re.search(r"(?m)^## ", head):
        blocks = [sub_summary, callout_body] if show_inline_summary else [callout_body]
        return prepend_history(history, "\n\n".join(filter(None, blocks)) or sub_line)

    is_web_round = bool(re.search(r"(?m)^> (?:-\s*\*\*总控\*\*：)?`Web`(?:\s|·|$)", head))

    # 1. Update > [!ad-model] callout in `head`
    existing_subs = re.findall(r"(?m)^> - \*\*Subagent (\d+)\*\*：", head)
    next_idx = (max(int(x) for x in existing_subs) + 1) if existing_subs else 1
    if next_idx == 1:
        single_match = re.search(r"(?m)^> \[!ad-model\] model\r?\n> ([^\r\n]+)", head)
        if single_match:
            ctrl_line = single_match.group(1).strip()
            replacement = (
                "> [!ad-model] 协同模型\n"
                f"> - **总控**：{ctrl_line}\n"
                f"> - **Subagent 1**：{sub_line}"
            )
            head = head[:single_match.start()] + replacement + head[single_match.end():]
        else:
            # Legacy H2 without [!ad-model]: insert [!ad-model] right after H2 line.
            h2_match = re.search(r"(?m)^## [^\r\n]+", head)
            if h2_match:
                ctrl_line = format_model_token_line("主控")
                model_box = (
                    "> [!ad-model] 协同模型\n"
                    f"> - **总控**：{ctrl_line}\n"
                    f"> - **Subagent 1**：{sub_line}"
                )
                head = head[:h2_match.end()] + "\n\n" + model_box + head[h2_match.end():]
    else:
        collab_match = re.search(r"(?m)^> \[!ad-model\] 协同模型(?:\r?\n> .*)+", head)
        if collab_match:
            head = (
                head[:collab_match.end()]
                + f"\n> - **Subagent {next_idx}**：{sub_line}"
                + head[collab_match.end():]
            )

    # 2. Enforce H3 isolation rule: manual single non-Web subagent omits H3;
    #    child-task backfills, Web-delegated rounds, and >=2 subagents emit ### Subagent N.
    if next_idx == 1 and not (force_h3 or is_web_round):
        parts = [head]
        if show_inline_summary and sub_summary.strip():
            parts.append(sub_summary.strip())
        if callout_body:
            parts.append(callout_body)
        return f"{prefix}" + "\n\n".join(parts) + f"{tail}\n"

    if next_idx == 1:
        sub_parts = ["### Subagent 1"]
        if sub_summary.strip():
            sub_parts.append(sub_summary.strip())
        if callout_body:
            sub_parts.append(callout_body)
        return f"{prefix}{head}\n\n" + "\n\n".join(sub_parts) + f"{tail}\n"

    if next_idx == 2 and not re.search(r"(?m)^### Subagent 1\b", head):
        first_block = re.search(r'(?m)^(?:> \[!ad-(?:dispatch|reply|trace)\]|<div class="ad-receipt")', head)
        if first_block:
            head = head[:first_block.start()] + "### Subagent 1\n\n" + head[first_block.start():]

    sub_parts = [f"### Subagent {next_idx}"]
    if sub_summary.strip():
        sub_parts.append(sub_summary.strip())
    if callout_body:
        sub_parts.append(callout_body)
    return f"{prefix}{head}\n\n" + "\n\n".join(sub_parts) + f"{tail}\n"


def update_subagent_by_id(history: str, child_id: str, sub_line: str, body: str) -> str | None:
    """Refresh a backfilled child in its original round, if already attached."""
    marker = re.search(rf"(?m)^<!--[ \t]*ad:sub:{re.escape(child_id)}[ \t]*-->[ \t]*$", history)
    if not marker:
        return None

    boundaries = re.compile(r"(?m)^(?:### Subagent (?P<index>\d+)[^\n]*|(?P<round>## [^\n]*)|---[ \t]*$)")
    section = round_heading = None
    for boundary in boundaries.finditer(history, 0, marker.start()):
        section = boundary
        if boundary["round"]:
            round_heading = boundary
        elif not boundary["index"]:
            round_heading = None
    section_start = section.end() if section else 0
    next_section = boundaries.search(history, marker.end())
    section_end = next_section.start() if next_section else len(history)
    index = section["index"] if section else None
    if index:
        before_marker = history[section_start:marker.start()]
        start = section_start + len(before_marker) - len(before_marker.lstrip())
        end = start + len(history[start:section_end].rstrip())
    else:
        # Inline children follow the controller's content, so only replace their
        # receipt (when present), marker, and contiguous child callouts.
        capsule = re.search(
            r'(?m)^<div class="ad-receipt" [^\n]*</div>\n+(?:[^\n]+\n+)?\Z',
            history[section_start:marker.start()],
        )
        start = section_start + capsule.start() if capsule else marker.start()
        end = marker.end()
        child_callout = re.compile(
            r"\s*^> \[!ad-(dispatch|reply|trace)\][^\n]*(?:\n>[^\n]*)*", re.M,
        )
        while callout := child_callout.match(history, end, section_end):
            end = callout.end()
            if callout[1] == "trace":
                break

    before = history[:start]
    if round_heading:
        model_box = re.compile(r"(?m)^> \[!ad-model\] 协同模型(?:\n> [^\n]*)+")
        model_row = re.compile(rf"(?m)^> - \*\*Subagent {index or 1}\*\*：[^\n]*$")
        box = model_box.search(before, round_heading.end())
        if box:
            updated_box = model_row.sub(lambda _: f"> - **Subagent {index or 1}**：{sub_line}", box[0], count=1)
            before = before[:box.start()] + updated_box + before[box.end():]
    return before + body + history[end:]


def format_handoff_reply_callout(raw_reply: str, *, legacy_atx: bool = False) -> str:
    """Wrap a reply, showing receipt metadata before the demoted body."""
    receipt = parse_receipt_header(raw_reply)
    if not receipt and legacy_atx:
        return to_callout("ad-reply", "Reply", message_markdown(raw_reply, 6), collapsed=True).rstrip()
    atx = re.compile(r"^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$")
    transformed: list[str] = []
    reply_body = receipt.body if receipt else raw_reply
    for line, plain in markdown_lines(reply_body.strip()):
        if plain:
            if m := atx.match(line):
                inner = m.group(2).strip()
                if not (inner.startswith("**") and inner.endswith("**") and len(inner) > 4):
                    inner = f"**{inner}**"
                line = inner
            line = sanitize_obsidian_links(line)
        transformed.append(line)
    body = "\n".join(transformed).strip()
    if receipt:
        metadata = " · ".join([f"**{receipt.status}**", *(inline_code(field) for field in receipt.fields)])
        body = "\n\n".join(filter(None, (metadata, body)))
    return to_callout("ad-reply", "Reply", body, collapsed=True).rstrip()


def format_attachment_callout(title: str, body: str, lang: str = "") -> str:
    """Wrap verbatim archive text in > [!ad-attachment]- <title> with optional fenced code block."""
    clean_title = " ".join(title.splitlines()).strip() or "附件（点击展开）"
    normalized_body = body.replace("\r\n", "\n").strip("\n")
    if not normalized_body.strip():
        raise ValueError("附件正文不能为空。")
    clean_lang = lang.strip()
    if clean_lang and any(ch.isspace() or ch == "`" for ch in clean_lang):
        raise ValueError("--attachment-lang 不能包含空白字符或反引号。")
    inner = normalized_body
    if clean_lang:
        max_run = max((len(m.group(0)) for m in re.finditer(r"`+", normalized_body)), default=0)
        fence = "`" * max(3, max_run + 1)
        inner = f"{fence}{clean_lang}\n{normalized_body}\n{fence}"
    quoted = "\n".join(f"> {line}" if line else ">" for line in inner.split("\n"))
    return f"> [!ad-attachment]- {clean_title}\n{quoted}"


def append_progress(
    history: str,
    agent: str,
    stamp: str,
    log: str,
    detail: str = "",
    model: str = "",
    effort: str = "",
    controller: str = "",
    sub_agent: str = "",
    sub_model: str = "",
    sub_effort: str = "",
    extra_blocks: list[str] | None = None,
) -> str:
    """Prepend a pure-timestamp H2 + [!ad-model] + bulleted summary under # 进展与执行记录."""
    raw = log.rstrip()
    if raw.strip():
        if structured_markdown(raw) or raw.startswith("- "):
            body = message_markdown(raw)
        else:
            body = message_markdown(brief_items([raw]))
    else:
        body = ""
    ctrl = controller or agent
    heading = progress_heading(ctrl, stamp)
    subagents = (
        [{"agent": sub_agent, "model": sub_model, "effort": sub_effort}]
        if sub_agent.strip()
        else None
    )
    model_box = format_model_callout(ctrl, model=model, effort=effort, subagents=subagents)
    parts = [heading, model_box]
    if detail:
        parts.append(f"**{detail}**")
    if body:
        parts.append(body)
    for extra in extra_blocks or ():
        if extra.strip():
            parts.append(extra.strip())
    block = "\n\n".join(parts)
    return prepend_history(history, block)


def resolve_card(value: Path) -> Path:
    path = value.resolve()
    legacy_note = path.name in SUMMARY_NAMES or re.fullmatch(r"(?:Transcript|交互记录)(?:-\d+)?\.md", path.name)
    candidate_roots = [OTHER_TASKS_ROOT.parent.resolve()]
    hub_resolved = HUB_ROOT.resolve()
    if hub_resolved not in candidate_roots:
        candidate_roots.append(hub_resolved)
    for root in candidate_roots:
        if path.is_relative_to(root):
            rel = path.relative_to(root)
            if rel.parts and rel.parts[0] in card_codes.CARD_FOLDERS:
                if path.is_file() and path.suffix == ".md" and not legacy_note:
                    return path
                if legacy_note:
                    path = path.parent
                reference = str(path)
                if found := card_codes.lookup(root, reference):
                    return Path(found["path"])
                for name in SUMMARY_NAMES:
                    if (path / name).is_file():
                        return path / name
    if not value.is_absolute():
        for root in candidate_roots:
            reference = str(value.parent if legacy_note else value)
            if found := card_codes.lookup(root, reference):
                return Path(found["path"])
    raise ValueError(f"找不到任务卡：{value}")


def writable_card(value: Path) -> Path:
    card = resolve_card(value)
    if card.name in SUMMARY_NAMES:
        raise ValueError("旧任务目录须先在派单结束后无损合并，再更新任务卡")
    if fields(card).get("source") == "agentdeck":
        raise ValueError("此任务卡由 Deck Core 管理，请通过原任务更新")
    return card


def raw_key(card: Path) -> Path:
    card = resolve_card(card)
    defaults = card.parent if card.name in SUMMARY_NAMES else card.with_suffix("")
    vault_root = OTHER_TASKS_ROOT.parent.resolve()
    rel_base = vault_root if defaults.resolve().is_relative_to(vault_root) else HUB_ROOT.resolve()
    key = Path(fields(card).get("raw_key") or defaults.resolve().relative_to(rel_base))
    if key.is_absolute() or ".." in key.parts or not key.parts or key.parts[0] not in (*card_codes.CARD_FOLDERS, "by-id"):
        raise ValueError("无效的原始日志位置")
    return key


def project_for(workspace: Path, written: list[str], worktree: str = "") -> str:
    root = workspace.resolve()
    projects = [(name, Path(p).resolve()) for name, p in ROUTING.get("roots", {}).items() if str(p).strip()]
    parent_raw = str(ROUTING.get("projectParent", "")).strip()
    if parent_raw:
        parent = Path(parent_raw).resolve()
        if root.is_relative_to(parent) and root != parent:
            name = root.relative_to(parent).parts[0]
            projects.append((ROUTING.get("aliases", {}).get(name, name), parent / name))
    for name, project in projects:
        if not root.is_relative_to(project):
            continue
        for entry in written:
            file = (Path(worktree or root) / entry).resolve()
            if file.is_file() and (file.is_relative_to(project) or (worktree and file.is_relative_to(Path(worktree).resolve()))):
                relative = file.relative_to(project) if file.is_relative_to(project) else file.relative_to(Path(worktree).resolve())
                if not any(part.lower() in {".git", ".agentdeck/state", ".agentdeck", "node_modules", "__pycache__"} for part in relative.parts):
                    return ROUTING.get("aliases", {}).get(name, name)
    return ""


def collect_task_entries() -> list[dict[str, Any]]:
    layouts = [
        *((folder, "*/*/") for folder in card_codes.PROJECT_FOLDERS),
        *((folder, "*/") for folder in card_codes.INBOX_FOLDERS),
    ]
    legacy = [
        path for folder, pattern in layouts for name in SUMMARY_NAMES
        for path in (OTHER_TASKS_ROOT.parent / folder).glob(pattern + name)
    ]
    entries = {}
    for card in [*cards(), *legacy]:
        summary, history = split_card(card.read_text(encoding="utf-8-sig"))
        meta, body = parse_frontmatter(summary)
        if not meta.get("status") or (card.name not in SUMMARY_NAMES and not meta.get("task_id")):
            continue
        key = meta.get("task_id") or str(card.parent)
        entries.setdefault(key, {
            "status": meta["status"], "title": meta.get("title") or card.stem,
            "code": meta.get("code"), "parent": meta.get("parent"),
            "owner": meta.get("project") or "其他", "task_dir": str(card), "card_path": str(card),
            "updated_at": meta.get("updated_at") or dt.datetime.fromtimestamp(card.stat().st_mtime).isoformat(),
            "has_log": bool(history.strip()) or (card.name in SUMMARY_NAMES and any((card.parent / name).is_file() for name in TRANSCRIPT_NAMES)),
            "focus": extract_overview_focus(body, meta["status"]),
        })
    return sorted(entries.values(), key=lambda entry: entry["updated_at"], reverse=True)


def round_numbers(text: str) -> list[int]:
    rounds = {}
    for line, plain in markdown_lines(text):
        if plain:
            marker = re.fullmatch(r"<!--\s*round:(\d+)\s*-->\s*", line)
            heading = LEGACY_ROUND.match(line)
            if marker or heading:
                rounds[int(marker[1] if marker else heading[1] or heading[2])] = None
    return sorted(rounds)


def transcript_rounds(path: Path) -> list[int]:
    text = path.read_text(encoding="utf-8-sig")
    return round_numbers(split_card(text)[1] if HISTORY_HEADER.search(text) else text)


def active_transcript(history: str, new_volume: bool = False, prepend: bool = False) -> str:
    if prepend:
        lines = list(markdown_lines(history))
        markers = [(index, int(match[1])) for index, (line, plain) in enumerate(lines)
                   if plain and (match := VOLUME.fullmatch(line))]
        if markers:
            first_idx, first_vol = markers[0]
            end_idx = markers[1][0] if len(markers) > 1 else len(lines)
            rounds = round_numbers("\n".join(line for line, _ in lines[first_idx + 1:end_idx]))
            top_vol = max(vol for _, vol in markers)
        else:
            rounds = round_numbers(history)
            first_vol = 0
            top_vol = 0
        if not first_vol and not rounds:
            volume = 1
        elif rounds and (new_volume or len(rounds) >= ROUND_LIMIT):
            volume = (top_vol or 1) + 1
        else:
            return history
        body = history.strip()
        if volume > 1 and not markers:
            body = "<!-- ad:volume:1 -->\n\n" + body if body else "<!-- ad:volume:1 -->"
        head = f"<!-- ad:volume:{volume} -->"
        return style_history((head + "\n\n" + body) if body else head)
    volume, start = 0, 0
    lines = list(markdown_lines(history))
    for index, (line, plain) in enumerate(lines):
        if plain and (match := VOLUME.fullmatch(line)):
            volume, start = int(match[1]), index + 1
    rounds = round_numbers("\n".join(line for line, _ in lines[start:]))
    if not volume and not rounds:
        volume = 1
    elif rounds and (new_volume or len(rounds) >= ROUND_LIMIT):
        volume = (volume or 1) + 1
    else:
        return history
    prefix = history.rstrip()
    if volume > 1 and not any(plain and VOLUME.fullmatch(line) for line, plain in lines):
        prefix = "<!-- ad:volume:1 -->\n" + prefix
    return style_history(prefix + f"\n\n<!-- ad:volume:{volume} -->\n")


def run_manifests(task_dir: Path) -> list[tuple[Path, dict[str, Any]]]:
    records = [(path, json.loads(path.read_text(encoding="utf-8"))) for path in raw_dir_for_task(task_dir).glob("*.run.json")]
    return sorted(records, key=lambda record: record[1]["round"])


def latest_run_identity(task_dir: Path, agent: str) -> tuple[str, str]:
    """Return the newest model/effort a given agent actually used on this card."""
    for _, run in reversed(run_manifests(task_dir)):
        if run.get("agent") != agent:
            continue
        model = str(run.get("model") or "")
        return model, effort_label(model, str(run.get("effort") or ""))
    return "", ""


def check_git_context(cwd: Path) -> tuple[bool, str]:
    """Check whether cwd is a git repository and return short status if so."""
    proc = subprocess.run(
        ["git", "rev-parse", "--is-inside-work-tree"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=CREATE_NO_WINDOW,
        timeout=10,
    )
    if proc.returncode != 0 or proc.stdout.strip().lower() != "true":
        return False, ""
    st = subprocess.run(
        ["git", "status", "--short"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=CREATE_NO_WINDOW,
        timeout=10,
    )
    return True, st.stdout.strip()


def sanitize_obsidian_links(text: str) -> str:
    """Convert Codex file references to Obsidian-compatible local links."""
    pattern = re.compile(r"\[([^\]]+)\]\(<?/?([A-Za-z]:[/\\][^>\r\n]+?)(?::(\d+(?:-\d+)?))?>?\)")

    def link(label: str, raw_path: str, line_ref: str = "") -> str:
        norm_path = raw_path.replace("\\", "/")
        encoded = urllib.parse.quote(norm_path, safe="/:")
        suffix = f"（L{line_ref}）" if line_ref else ""
        return f"[{label}](<file:///{encoded.lstrip('/')}>)"

    def _replace(match: re.Match[str]) -> str:
        label, raw_path, line_ref = match.group(1), match.group(2), match.group(3)
        return link(label, raw_path) + (f"（L{line_ref}）" if line_ref else "")

    def citation(match: re.Match[str]) -> str:
        raw_path = match[1]
        label = raw_path.replace("\\", "/").rsplit("/", 1)[-1].replace("[", "\\[").replace("]", "\\]")
        return link(label, raw_path)

    cite = re.compile(r':codex-file-citation\{path="([^"\r\n]+)"[^}\r\n]*\}')
    return "\n".join("".join(
        re.sub(r"(?<!\\)\\(?=\.)", lambda _: "\\\\", pattern.sub(_replace, cite.sub(citation, part))) if i % 2 == 0 else part
        for i, part in enumerate(re.split(r"(`+[^`\n]+`+)", line))
    ) if plain else line for line, plain in markdown_lines(text)) + ("\n" if text.endswith("\n") else "")


def format_dispatch_prompt(prompt: str) -> str:
    """Render dispatch metadata and preserve Markdown block boundaries."""
    header = re.match(r"^\[(ORDER|HANDOFF)(?:\s*\|\s*([^\r\n]*))?\][ \t]*(?:\r?\n|$)", prompt.lstrip())
    body = (prompt.lstrip()[header.end():] if header else prompt).strip()
    lines: list[str] = []
    previous_plain = True
    previous_list = False
    for line, plain in markdown_lines(body):
        list_item = plain and bool(re.match(r"^ {0,3}(?:[-+*]|\d+[.)])\s+\S", line))
        opens_fence = previous_plain and not plain and bool(re.match(r"^ {0,3}(?:`{3,}|~{3,})", line))
        if (opens_fence or (list_item and not previous_list)) and lines and lines[-1].strip():
            lines.append("")
        lines.append(line)
        previous_list, previous_plain = list_item, plain
    formatted_body = message_markdown("\n".join(lines), 6)
    if not header:
        return formatted_body
    metadata = [f"**{header[1]}**"]
    for field in (header[2] or "").split("|"):
        if field := field.strip():
            delimiter = "`" * (max((len(run) for run in re.findall(r"`+", field)), default=0) + 1)
            metadata.append(f"{delimiter} {field} {delimiter}")
    return "\n\n".join(filter(None, (" · ".join(metadata), formatted_body)))


def format_duration_ms(ms: Any) -> str:
    """Format milliseconds concisely as seconds."""
    try:
        sec = float(ms) / 1000.0
        return f"{sec:.1f}s"
    except (TypeError, ValueError):
        return ""


def format_token_count(val: Any) -> str:
    """Format token count concisely (e.g. 88588 -> 88.6k)."""
    try:
        n = int(val)
        return f"{n / 1000:.1f}k" if n >= 1000 else str(n)
    except (TypeError, ValueError):
        return str(val)


def markdown_lines(text: str):
    """Mark prose outside backtick/tilde fences for heading and round parsing."""
    fence = ""
    for line in text.splitlines():
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if marker:
            run, rest = marker.groups()
            if not fence:
                fence = run
            elif run.startswith(fence) and not rest.strip():
                fence = ""
            yield line, False
        else:
            yield line, not fence


def style_history(history: str) -> str:
    if not history.strip():
        return ""
    legacy_heading = re.compile(r"^### 第 (\d+) 卷$")
    legacy_intro = re.compile(
        r"(?:> )?(?:"
        r"(?:\*\*)?断点摘要(?:\*\*)?\s*·\s*(?:\*\*)?工作区(?:\*\*)?(?:\s*[:：].*)?"
        r"|\[\[#[^\]\n]+\|断点摘要\]\]\s*·\s*[^·\n]+·\s*`[^`\n]+`"
        r")[ \t]*"
    )
    lines = list(markdown_lines(history))
    volumes = {int(match[1]) for line, plain in lines if plain
               and (match := VOLUME.fullmatch(line) or legacy_heading.fullmatch(line))}
    rendered = []
    last_volume = 0
    skip_separator = False
    for line, plain in lines:
        if skip_separator:
            if not line.strip():
                continue
            skip_separator = False
            if plain and line == "---":
                continue
        if plain and (match := VOLUME.fullmatch(line) or legacy_heading.fullmatch(line)):
            volume = int(match[1])
            if volume != last_volume:
                rendered.append(f"<!-- ad:volume:{volume} -->")
                if len(volumes) > 1:
                    rendered.append(f"### 第 {volume} 卷")
                last_volume = volume
        elif plain and legacy_intro.fullmatch(line):
            skip_separator = True
        elif line or not plain or not rendered or rendered[-1]:
            rendered.append(line)
    if not volumes:
        rendered.insert(0, "<!-- ad:volume:1 -->")
    return "\n".join(rendered).strip("\n") + "\n"


def message_markdown(text: str, minimum_heading: int = 4) -> str:
    lines = list(markdown_lines(text.strip()))
    atx = re.compile(r"^( {0,3})(#{1,6})(?=[ \t])")
    levels = [len(m[2]) for line, plain in lines if plain and (m := atx.match(line))]
    shift = max(0, minimum_heading - min(levels, default=minimum_heading))
    result = []
    for line, plain in lines:
        if plain:
            line = atx.sub(lambda m: m[1] + "#" * min(6, len(m[2]) + shift), line)
            line = sanitize_obsidian_links(line)
        result.append(line)
    return "\n".join(result)


_POWERSHELL_COMMAND = re.compile(
    r"""^(?:&\s*)?(?P<quote>["']?)(?:[a-z]:[\\/][^"'\r\n]*?[\\/])?(?:powershell|pwsh)(?:\.exe)?(?P=quote)\s+"""
    r"(?:(?:-(?:nologo|noprofile|noninteractive|sta|mta)\s+)|(?:-(?:executionpolicy|windowstyle)\s+\S+\s+))*"
    r"-(?:command|c)\s+", re.IGNORECASE,
)


def clean_shell_wrapper(cmd: str) -> str:
    """Produce a one-line display label. The original command stays in the JSONL."""
    text = cmd.strip()
    while match := _POWERSHELL_COMMAND.match(text):
        text = text[match.end():].strip()
        if len(text) >= 2 and text[0] == text[-1] and text[0] in ('"', "'"):
            text = text[1:-1].strip()
        text = text.replace("'\"'\"'", "'").replace("\"'\"'\"", '"')
    lines = text.splitlines()
    first = next((line.strip() for line in lines if line.strip()), "")
    return first[:117] + "…" if len(first) > 117 or len(lines) > 1 else first


@dataclass(frozen=True)
class TraceEvent:
    category: str
    label: str
    exit_code: int | None = None


def command_trace(command: str, code: int | None = None) -> TraceEvent:
    label = clean_shell_wrapper(command)
    verb = (label.split(maxsplit=1) or [""])[0].casefold()
    if verb in {"rg", "grep", "get-childitem", "select-string", "ls", "dir"}:
        return TraceEvent("检索", label, code)
    if verb in {"get-content", "get-item", "cat", "type"}:
        return TraceEvent("读取", label, code)
    return TraceEvent("命令", label or "未记录命令", code)


def format_claude_tool(name: str, tinput: dict[str, Any]) -> TraceEvent:
    if name in ("Read", "Edit", "Write") and tinput.get("file_path"):
        return TraceEvent("读取" if name == "Read" else "修改", normalize_yaml_path(str(tinput["file_path"])))
    if name == "Bash" and tinput.get("command"):
        return command_trace(str(tinput["command"]))
    if name in ("Grep", "Glob") and tinput.get("pattern"):
        return TraceEvent("检索", str(tinput["pattern"]))
    return TraceEvent("工具", name)


def trace_summary(events: list[TraceEvent]) -> list[str]:
    groups: dict[str, list[str]] = {}
    for event in events:
        groups.setdefault(event.category, []).append(event.label)
    lines = []
    for category, labels in groups.items():
        examples = list(dict.fromkeys(labels))[:2]
        display = "、".join(inline_code(label) for label in examples)
        lines.append(f"- {category} ×{len(labels)} · {display}")
    for event in events:
        if event.exit_code not in (None, 0):
            lines.append(f"- 非零返回 `exit={event.exit_code}` · {inline_code(event.label)}")
    return lines


def inline_code(text: str) -> str:
    text = " ".join(text.splitlines())
    fence = "`" * (1 + max((len(m) for m in re.findall(r"`+", text)), default=0))
    return f"{fence} {text} {fence}" if "`" in text else f"{fence}{text}{fence}"


def fenced_text(text: str) -> str:
    fence = "~" * max(3, 1 + max((len(m) for m in re.findall(r"~+", text)), default=0))
    return f"{fence}text\n{text}\n{fence}"


def effort_label(model: str, explicit: str = "") -> str:
    return explicit


_RECEIPT_HEADER = re.compile(r"^\[(DONE|DONE_WITH_FOLLOWUPS|PARTIAL|BLOCKED)[ \t]*\|([^\r\n]*)\][ \t]*$")
_RECEIPT_DEFAULTS = {
    "DONE": ("Work completed.", "工作已完成。"),
    "DONE_WITH_FOLLOWUPS": ("Work completed with follow-ups.", "工作已完成，仍有后续事项。"),
    "PARTIAL": ("Work partially completed.", "工作已部分完成。"),
    "BLOCKED": ("Work is blocked.", "工作受阻。"),
}
_RECEIPT_MARKER = re.compile(r"^(?:\*\*(?:FACT|ASSUMPTION|UNKNOWN)\*\*|FACT|ASSUMPTION|UNKNOWN)[ \t]*[:：]?$")
_INLINE_FACT = re.compile(r"^\*\*FACT\*\*(?:[ \t]*[:：][ \t]*|[ \t]+)")


@dataclass(frozen=True)
class ReceiptHeader:
    status: str
    fields: tuple[str, ...]
    body: str


def parse_receipt_header(reply: str) -> ReceiptHeader | None:
    """Read a Contract v1 receipt from the first non-empty line."""
    first, _, body = (reply or "").lstrip().partition("\n")
    match = _RECEIPT_HEADER.fullmatch(first.rstrip("\r"))
    if not match:
        return None
    mode, *metadata = (field.strip() for field in match[2].split("|"))
    if not mode:
        return None
    return ReceiptHeader(match[1], (mode, *(field for field in metadata if field)), body)


def format_receipt_capsule(receipt: ReceiptHeader) -> str:
    mode, *metadata = receipt.fields
    spans = [
        f'<span class="ad-receipt-status">{html.escape(receipt.status)}</span>',
        f'<span class="ad-receipt-mode">{html.escape(mode)}</span>',
    ]
    for field in metadata:
        kind = "cause" if field.partition(":")[0].strip().lower() == "cause" and ":" in field else "meta"
        spans.append(f'<span class="ad-receipt-{kind}">{html.escape(field)}</span>')
    return f'<div class="ad-receipt" data-status="{receipt.status.lower()}">{"".join(spans)}</div>'


def reply_excerpt(reply: str, limit: int = 200) -> str:
    """Pick one informative line from a reply for the timeline body."""
    receipt = parse_receipt_header(reply)
    lines = (line for line, plain in markdown_lines(receipt.body) if plain) if receipt else (reply or "").splitlines()
    for line in lines:
        stripped = line.strip()
        text = re.sub(r"^(?:[-*][ \t]+|>[ \t]*)+", "", stripped).strip()
        if _RECEIPT_MARKER.fullmatch(text):
            continue
        if _INLINE_FACT.match(text):
            text = _INLINE_FACT.sub("", text).strip()
        elif not receipt:
            text = stripped.lstrip("-*> ").strip()
        if text and not text.startswith(("#", "```", "~~~", "|", "<!--")):
            return text if len(text) <= limit else text[: limit - 1] + "…"
    return ""


def format_reply_summary(reply: str, fallback: str = "", *, bulleted: bool = False) -> str:
    receipt = parse_receipt_header(reply)
    excerpt = reply_excerpt(reply)
    if receipt:
        english, chinese = _RECEIPT_DEFAULTS[receipt.status]
        summary = message_markdown(excerpt or (english if LABELS is DECK_LABELS["en"] else chinese))
        return f"{format_receipt_capsule(receipt)}\n\n{summary}"
    summary = excerpt or fallback
    return message_markdown(brief_items([summary])) if bulleted else summary


_ACTIVE_CHILD_STATUSES = {"queued", "running", "paused"}
_FAILED_CHILD_STATUSES = {"failed", "blocked", "cancelled", "orphaned"}
_CHILD_STATUS_TEXT = {
    "queued": ("Subagent is queued.", "子 Agent 正在排队。"),
    "running": ("Subagent is running.", "子 Agent 正在执行中。"),
    "paused": ("Subagent is paused.", "子 Agent 已暂停。"),
    "failed": ("Subagent failed.", "子 Agent 执行失败。"),
    "blocked": ("Subagent is blocked.", "子 Agent 执行受阻。"),
    "cancelled": ("Subagent was cancelled.", "子 Agent 已取消。"),
    "orphaned": ("Subagent was orphaned.", "子 Agent 已失去执行进程。"),
    "completed": _RECEIPT_DEFAULTS["DONE"],
}


def format_child_status_summary(reply_txt: str, *, status: str, permission: str = "", error_text: str = "") -> str:
    if parse_receipt_header(reply_txt) or status not in _CHILD_STATUS_TEXT:
        return format_reply_summary(reply_txt)
    english, chinese = _CHILD_STATUS_TEXT[status]
    summary = english if LABELS is DECK_LABELS["en"] else chinese
    if status in _FAILED_CHILD_STATUSES:
        error = error_text.strip() or reply_txt.strip()
        parts = re.split(r"\bSee [^\r\n]+?\.log\.(?=\s|$)", error, maxsplit=1)
        summary = reply_excerpt(parts[-1].strip() or parts[0]) or summary
    elif status == "completed":
        summary = reply_excerpt(reply_txt) or summary
    capsule = ReceiptHeader("DONE" if status == "completed" else status.upper(), ((permission.strip() or "exec").upper(),), "")
    return f"{format_receipt_capsule(capsule)}\n\n{message_markdown(summary)}"


def _format_duration_seconds(started_at: str, finished_at: str) -> str:
    try:
        t0 = dt.datetime.fromisoformat(started_at.replace("Z", "+00:00"))
        t1 = dt.datetime.fromisoformat(finished_at.replace("Z", "+00:00"))
        secs = max(0.0, (t1 - t0).total_seconds())
        return f"{secs:.1f}s"
    except (ValueError, TypeError):
        return ""


def _format_trace_usage_line(parsed: dict[str, Any]) -> str:
    usage = parsed.get("usage")
    if isinstance(usage, dict):
        inp = usage.get("input")
        cached = usage.get("cached", 0)
        out = usage.get("output")
        if any(isinstance(v, int) and v > 0 for v in (inp, cached, out)):
            return f"- **资源用量**：输入 `{inp or 0}`（缓存命中 `{cached or 0}`）· 输出 `{out or 0}` tokens"
    return "- **资源用量**：未捕获 token 用量"


def format_trace_4lines(
    parsed: dict[str, Any],
    exit_code: int,
    raw_uri: str,
    effective_sid: str = "",
    run_id: str = "",
    permission: str = "read-only",
    worktree: str = "",
    started_at: str = "",
    finished_at: str = "",
    stderr_text: str = "",
    status_label: str = "",
) -> list[str]:
    """Render fixed 4-line Chinese diagnostic trace with resource usage on top."""
    events = parsed.get("traces") or []
    written = [normalize_yaml_path(str(p)) for p in (parsed.get("written") or []) if str(p).strip()]
    writes_desc = "、".join(f"`{p}`" for p in dict.fromkeys(written)) if written else "无文件写入"
    non_zero = [e for e in events if e.exit_code not in (None, 0)]
    if events:
        verify_desc = f"执行 {len(events)} 项操作" + (f"（{len(non_zero)} 项非零返回）" if non_zero else "（均正常）")
    else:
        verify_desc = "无命令执行"
    if exit_code != 0 and stderr_text.strip():
        err_first = stderr_text.strip().splitlines()[-1][:80]
        verify_desc += f" · 异常：{err_first}"

    dur = _format_duration_seconds(started_at, finished_at)
    exit_part = status_label or (f"exit {exit_code}" + (f" · {dur}" if dur else ""))
    wt_part = "已启用 `worktree`" if worktree.strip() else "未启用 `worktree`"
    boundary_desc = f"权限 `{permission or 'read-only'}` · {wt_part} · `{exit_part}`"

    handle_id = run_id or "local"
    sid_text = effective_sid or "未捕获"
    return [
        _format_trace_usage_line(parsed),
        f"- **变更与核验**：{writes_desc}；{verify_desc}",
        f"- **执行边界**：{boundary_desc}",
        f"- **追溯句柄**：会话 `{sid_text}` / `{handle_id}` · 原始日志 `<{raw_uri}>`",
    ]


def format_round_markdown(
    round_num: int,
    sender: str,
    agent: str,
    started_at: str,
    finished_at: str,
    cwd: Path,
    prompt_text: str,
    parsed: dict[str, Any],
    effective_sid: str,
    exit_code: int,
    raw_rel_path: str,
    resumed: bool,
    is_git: bool = False,
    git_after: str = "",
    stderr_text: str = "",
    run_id: str = "",
    run_state: str = "",
    effort: str = "",
    sender_model: str = "",
    sender_effort: str = "",
    permission: str = "read-only",
    worktree: str = "",
) -> str:
    """Render one dispatched turn as a pure-timestamp H2 + [!ad-model] + flat callouts."""
    model = parsed.get("model", "")
    short_agent = agent_label(agent, model)
    effort = effort_label(model, effort)
    raw_uri = (HUB_ROOT / raw_rel_path).resolve().as_uri()
    dur = _format_duration_seconds(started_at, finished_at)
    status_suffix = f"{'✓' if exit_code == 0 else '×'} {dur}" if dur else ("✓" if exit_code == 0 else "×")
    trace_lines = format_trace_4lines(
        parsed=parsed,
        exit_code=exit_code,
        raw_uri=raw_uri,
        effective_sid=effective_sid,
        run_id=run_id,
        permission=permission,
        worktree=worktree,
        started_at=started_at,
        finished_at=finished_at,
        stderr_text=stderr_text,
    )

    raw_reply = parsed.get("reply") or ""
    excerpt = format_reply_summary(
        raw_reply, f"本轮派单结束（`{run_state or 'completed'}`，退出码 `{exit_code}`）。", bulleted=True,
    )
    heading = progress_heading(sender, started_at)
    model_box = format_model_callout(
        sender,
        model=sender_model or model,
        effort=sender_effort or effort,
        subagents=[{"agent": short_agent, "model": model, "effort": effort, "status_suffix": status_suffix}],
    )
    blocks = [
        f"<!-- round:{round_num} -->\n{heading}",
        model_box,
        excerpt,
    ]
    if exit_code != 0:
        blocks.append(to_callout("ad-alert", "本轮运行异常", f"`{run_state or 'failed'}` · 退出码 `{exit_code}`").rstrip())
    blocks.extend([
        to_callout("ad-dispatch", "Prompt", format_dispatch_prompt(prompt_text), True).rstrip(),
        format_handoff_reply_callout(raw_reply or "（未解析到回复文本，请展开过程细节或查看原始日志）", legacy_atx=True),
        to_callout("ad-trace", "过程细节", "\n".join(trace_lines), collapsed=True).rstrip(),
    ])
    return "\n" + "\n\n".join(blocks) + "\n"


def raw_dir_for_task(task_dir: Path) -> Path:
    return RAW_ROOT / raw_key(task_dir)


def parse_claude_stream(raw_text: str) -> dict[str, Any]:
    """Extract session_id, tool traces, and final reply from Claude stream-json."""
    session_id = ""
    model = ""
    traces: list[TraceEvent] = []
    assistant_chunks: list[str] = []
    pending_writes, written = {}, []
    final_result = ""
    meta_notes: list[str] = []
    usage_info: dict[str, int] = {}

    for line in raw_text.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except json.JSONDecodeError:
            continue

        if evt.get("session_id"):
            session_id = str(evt["session_id"])

        etype = evt.get("type")
        if etype == "system" and evt.get("subtype") == "init":
            model = str(evt.get("model") or model)
            if model:
                meta_notes.append(model.split("[")[0])
        elif etype == "assistant":
            msg = evt.get("message") or {}
            model = model or str(msg.get("model") or "")
            for block in msg.get("content") or []:
                btype = block.get("type")
                if btype == "tool_use":
                    inp = block.get("input") or {}
                    if block.get("name") in ("Edit", "Write") and inp.get("file_path"):
                        pending_writes[block.get("id")] = inp["file_path"]
                    traces.append(format_claude_tool(str(block.get("name", "tool")), block.get("input") or {}))
                elif btype == "text" and block.get("text"):
                    assistant_chunks.append(block["text"])
        elif etype == "user":
            content = (evt.get("message") or {}).get("content") or []
            for result in content if isinstance(content, list) else []:
                if isinstance(result, dict) and result.get("type") == "tool_result" and not result.get("is_error"):
                    if file := pending_writes.get(result.get("tool_use_id")):
                        written.append(file)
        elif etype == "result":
            if evt.get("result"):
                final_result = str(evt["result"])
            if isinstance(evt.get("usage"), dict):
                u = evt["usage"]
                usage_info = {
                    "input": int(u.get("input_tokens") or 0),
                    "cached": int(u.get("cache_read_input_tokens") or 0),
                    "output": int(u.get("output_tokens") or 0),
                }
            if evt.get("duration_ms") is not None:
                dur = format_duration_ms(evt["duration_ms"])
                if dur:
                    meta_notes.append(dur)
            if evt.get("total_cost_usd") is not None:
                try:
                    meta_notes.append(f"${float(evt['total_cost_usd']):.2f}")
                except (TypeError, ValueError):
                    pass

    reply = final_result.strip() or "\n\n".join(assistant_chunks).strip()
    return {
        "session_id": session_id,
        "model": model,
        "written": written,
        "traces": traces,
        "reply": reply,
        "meta": " · ".join(meta_notes),
        **({"usage": usage_info} if usage_info else {}),
    }


def parse_codex_stream(raw_text: str, last_msg_file: Path) -> dict[str, Any]:
    """Extract thread_id, item traces, and final reply from Codex JSONL output."""
    written = []
    thread_id = ""
    traces: list[TraceEvent] = []
    messages: list[str] = []
    meta_notes: list[str] = []
    usage_info: dict[str, int] = {}

    for line in raw_text.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except json.JSONDecodeError:
            continue

        etype = evt.get("type")
        if etype == "thread.started" and evt.get("thread_id"):
            thread_id = str(evt["thread_id"])
        elif etype in ("item.completed", "item.updated"):
            item = evt.get("item") or {}
            itype = item.get("type")
            if etype == "item.completed" and itype == "agent_message" and item.get("text"):
                messages.append(str(item["text"]))
            elif etype == "item.completed" and itype == "command_execution":
                traces.append(command_trace(str(item.get("command", "")), item.get("exit_code")))
            elif etype == "item.completed" and itype == "file_change":
                changes = item.get("changes") or []
                for ch in changes:
                    if ch.get("path") and ch.get("kind") != "delete" and item.get("status") not in ("failed", "declined"):
                        written.append(ch["path"])
                    traces.append(TraceEvent("修改", f"{ch.get('kind', 'edit')} · {normalize_yaml_path(str(ch.get('path', '')))}"))
            elif etype == "item.completed" and itype == "mcp_tool_call":
                traces.append(TraceEvent("工具", f"{item.get('server', '')}.{item.get('tool', '')}"))
        elif etype == "turn.completed":
            usage = evt.get("usage") or {}
            if usage:
                usage_info = {
                    "input": int(usage.get("input_tokens") or 0),
                    "cached": int(usage.get("cached_input_tokens") or 0),
                    "output": int(usage.get("output_tokens") or 0),
                }
                meta_notes.append(
                    f"{format_token_count(usage.get('input_tokens', 0))} in / {format_token_count(usage.get('output_tokens', 0))} out"
                )

    file_reply = ""
    if last_msg_file.exists():
        file_reply = last_msg_file.read_text(encoding="utf-8", errors="replace").strip()
    reply = file_reply or "\n\n".join(messages).strip()
    return {
        "session_id": thread_id,
        "written": written,
        "traces": traces,
        "reply": reply,
        "meta": " · ".join(meta_notes),
        **({"usage": usage_info} if usage_info else {}),
    }


def parse_antigravity_json(raw_text: str) -> dict[str, Any]:
    """Read a streaming result or a legacy print-mode receipt."""
    result = {}
    init = {}
    for line in raw_text.splitlines():
        try:
            value = json.loads(line.lstrip("\ufeff \t"))
        except json.JSONDecodeError:
            continue
        if not isinstance(value, dict):
            continue
        if value.get("event") == "init" and isinstance(value.get("init"), dict):
            init = value["init"]
        elif value.get("event") == "result" and isinstance(value.get("result"), dict):
            result = value["result"]
        elif "status" in value and "conversation_id" in value:
            result = value
    if not result and (start := re.search(r"^[ \t\ufeff]*\{", raw_text, re.MULTILINE)):
        try:
            result, _ = json.JSONDecoder().raw_decode(raw_text[start.start():].lstrip("\ufeff \t"))
        except json.JSONDecodeError:
            pass
    model = result.get("model") or result.get("model_id") or result.get("model_name") or init.get("model")
    command = result.get("command")
    if not model and isinstance(command, dict) and command.get("name") == "model":
        data = command.get("data")
        if isinstance(data, dict):
            model = data.get("id")
    usage = result.get("usage") or {}
    meta = ""
    usage_info: dict[str, int] = {}
    if isinstance(usage, dict) and usage:
        usage_info = {
            "input": int(usage.get("input_tokens") or 0),
            "cached": int(usage.get("cached_input_tokens") or 0),
            "output": int(usage.get("output_tokens") or 0),
        }
        meta = f"{format_token_count(usage.get('input_tokens', 0))} in / {format_token_count(usage.get('output_tokens', 0))} out"
    status = result.get("status")
    return {
        "session_id": str(result.get("conversation_id") or ""),
        "model": model if isinstance(model, str) else "",
        "written": [],
        "traces": [],
        "reply": str(result.get("response") or result.get("error") or "").strip(),
        "meta": meta,
        **({"usage": usage_info} if usage_info else {}),
        "error": "" if status == "SUCCESS" else str(result.get("error") or status or "缺少有效的 Antigravity JSON 回执"),
    }


def parse_agent_output(agent: str, raw_text: str, last_msg_file: Path) -> dict[str, Any]:
    output = agent_registry().get(agent, {}).get("output")
    if output == "claude-json":
        return parse_claude_stream(raw_text)
    if output == "antigravity-json":
        return parse_antigravity_json(raw_text)
    return parse_codex_stream(raw_text, last_msg_file)


def normalize_init_status(raw_status: str | None, explicit_agent: str | None) -> str:
    if raw_status:
        cleaned = raw_status.strip().lower()
        return "open" if cleaned in {"pending", "todo", "open"} else cleaned
    return "in_progress" if explicit_agent else "open"


def _map_card_status_to_sql(status: str) -> str:
    s = (status or "").strip().lower()
    if s in {"in_progress", "running"}:
        return "running"
    if s == "async":
        return "async"
    if s == "completed":
        return "completed"
    if s == "closed":
        return "closed"
    if s == "cancelled":
        return "cancelled"
    if s == "blocked":
        return "blocked"
    if s in {"deferred", "paused"}:
        return "deferred"
    if s in {"failed"}:
        return "failed"
    if s in {"needs_reassignment"}:
        return "needs_reassignment"
    return "queued"


def agentdeck_db_path(root: Path | None = None) -> Path:
    """Deck Core SQLite path; honors AGENTDECK_STATE_DIR (default <hub>/.agentdeck/state)."""
    state_dir = os.environ.get("AGENTDECK_STATE_DIR", "").strip()
    if state_dir:
        return Path(state_dir).resolve() / "agentdeck.db"
    return (root or HUB_ROOT) / ".agentdeck/state" / "agentdeck.db"


def sync_task_to_agentdeck_db(
    task_id: str,
    meta: dict[str, Any],
    card_path: Path,
    prompt: str = "",
    result: str = "",
    _depth: int = 0,
) -> None:
    """Mirror Python-initiated task state into Deck Core SQLite so single-agent and cross-agent tasks share one kernel."""
    clean_id = (task_id or "").strip()
    if not clean_id:
        return
    db_path = agentdeck_db_path()
    if not db_path.is_file():
        return
    vault = Path(os.environ.get("AGENTDECK_OBSIDIAN_DIR") or HUB_ROOT)
    try:
        rel_card = card_path.relative_to(vault).as_posix()
    except ValueError:
        rel_card = str(card_path).replace("\\", "/")
    raw_dir = HUB_ROOT / ".agentdeck" / "raw" / "by-id" / clean_id
    task_file = str(raw_dir / "task.json").replace("\\", "/")
    log_path = str(raw_dir / "dispatch.log").replace("\\", "/")
    agent = str(meta.get("agent") or "antigravity").strip() or "antigravity"
    sql_status = _map_card_status_to_sql(str(meta.get("status") or "open"))
    title = str(meta.get("title") or card_path.stem).strip()
    raw_project = str(meta.get("project") or "").strip()
    if raw_project.casefold() in {"", "null", "none", "undefined", "~"}:
        raw_project = ""
    project_name = raw_project or (card_codes.project_of(vault, card_path) or "").strip() or None
    source_root = str(meta.get("workspace") or HUB_ROOT).replace("\\", "/")
    worktree_path = str(meta.get("worktree") or "").strip() or None
    model_override = str(meta.get("model") or "").strip() or None
    effort = str(meta.get("effort") or "").strip() or None
    created_at = str(meta.get("created_at") or now_iso())
    updated_at = str(meta.get("updated_at") or now_iso())
    prompt_text = (prompt or title).strip()

    parent_ref = str(meta.get("parent") or meta.get("parent_id") or "").strip()
    if parent_ref.casefold() in {"null", "none", "undefined", "~"}:
        parent_ref = ""
    no_card_raw = meta.get("no_card")
    no_card_given = no_card_raw not in (None, "")
    no_card = 1 if str(no_card_raw).strip().casefold() in {"1", "true", "yes"} else 0
    rework_of = str(meta.get("rework_of") or "").strip() or None
    if (rework_of or "").casefold() in {"null", "none", "~"}:
        rework_of = None

    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
    except sqlite3.Error as exc:
        print(f"AgentDeck: Deck Core DB 同步失败（连接 {db_path}）：{exc}", file=sys.stderr)
        return
    try:
        has_tasks = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").fetchone()
        if not has_tasks:
            return
        cols = {row[1] for row in conn.execute("PRAGMA table_info(tasks)").fetchall()}

        parent_tid: str | None = None
        parent_depth = 1
        if parent_ref and "parent_id" in cols and _depth < 4:
            candidate = parent_ref
            if not conn.execute("SELECT 1 FROM tasks WHERE id = ?", (candidate,)).fetchone():
                candidate = ""
                try:
                    found = card_codes.lookup(HUB_ROOT, parent_ref)
                    if found:
                        parent_path = Path(found["path"])
                        parent_meta = parse_frontmatter(parent_path.read_text(encoding="utf-8-sig"))[0]
                        candidate = str(parent_meta.get("task_id") or "").strip()
                        if candidate and candidate != clean_id and not conn.execute(
                            "SELECT 1 FROM tasks WHERE id = ?", (candidate,)
                        ).fetchone():
                            # Minimal placeholder row for the parent card so the FK/lineage resolves.
                            conn.close()
                            sync_task_to_agentdeck_db(candidate, parent_meta, parent_path, _depth=_depth + 1)
                            conn = sqlite3.connect(str(db_path), timeout=5.0)
                except (OSError, ValueError, KeyError, TypeError) as exc:
                    print(f"AgentDeck: 解析父卡 {parent_ref} 失败：{exc}", file=sys.stderr)
            if candidate and candidate != clean_id:
                row = conn.execute("SELECT depth FROM tasks WHERE id = ?", (candidate,)).fetchone()
                if row:
                    parent_tid = candidate
                    parent_depth = int(row[0] or 1)

        values: dict[str, Any] = {
            "id": clean_id, "agent": agent, "prompt": prompt_text, "status": sql_status,
            "source_root": source_root, "worktree_path": worktree_path, "project_name": project_name,
            "title": title, "model_override": model_override, "effort": effort,
            "mirror_path": rel_card, "task_file": task_file, "log_path": log_path,
            "result": result or None, "created_at": created_at, "updated_at": updated_at,
        }
        status_clause = "excluded.status"
        if "worker_pid" in cols:
            status_clause = ("CASE WHEN tasks.status = 'running' AND tasks.worker_pid IS NOT NULL "
                             "THEN tasks.status ELSE excluded.status END")
        updates = {
            "agent": "excluded.agent",
            "status": status_clause,
            "project_name": "COALESCE(excluded.project_name, NULLIF(NULLIF(tasks.project_name, 'null'), ''))",
            "title": "COALESCE(excluded.title, tasks.title)",
            "model_override": "COALESCE(excluded.model_override, tasks.model_override)",
            "effort": "COALESCE(excluded.effort, tasks.effort)",
            "mirror_path": "excluded.mirror_path",
            "result": "COALESCE(NULLIF(excluded.result, ''), tasks.result)",
            "updated_at": "excluded.updated_at",
        }
        if "parent_id" in cols:
            values["parent_id"] = parent_tid
            updates["parent_id"] = "COALESCE(excluded.parent_id, tasks.parent_id)"
        if "depth" in cols:
            values["depth"] = parent_depth + 1 if parent_tid else 1
            updates["depth"] = "CASE WHEN excluded.parent_id IS NOT NULL THEN excluded.depth ELSE tasks.depth END" \
                if "parent_id" in cols else "tasks.depth"
        if "no_card" in cols:
            values["no_card"] = no_card
            if no_card_given:
                updates["no_card"] = "excluded.no_card"
        if "rework_of" in cols:
            values["rework_of"] = rework_of
            updates["rework_of"] = "COALESCE(excluded.rework_of, tasks.rework_of)"
        names = list(values)
        conn.execute(
            f"INSERT INTO tasks ({', '.join(names)}) VALUES ({', '.join('?' for _ in names)}) "
            f"ON CONFLICT(id) DO UPDATE SET {', '.join(f'{k} = {v}' for k, v in updates.items())}",
            [values[n] for n in names],
        )
        conn.commit()
    except sqlite3.Error as exc:
        print(f"AgentDeck: Deck Core DB 同步失败（任务 {clean_id}）：{exc}", file=sys.stderr)
    finally:
        conn.close()


def cmd_init(args: argparse.Namespace) -> int:
    workspace = Path(args.workspace).resolve()
    project = project_for(workspace, args.written_file, args.worktree)
    agent = args.agent or infer_card_agent()
    initial_status = normalize_init_status(getattr(args, "status", None), args.agent)
    parent_card = None
    parent_id = None
    parent_info = {}
    if args.parent:
        parent_card = resolve_card(Path(args.parent))
        parent_info = card_codes.read_header(parent_card)
        parent_id = parent_info.get("task_id")
        if not parent_id or not parent_info.get("code"):
            raise ValueError(f"父任务尚无短号：{parent_card}")
        project = project or card_codes.project_of(OTHER_TASKS_ROOT.parent, parent_card)
    folder = PROJECTS_ROOT / sanitize_folder_name(project) if project else OTHER_TASKS_ROOT
    with file_lock(task_lock_path(HUB_ROOT, "init")):
        matches = []
        for existing in cards():
            data = card_codes.read_header(existing)
            if data.get("source") != "python" or Path(data.get("workspace", "")).resolve() != workspace:
                continue
            if parent_card:
                parent_codes = {parent_info.get("code"), *card_codes.values(parent_info, "aliases")}
                if data.get("parent") not in parent_codes:
                    continue
            elif data.get("parent"):
                continue
            names = {existing.stem, data.get("folder_hint"), str(data.get("legacy_name", "")).removesuffix(".md")}
            if (args.folder in names if args.folder else data.get("title") == args.title):
                matches.append(existing)
        if len(matches) > 1:
            raise ValueError("有多个同名任务，请用 --folder 指定")
        if matches:
            card = matches[0]
        else:
            folder.mkdir(parents=True, exist_ok=True)
            identity = uuid.uuid4().hex
            with card_codes.registry(OTHER_TASKS_ROOT.parent) as db:
                card_codes.sync_disk(db, OTHER_TASKS_ROOT.parent)
                assigned = card_codes.reserve(db, identity, project, parent_id=parent_id, explicit_code=args.code,
                                              numbering=card_codes.load_numbering(OTHER_TASKS_ROOT.parent))
                card = folder / f"{assigned['code']}_{sanitize_folder_name(args.title)}.md"
                if card.exists():
                    raise ValueError(f"目标任务卡名称冲突：{card}")
                ts = now_iso()
                meta: dict[str, Any] = {
                    "task_id": identity, "source": "python", "raw_key": "by-id/" + identity,
                    "code": assigned["code"], "initial_card": card.relative_to(OTHER_TASKS_ROOT.parent).as_posix(),
                    "title": args.title, "workspace": normalize_yaml_path(str(workspace)),
                    "worktree": normalize_yaml_path(args.worktree), "project": project,
                    "status": initial_status, "created_at": ts, "updated_at": ts,
                }
                if assigned["parent"]:
                    meta["parent"] = assigned["parent"]
                if args.folder:
                    meta["folder_hint"] = args.folder
                if agent:
                    meta["agent"] = agent
                if derived := merge_relation_values([], getattr(args, "derived_from", []) or []):
                    meta["derived_from"] = derived
                if depends := merge_relation_values([], getattr(args, "depends_on", []) or []):
                    meta["depends_on"] = depends
                template = SUMMARY_TEMPLATE.read_text(encoding="utf-8")
                template = template.replace("&lt;任务名称&gt;", " ".join(args.title.splitlines())).replace("<任务名称>", " ".join(args.title.splitlines()))
                template = template.replace("&lt;短号&gt;", assigned["code"]).replace("<短号>", assigned["code"])
                template = split_card(template)[0]
                for key in ("overview", "details"):
                    template = template.replace("# " + DECK_LABELS["zh"][key], "# " + LABELS[key])
                if LABELS is DECK_LABELS["en"]:
                    template = template.replace("<一句话说清要解决的问题与核心目标>", "<Describe the task goal>")
                    template = template.replace("> [!ad-next] 下一步", "> [!ad-next] " + LABELS["next"])
                    template = template.replace("确定本轮执行内容。", "Decide what to execute in this round.")
                summary = update_frontmatter(template, meta)
                review_status = parse_frontmatter(summary)[0].get("review_status", "")
                summary = update_displayed_status(summary, initial_status, review_status)
                summary = apply_card_fields(summary, args, status=initial_status)
                opening = args.log if args.log is not None else f"建卡开始执行：{args.title}"
                init_model, init_effort = infer_caller_metadata(
                    agent,
                    getattr(args, "model", "") or "",
                    getattr(args, "effort", "") or "",
                )
                extra_meta: dict[str, Any] = {}
                if init_model:
                    extra_meta["model"] = init_model
                    extra_meta["models"] = [init_model]
                if init_effort:
                    extra_meta["effort"] = init_effort
                if extra_meta:
                    summary = update_frontmatter(summary, extra_meta)
                history = append_progress("", agent_label(agent) if agent else "主控", ts, opening,
                                          model=init_model, effort=init_effort)
                atomic_write(card, join_card(style_card_summary(summary), history, "# " + LABELS["progress"]))
                sync_task_to_agentdeck_db(identity, parse_frontmatter(summary)[0], card, prompt=opening)
    promote = args.written_file and project and card_codes.is_inbox_card(card, OTHER_TASKS_ROOT.parent)
    extra_relations = bool(getattr(args, "derived_from", None) or getattr(args, "depends_on", None))
    explicit_code = (getattr(args, "code", "") or "").strip()
    if matches and (agent or promote or extra_relations or explicit_code):
        with file_lock(task_lock_path(card, "records")):
            card = writable_card(card)
            summary, history = split_card(card.read_text(encoding="utf-8"))
            existing_meta = card_codes.metadata(summary)
            changes: dict[str, Any] = {"agent": agent} if agent and missing_card_agent(parse_frontmatter(summary)[0]) else {}
            if getattr(args, "derived_from", None):
                if merged_derived := merge_relation_values(card_codes.values(existing_meta, "derived_from"), args.derived_from):
                    changes["derived_from"] = merged_derived
            if getattr(args, "depends_on", None):
                if merged_depends := merge_relation_values(card_codes.values(existing_meta, "depends_on"), args.depends_on):
                    changes["depends_on"] = merged_depends
            if changes or promote or explicit_code:
                changes["updated_at"] = now_iso()
                summary = update_frontmatter(summary, changes)
                summary = apply_card_fields(summary, args, status=parse_frontmatter(summary)[0].get("status", "open"))
                stamp = now_iso()
                history = append_progress(history, agent_label(agent or "agent"), stamp,
                                          args.log or f"续接任务卡并补充目标与验收：{args.title}",
                                          model=getattr(args, "model", "") or "",
                                          effort=getattr(args, "effort", "") or "")
                card = save_card(card, summary, history, args.written_file, explicit_code=explicit_code)
    print(card)
    return 0


def _arg_values(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(v).strip() for v in raw if str(v).strip()]
    if isinstance(raw, str) and raw.strip():
        return [raw.strip()]
    return []


def apply_card_fields(summary: str, args: argparse.Namespace, status: str = "") -> str:
    """Write the Beads-style task body fields from CLI options into managed checkpoints."""
    values = {
        "任务目标与范围": _arg_values(getattr(args, "goal", "")),
        "关键决定与约束": _arg_values(getattr(args, "constraints", "") or getattr(args, "decisions", "")),
        "验收标准": _arg_values(getattr(args, "acceptance", "")),
        "已完成": _arg_values(getattr(args, "done", "")),
        "未完成 / 下一步": _arg_values(getattr(args, "next", "")),
        "验证与证据路径": _arg_values(getattr(args, "evidence", "")),
    }
    for heading, items in values.items():
        if items:
            summary = update_summary_section(summary, heading, items)
    experiment = getattr(args, "experiment", None) or []
    if isinstance(experiment, list) and experiment:
        summary = update_summary_section(summary, "实验调度与回执", experiment)
    return summary


def save_card(card: Path, summary: str, history: str, written=(), explicit_code: str = "") -> Path:
    data = parse_frontmatter(summary)[0]
    heading = card_heading(card.read_text(encoding="utf-8")) if card.is_file() else INTERACTIONS_HEADING
    if not data.get("task_id"):
        rel = card.relative_to(OTHER_TASKS_ROOT.parent).as_posix()
        identity = uuid.uuid5(uuid.NAMESPACE_URL, "agentdeck:" + rel).hex
        summary = update_frontmatter(summary, {"task_id": identity, "source": "python", "initial_card": rel})
        data["task_id"] = identity
    clean_explicit = (explicit_code or "").strip()
    promoted_project = project_for(Path(data.get("workspace") or HUB_ROOT), list(written), data.get("worktree", ""))
    raw_project = str(data.get("project") or "").strip()
    existing_project = "" if raw_project.casefold() in {"", "null", "none", "undefined", "~"} else raw_project
    known_project = existing_project or card_codes.project_of(OTHER_TASKS_ROOT.parent, card)
    in_inbox = card_codes.is_inbox_card(card, OTHER_TASKS_ROOT.parent)
    promote = bool(promoted_project and in_inbox)
    if promote or clean_explicit:
        target_project = promoted_project if promote else (known_project or promoted_project)
        with file_lock(task_lock_path(HUB_ROOT, "init")), card_codes.registry(OTHER_TASKS_ROOT.parent) as db:
            card_codes.sync_disk(db, OTHER_TASKS_ROOT.parent)
            assigned = card_codes.reserve(
                db, data["task_id"], target_project, explicit_code=clean_explicit,
                numbering=card_codes.load_numbering(OTHER_TASKS_ROOT.parent),
            )
            title = card.name.partition("_")[2] or card.name
            target_dir = (PROJECTS_ROOT / sanitize_folder_name(target_project)
                          if (promote or (target_project and in_inbox))
                          else card.parent)
            target = target_dir / f"{assigned['code']}_{title}"
            target_dir.mkdir(parents=True, exist_ok=True)
            if target != card and target.exists():
                raise ValueError(f"目标任务卡名称冲突：{target}")
            prior = card_codes.metadata(summary)
            merged_aliases = list(dict.fromkeys(
                a for a in (*card_codes.values(prior, "aliases"), *assigned["aliases"])
                if a and a.casefold() != assigned["code"].casefold()
            ))
            changes: dict[str, Any] = {"code": assigned["code"]}
            if target_project:
                changes["project"] = target_project
            if target != card:
                changes["legacy_paths"] = list(dict.fromkeys([
                    *card_codes.values(prior, "legacy_paths"),
                    card.relative_to(OTHER_TASKS_ROOT.parent).as_posix(),
                ]))
            if not data.get("raw_key"):
                changes["raw_key"] = raw_key(card).as_posix()
            if merged_aliases:
                changes["aliases"] = merged_aliases
            if assigned["parent"]:
                changes["parent"] = assigned["parent"]
            updated_summary = update_frontmatter(summary, changes)
            rendered = join_card(style_card_summary(updated_summary), history, heading)
            if target != card:
                card.rename(target)
                try:
                    atomic_write(target, rendered)
                    sync_task_to_agentdeck_db(data["task_id"], parse_frontmatter(updated_summary)[0], target)
                except OSError:
                    target.rename(card)
                    raise
                return target
            atomic_write(card, rendered)
            sync_task_to_agentdeck_db(data["task_id"], parse_frontmatter(updated_summary)[0], card)
            return card
    atomic_write(card, join_card(style_card_summary(summary), history, heading))
    sync_task_to_agentdeck_db(data.get("task_id", ""), data, card)
    return card


def cmd_run(args: argparse.Namespace) -> int:
    task_dir = writable_card(Path(args.task_dir))
    if args.prompt_file:
        prompt_text = Path(args.prompt_file).read_text(encoding="utf-8")
    elif args.prompt is not None:
        prompt_text = args.prompt
    else:
        prompt_text = sys.stdin.read()

    if not prompt_text.strip():
        raise ValueError("Prompt cannot be empty")

    with file_lock(task_lock_path(task_dir, "run"), wait_seconds=0):
        return dispatch_run(task_dir, args, prompt_text)


def _agents_yaml_path(root: Path | None = None) -> Path:
    configured = os.environ.get("AGENTDECK_AGENTS_CONFIG", "").strip()
    if configured:
        return Path(configured)
    state_dir = Path(os.environ.get("AGENTDECK_STATE_DIR") or (root or HUB_ROOT) / ".agentdeck" / "state")
    for name in ("agents.local.yaml", "agents.yaml", "agents.example.yaml"):
        candidate = state_dir / name
        if candidate.is_file():
            return candidate
    return Path(__file__).resolve().parent / "state" / "agents.example.yaml"


def agent_registry(root: Path | None = None) -> dict[str, Any]:
    import yaml

    source = yaml.safe_load(_agents_yaml_path(root).read_text(encoding="utf-8-sig"))
    if not isinstance(source, dict) or source.get("version") != 1 or not isinstance(source.get("agents"), dict):
        raise ValueError("Invalid AgentDeck adapter registry")
    return source["agents"]


_MISSING_MODEL_TOKENS = {"", "unknown", "agent default", "default", "null", "none", "~"}


def _agent_model(agent: str, tier: str = "", explicit: str = "") -> tuple[str, str]:
    settings = agent_registry().get(agent.strip().lower(), {})
    aliases = settings.get("modelAliases", {})
    default = settings.get("modelDefaults", {})
    tiers = settings.get("tiers", {})
    selection = tiers.get(tier, {}) if tier else default
    model = explicit or str(selection.get("model") or "")
    model = aliases.get(model, model)
    if explicit:
        candidates = [selection, default, *tiers.values()]
        selection = next((candidate for candidate in candidates if candidate.get("effort") and
                          (not candidate.get("model") or aliases.get(candidate["model"], candidate["model"]) == model)), {})
    return model, str(selection.get("effort") or "")


def default_model_for_agent(agent: str, tier: str = "") -> str:
    return _agent_model(agent, tier)[0]


def default_effort_for_agent(agent: str, model: str = "", tier: str = "") -> str:
    return _agent_model(agent, tier, model)[1]


def agent_command(args: argparse.Namespace, cwd: Path, resume_id: str, is_git: bool, last_msg_file: Path) -> list[str]:
    adapter = agent_registry().get(args.agent, {})
    direct = adapter.get("dispatch")
    if not direct:
        raise ValueError(f"Agent {args.agent!r} has no Python dispatch command configured")
    model, default_effort = _agent_model(args.agent, getattr(args, "tier", ""), args.model)
    effort = getattr(args, "reasoning_effort", "") or default_effort
    flags = adapter.get("modelFlags", {})
    slots = {
        "{modelArgs}": [arg.replace("{value}", model) for arg in flags.get("model", [])] if model else [],
        "{effortArgs}": [arg.replace("{value}", effort) for arg in flags.get("effort", [])] if effort else [],
        "{gitArgs}": [] if is_git else direct.get("nonGitArgs", []),
        "{directPermissions}": direct.get("permissions", {}).get(args.sandbox, []),
    }
    values = {
        "cwd": str(cwd), "sandbox": args.sandbox, "lastMessage": str(last_msg_file),
        "session": resume_id, "newSession": str(uuid.uuid4()),
        "serviceTier": getattr(args, "service_tier", "") or "default", "permissionMode": args.permission_mode,
    }
    command = [resolve_cli(adapter["command"])]
    for arg in direct["resume" if resume_id else "run"]:
        if arg in slots:
            command.extend(slots[arg])
        else:
            command.append(re.sub(r"\{(\w+)\}", lambda match: values[match[1]], arg))
    return command


def save_manifest(path: Path, run: dict[str, Any]) -> None:
    agent_val = str(run.get("agent") or "").strip().lower()
    model_val = str(run.get("model") or "").strip()
    if not model_val or model_val.lower() in _MISSING_MODEL_TOKENS:
        fallback = default_model_for_agent(agent_val)
        if fallback:
            run["model"] = fallback
    effort_val = str(run.get("effort") or "").strip()
    if not effort_val or effort_val.lower() in _MISSING_MODEL_TOKENS:
        run["effort"] = default_effort_for_agent(agent_val, str(run.get("model") or ""))
    if not str(run.get("project_name") or "").strip() and run.get("transcript"):
        transcript_proj = card_codes.project_of(OTHER_TASKS_ROOT.parent, Path(str(run["transcript"])))
        if transcript_proj:
            run["project_name"] = transcript_proj
    state_val = str(run.get("state") or "").strip().lower()
    if state_val in {"completed", "failed", "timeout", "launch_failed"} and "first_pass" not in run:
        exit_ok = run.get("exit_code") == 0
        is_first_round = int(run.get("round") or 1) <= 1
        run["first_pass"] = bool(state_val == "completed" and exit_ok and is_first_round)
    atomic_write(path, json.dumps(run, ensure_ascii=False, indent=2) + "\n")


def stop_process_tree(proc: subprocess.Popen) -> None:
    if os.name == "nt":
        try:
            subprocess.run(["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"],
                           capture_output=True, creationflags=CREATE_NO_WINDOW, timeout=10, check=True)
        except (OSError, subprocess.SubprocessError):
            if proc.poll() is None:
                try:
                    stop_windows_descendants(proc.pid)
                except OSError:
                    pass
        if proc.poll() is None:
            proc.kill()
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    proc.wait(timeout=10)


def execute_agent(
    cmd: list[str],
    wire_prompt: str,
    manifest: Path,
    run: dict[str, Any],
) -> tuple[str, int]:
    env = os.environ.copy()
    adapter = agent_registry().get(run["agent"], {})
    for key, variable in adapter.get("modelEnv", {}).items():
        if run.get(key):
            env[variable] = run[key]
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    with (tempfile.TemporaryFile(dir=native_file_path(Path(run["raw_log"]).parent)) as prompt,
          native_file_path(Path(run["raw_log"])).open("wb") as stdout,
          native_file_path(Path(run["stderr_log"])).open("wb") as stderr):
        if adapter.get("dispatch", {}).get("jsonInput"):
            wire_prompt = json.dumps({"event": "user", "message": {"content": wire_prompt}}, ensure_ascii=False) + "\n"
        prompt.write(wire_prompt.encode("utf-8"))
        prompt.seek(0)
        process_group = (
            {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW}
            if os.name == "nt"
            else {"start_new_session": True}
        )
        try:
            proc = subprocess.Popen(cmd, stdin=prompt, stdout=stdout, stderr=stderr, cwd=run["cwd"],
                                    env=env, **process_group)
        except OSError as exc:
            stderr.write(f"{exc}\n".encode("utf-8"))
            return "launch_failed", 1
        try:
            run.update(state="running", pid=proc.pid)
            save_manifest(manifest, run)
            code = proc.wait(timeout=run["timeout_seconds"])
            return ("completed" if code == 0 else "failed"), code
        except subprocess.TimeoutExpired:
            stop_process_tree(proc)
            return "timed_out", 124
        except KeyboardInterrupt:
            stop_process_tree(proc)
            return "cancelled", 130
        except BaseException:
            stop_process_tree(proc)
            raise


def _scope_norm(pattern: str) -> str:
    text = str(pattern or "").replace("\\", "/").strip()
    while text.startswith("./"):
        text = text[2:]
    return text


def _scope_base(pattern: str) -> str | None:
    """Prefix directory covered by `dir/**`, `dir/*` or a plain path; None for other globs."""
    if pattern.endswith("/**"):
        return pattern[:-3].rstrip("/")
    if pattern.endswith("/*"):
        return pattern[:-2].rstrip("/")
    if not any(ch in pattern for ch in "*?["):
        return pattern.rstrip("/")
    return None


def scopes_overlap(left: str, right: str) -> bool:
    """Glob overlap detection: fnmatch both ways plus directory-prefix containment."""
    import fnmatch

    a, b = _scope_norm(left), _scope_norm(right)
    if not a or not b:
        return False
    if a == b or fnmatch.fnmatchcase(a, b) or fnmatch.fnmatchcase(b, a):
        return True
    base_a, base_b = _scope_base(a), _scope_base(b)
    for base, other, other_base in ((base_a, b, base_b), (base_b, a, base_a)):
        if base is None:
            continue
        if base == "" or other == base or other.startswith(base + "/"):
            return True
        if other_base is not None and (other_base == base or other_base.startswith(base + "/")):
            return True
    return False


def preflight_check(
    task_dir: Path,
    args: argparse.Namespace,
    *,
    now: dt.datetime | None = None,
    require_scope: bool = False,
    check_binary: bool = False,
    strict_dirty_git: bool = False,
    root: Path | None = None,
) -> dict[str, Any]:
    """Read-only pre-flight check before dispatch_run; returns {ok: bool, issues: [...]}."""
    hub_root = root or HUB_ROOT
    issues: list[dict[str, Any]] = []
    summary_path = resolve_card(task_dir)
    summary = summary_path.read_text(encoding="utf-8")
    meta, _ = parse_frontmatter(summary)
    previous_runs = run_manifests(task_dir)

    for _, previous in previous_runs:
        if previous.get("state") in ACTIVE_RUN_STATES:
            issues.append({
                "code": "ERR_ACTIVE_RUN_EXISTS",
                "severity": "error",
                "message": f"存在未结束的派单 {previous.get('run_id')}",
                "remediation": "请先用 status 检查并用 recover 核对，或等待当前派单结束后再派新轮次。",
            })
            break

    workspace = getattr(args, "cwd", "") or meta.get("worktree") or meta.get("workspace")
    workspace_valid = bool(workspace and Path(workspace).is_dir())
    if not workspace_valid:
        issues.append({
            "code": "ERR_WORKSPACE_INVALID",
            "severity": "error",
            "message": f"派单工作区不存在：{workspace or '未指定'}",
            "remediation": "请通过 --cwd 或任务卡 workspace 字段指定有效的目标目录。",
        })

    permission = getattr(args, "permission_mode", "plan") if args.agent == "claude" else getattr(args, "sandbox", "read-only")
    is_write_mode = permission in {"workspace-write", "acceptEdits", "auto", "bypassPermissions", "danger-full-access"}
    scope_list = [s for s in (getattr(args, "scope", None) or []) if str(s).strip()]
    if require_scope and is_write_mode and not scope_list:
        issues.append({
            "code": "ERR_SCOPE_REQUIRED",
            "severity": "error",
            "message": "写权限派单（workspace-write/acceptEdits）必须显式指定 --scope。",
            "remediation": "请传入至少一个 --scope 相对路径限定可写范围，或改用 read-only/plan。",
        })

    if check_binary:
        cmd_name = agent_registry(hub_root).get(args.agent, {}).get("command", args.agent)
        if not shutil.which(cmd_name):
            issues.append({
                "code": "ERR_AGENT_BINARY_MISSING",
                "severity": "error",
                "message": f"未在 PATH 中找到可执行文件：{cmd_name}",
                "remediation": f"请确认 {cmd_name} CLI 已安装并加入 PATH，或改派其他可用端。",
            })

    if workspace_valid and scope_list:
        db_path = agentdeck_db_path(hub_root)
        if db_path.is_file():
            own_task_id = str(meta.get("task_id") or "").strip()
            try:
                conn = sqlite3.connect(str(db_path))
                try:
                    rows = conn.execute(
                        "SELECT path_pattern, agent, task_id, expires_at FROM claims"
                    ).fetchall()
                finally:
                    conn.close()
                now_utc = (now or dt.datetime.now(dt.timezone.utc))
                if now_utc.tzinfo is None:
                    now_utc = now_utc.astimezone()
                now_utc = now_utc.astimezone(dt.timezone.utc)

                def _active(expires: Any) -> bool:
                    try:
                        parsed = dt.datetime.fromisoformat(str(expires).strip().replace("Z", "+00:00"))
                    except ValueError:
                        return True
                    if parsed.tzinfo is None:
                        parsed = parsed.replace(tzinfo=dt.timezone.utc)
                    return parsed > now_utc

                conflicts = [
                    f"{r[0]} (by {r[1]}{f' / {r[2]}' if r[2] else ''})"
                    for r in rows
                    if _active(r[3]) and not (own_task_id and r[2] == own_task_id)
                    and any(scopes_overlap(s, str(r[0])) for s in scope_list)
                ]
                if conflicts:
                    issues.append({
                        "code": "ERR_CLAIM_CONFLICT",
                        "severity": "error",
                        "message": f"Scope 与活跃租约冲突：{', '.join(conflicts[:5])}",
                        "remediation": "请等待占用方释放租约或缩小 --scope 范围。",
                    })
            except sqlite3.Error as exc:
                issues.append({
                    "code": "ERR_CLAIM_PRECHECK_UNAVAILABLE",
                    "severity": "warning",
                    "message": f"租约冲突预检不可用（{db_path}）：{exc}",
                    "remediation": "仅提示，不阻断派单；请确认 Deck Core 数据库可读后再核对租约。",
                })

    if workspace_valid and strict_dirty_git and is_write_mode and not meta.get("worktree"):
        cwd_path = Path(workspace).resolve()
        is_git, git_status = check_git_context(cwd_path)
        if is_git and git_status.strip() and "无未提交改动" not in git_status:
            issues.append({
                "code": "ERR_DIRTY_GIT_NON_ISOLATED",
                "severity": "error",
                "message": f"Git 工作区存在未提交改动且未启用 worktree 隔离：{cwd_path}",
                "remediation": "请先提交/暂存改动，或传入独立 worktree 目录。",
            })

    return {"ok": not any(i.get("severity") == "error" for i in issues), "issues": issues}


def _persist_rollback_anchor(raw_dir: Path, round_num: int, anchor: dict[str, Any]) -> None:
    """Write per-round rollback anchor JSON so reply/reassign rounds stay individually restorable."""
    round_tag = f"round-{round_num:02d}"
    anchor_file = raw_dir / f"{round_tag}_rollback-anchor.json"
    anchor_file.write_text(json.dumps(anchor, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def capture_rollback_anchor(
    task_id: str,
    round_num: int,
    cwd: Path,
    permission: str,
    scope_list: list[str],
    is_worktree: bool,
    raw_dir: Path,
    root: Path | None = None,
) -> dict[str, Any] | None:
    """Capture implicit pre-write rollback anchor (Git patch/commit or non-Git SHA-256 manifest)."""
    if permission not in {"workspace-write", "acceptEdits", "auto", "bypassPermissions", "danger-full-access"}:
        return None
    if not cwd.is_dir():
        return None
    hub_root = root or HUB_ROOT

    def command_path(path: Path) -> str:
        # Namespace prefixes are needed by Python's file operations, while the
        # Core CLI expects ordinary absolute paths for relative-path comparisons.
        value = str(path)
        prefix = "\\\\?\\"
        if value.startswith(prefix + "UNC\\"):
            return "\\\\" + value[len(prefix + "UNC\\"):]
        return value.removeprefix(prefix)

    payload = {
        "taskId": task_id, "round": round_num, "sourceRoot": command_path(cwd), "hubRoot": command_path(hub_root),
        "permission": "workspace-write", "scope": ["**" if item.strip() in (".", "./") else item for item in scope_list],
        "isWorktree": is_worktree, "rawDir": command_path(raw_dir),
    }
    launcher = Path(__file__).resolve().parent / "core" / "bin" / "agentdeck.mjs"
    result = subprocess.run([resolve_cli("node"), str(launcher), "_capture-rollback-anchor"],
                            input=json.dumps(payload), capture_output=True, text=True, encoding="utf-8",
                            creationflags=CREATE_NO_WINDOW, check=False)
    if result.returncode:
        raise ValueError(f"无法创建回滚锚点：{result.stderr.strip() or result.stdout.strip()}")
    anchor = json.loads(result.stdout)
    if anchor:
        _persist_rollback_anchor(raw_dir, round_num, anchor)
    return anchor

def dispatch_run(task_dir: Path, args: argparse.Namespace, prompt_text: str) -> int:
    summary_path = resolve_card(task_dir)
    records_lock = task_lock_path(task_dir, "records")
    with file_lock(records_lock):
        summary = summary_path.read_text(encoding="utf-8")
        meta, _ = parse_frontmatter(summary)
        card_status = str(meta.get("status") or "").strip().lower()
        if card_status == "cancelled":
            raise ValueError("任务卡已取消（cancelled），不能再派单；请新建任务或通过 handoff 显式重新打开。")
        if card_status in RUN_REFUSED_STATUSES:
            raise ValueError("请先通过 handoff 显式重新打开已关闭的任务。")
        pf = preflight_check(task_dir, args)
        if not pf["ok"]:
            msgs = [f"[{i['code']}] {i['message']}（建议：{i['remediation']}）" for i in pf["issues"]]
            raise ValueError("Pre-flight 预检拦截：\n" + "\n".join(msgs))
        previous_runs = run_manifests(task_dir)
        for _, previous in previous_runs:
            if previous["state"] in ACTIVE_RUN_STATES:
                raise ValueError(f"存在未结束的派单 {previous['run_id']}，请先用 status 检查并用 recover 核对。")

        workspace = args.cwd or meta.get("worktree") or meta.get("workspace")
        if not workspace or not Path(workspace).is_dir():
            raise ValueError(f"派单工作区不存在：{workspace or '未指定'}")
        cwd = Path(workspace).resolve()
        resume_id = args.session_id or (meta.get(f"{args.agent}_session_id", "") if args.auto_resume else "")
        rounds = transcript_rounds(summary_path)
        round_num = max([0, *rounds, *(record["round"] for _, record in previous_runs)]) + 1
        run_id = uuid.uuid4().hex
        raw_dir = raw_dir_for_task(task_dir)
        raw_dir.mkdir(parents=True, exist_ok=True)
        stem = f"round-{round_num:02d}_{args.agent}_{run_id}"
        manifest = raw_dir / f"{stem}.run.json"
        last_msg_file = raw_dir / f"{stem}_last.txt"
        transcript_path = summary_path
        permission = args.permission_mode if args.agent == "claude" else args.sandbox
        model, effort = _agent_model(args.agent, getattr(args, "tier", ""), args.model)
        run = {
            "run_id": run_id, "round": round_num, "agent": args.agent, "sender": args.sender, "state": "starting",
            "cwd": str(cwd), "permission": permission, "resume_session_id": resume_id, "model": model,
            **({"code": meta.get("code")} if meta.get("code") else {}),
            "started_at": now_iso(), "timeout_seconds": args.timeout,
            "effort": getattr(args, "reasoning_effort", "") or effort,
            "raw_log": str(raw_dir / f"{stem}.jsonl"), "stderr_log": str(raw_dir / f"{stem}.stderr.log"),
            "transcript": str(transcript_path), "task_id": meta.get("task_id"), "new_volume": args.new_log_volume,
        }
        anchor = capture_rollback_anchor(
            str(meta.get("task_id") or task_dir.name),
            round_num,
            cwd,
            permission,
            [str(s) for s in (getattr(args, "scope", None) or [])],
            bool(meta.get("worktree")),
            raw_dir,
            root=HUB_ROOT,
        )
        if anchor:
            run["rollback_anchor"] = anchor
            db_path = agentdeck_db_path(HUB_ROOT)
            if db_path.is_file() and meta.get("task_id"):
                try:
                    conn = sqlite3.connect(str(db_path))
                    try:
                        conn.execute(
                            "UPDATE tasks SET anchor_json = ? WHERE id = ?",
                            (json.dumps(anchor, ensure_ascii=False), str(meta.get("task_id"))),
                        )
                        conn.commit()
                    finally:
                        conn.close()
                except sqlite3.Error as exc:
                    print(f"AgentDeck: 更新 tasks.anchor_json 失败：{exc}", file=sys.stderr)
        save_manifest(manifest, run)
        review = meta.get("review_status", "")
        if meta.get("status") == "open" or review or meta.get("reviewer_agent"):
            top, history = split_card(summary)
            status = "in_progress" if meta.get("status") == "open" else meta.get("status", "in_progress")
            changes = {"status": status, "updated_at": run["started_at"]}
            if review or meta.get("reviewer_agent"):
                if review in {"passed", "failed"}:
                    prior = meta.get("review_round") or ("1" if round_num == 2 else "")
                    label = f"第 {prior} 轮" if prior and prior != "0" else "旧卡（轮次未标注）"
                    history += "\n" + to_callout("ad-evidence", "历史复核", f"{label} · {REVIEW_LABELS[review]}") + "\n"
                changes.update(review_status="pending", review_round=str(round_num))
                review = "pending"
            top = update_frontmatter(top, changes)
            atomic_write(summary_path, join_card(update_displayed_status(top, status, review), history, card_heading(summary)))

    prefix = (
        f"[AgentDeck 调度约束] 本轮由 {args.sender} 调度，工作区：`{normalize_yaml_path(str(cwd))}`，"
        f"权限：`{permission}`。请直接完成本轮指令并输出结论与验证结果；"
        "禁用自动 Beads（勿运行 bd 建卡/认领）、禁止二次派单、禁止私建 TODO 台账。\n\n"
    )
    wire_prompt = prompt_text if args.no_wrap else prefix + prompt_text
    print(f"AgentDeck run_id={run_id} · {normalize_yaml_path(str(cwd))} · 启动派单", file=sys.stderr, flush=True)
    is_git = False
    try:
        is_git, _ = check_git_context(cwd)
        cmd = agent_command(args, cwd, resume_id, is_git, last_msg_file)
    except (OSError, subprocess.TimeoutExpired) as exc:
        native_file_path(Path(run["raw_log"])).touch()
        native_file_path(Path(run["stderr_log"])).write_text(f"{exc}\n", encoding="utf-8")
        state, code = "launch_failed", 1
    else:
        state, code = execute_agent(cmd, wire_prompt, manifest, run)
    run.update(state=state, exit_code=code, finished_at=now_iso())

    raw_log = Path(run["raw_log"])
    raw_output = native_file_path(raw_log).read_text(encoding="utf-8", errors="replace")
    stderr_text = native_file_path(Path(run["stderr_log"])).read_text(encoding="utf-8", errors="replace")
    parsed = parse_agent_output(args.agent, raw_output, last_msg_file)
    if code == 0 and parsed.get("error"):
        state, code = "failed", 1
        run.update(state=state, exit_code=code)
        stderr_text = "\n".join(filter(None, [stderr_text.strip(), parsed["error"]]))
    parsed["model"] = parsed.get("model") or args.model
    run["model"] = parsed["model"]
    resolved_effort = effort_label(parsed["model"], getattr(args, "reasoning_effort", "")) or getattr(args, "reasoning_effort", "")
    if resolved_effort:
        run["effort"] = resolved_effort
    if parsed.get("usage"):
        run["usage"] = parsed["usage"]
    effective_sid = parsed["session_id"] or resume_id
    run.update(session_id=effective_sid, reply_preview=(parsed["reply"] or "")[:600])
    git_after = ""
    if is_git:
        try:
            _, git_after = check_git_context(cwd)
        except (OSError, subprocess.TimeoutExpired) as exc:
            git_after = f"无法读取 Git 状态：{exc}"
    section = format_round_markdown(
        round_num=round_num, sender=args.sender, agent=args.agent, started_at=run["started_at"],
        finished_at=run["finished_at"], cwd=cwd, prompt_text=prompt_text, parsed=parsed,
        effective_sid=effective_sid, exit_code=code, raw_rel_path=raw_log.relative_to(HUB_ROOT).as_posix(),
        resumed=bool(resume_id), is_git=is_git, git_after=git_after, stderr_text=stderr_text,
        run_id=run_id, run_state=state, effort=getattr(args, "reasoning_effort", ""),
        sender_model=parsed.get("model", ""),
        sender_effort=effort_label(parsed.get("model", ""), getattr(args, "reasoning_effort", "")),
        permission=permission,
        worktree=meta.get("worktree", ""),
    )
    with file_lock(records_lock):
        summary_path = resolve_card(summary_path)
        summary, history = split_card(summary_path.read_text(encoding="utf-8"))
        if getattr(args, "attach", False):
            dur = _format_duration_seconds(run["started_at"], run["finished_at"])
            status_suffix = f"{'✓' if code == 0 else '×'} {dur}" if dur else ("✓" if code == 0 else "×")
            model = parsed.get("model", "")
            sub_effort = effort_label(model, getattr(args, "reasoning_effort", ""))
            raw_reply = parsed.get("reply") or ""
            excerpt = format_reply_summary(raw_reply, f"本轮派单结束（`{state or 'completed'}`，退出码 `{code}`）。")
            sub_callouts = [
                to_callout("ad-dispatch", "Prompt", format_dispatch_prompt(prompt_text), True).rstrip(),
                format_handoff_reply_callout(raw_reply or "（未解析到回复文本，请展开过程细节或查看原始日志）", legacy_atx=True),
                to_callout(
                    "ad-trace",
                    "过程细节",
                    "\n".join(format_trace_4lines(
                        parsed=parsed,
                        exit_code=code,
                        raw_uri=(HUB_ROOT / raw_log.relative_to(HUB_ROOT).as_posix()).resolve().as_uri(),
                        effective_sid=effective_sid,
                        run_id=run_id,
                        permission=permission,
                        worktree=meta.get("worktree", ""),
                        started_at=run["started_at"],
                        finished_at=run["finished_at"],
                        stderr_text=stderr_text,
                    )),
                    collapsed=True,
                ).rstrip(),
            ]
            history = attach_subagent_structured(
                active_transcript(history, args.new_log_volume, prepend=True),
                sub_agent=agent_label(args.agent, model),
                sub_model=model,
                sub_effort=sub_effort,
                status_suffix=status_suffix,
                sub_summary=excerpt,
                callouts=sub_callouts,
                show_inline_summary=parse_receipt_header(raw_reply) is not None,
            )
        else:
            history = prepend_history(active_transcript(history, args.new_log_volume, prepend=True), section)
        changes = {"last_run_id": run_id, "updated_at": now_iso()}
        if parsed["session_id"]:
            changes[f"{args.agent}_session_id"] = parsed["session_id"]
        writes = parsed.get("written", []) if code == 0 and permission not in ("read-only", "plan") else []
        writes = [str((cwd / file).resolve()) for file in writes]
        run["transcript"] = str(save_card(summary_path, update_frontmatter(summary, changes), history, writes))
        save_manifest(manifest, run)
    print(json.dumps(run, ensure_ascii=False, indent=2))
    return code


def run_record(task_dir: Path, run_id: str = "") -> tuple[Path, dict[str, Any]]:
    runs = run_manifests(task_dir)
    if run_id:
        runs = [(path, run) for path, run in runs if run["run_id"] == run_id]
    if not runs:
        raise ValueError(f"未找到派单记录：{run_id or task_dir}")
    return runs[-1]


def cmd_status(args: argparse.Namespace) -> int:
    task_dir = resolve_card(Path(args.task_dir))
    if not args.run_id and not run_manifests(task_dir):
        meta = fields(task_dir)
        print(json.dumps({"task_id": meta.get("task_id"), "code": meta.get("code"),
                          "status": meta.get("status"), "transcript": str(task_dir)},
                         ensure_ascii=False, indent=2))
        return 0
    manifest, run = run_record(task_dir, args.run_id)
    if run["state"] in ACTIVE_RUN_STATES:
        try:
            with file_lock(task_lock_path(task_dir, "run"), wait_seconds=0):
                manifest, run = run_record(task_dir, run["run_id"])
                if run["state"] in ACTIVE_RUN_STATES:
                    run["state"] = "needs_recovery"
        except LockBusy:
            pass
    print(json.dumps({**run, "manifest": str(manifest)}, ensure_ascii=False, indent=2))
    return 0


def process_is_alive(pid: int) -> bool:
    if os.name == "nt":
        import _winapi

        if pid <= 0:
            return False
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except PermissionError:
            return True
        except OSError as exc:
            if exc.winerror == 87:  # ERROR_INVALID_PARAMETER for a missing PID
                return False
            raise
        try:
            return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def cmd_recover(args: argparse.Namespace) -> int:
    task_dir = writable_card(Path(args.task_dir))
    if not args.note.strip():
        raise ValueError("请记录核对过程和判断，再确认中断。")
    with file_lock(task_lock_path(task_dir, "run"), wait_seconds=0):
        with file_lock(task_lock_path(task_dir, "records")):
            manifest, run = run_record(task_dir, args.run_id)
            if run["state"] == "interrupted":
                print(json.dumps(run, ensure_ascii=False))
                return 0
            if run["state"] not in ACTIVE_RUN_STATES:
                raise ValueError(f"派单已结束：{run['run_id']} ({run['state']})")
            if run.get("pid") and process_is_alive(run["pid"]):
                raise ValueError(f"本地派单进程 PID {run['pid']} 仍在运行，请先核对现场。")
            summary_path = resolve_card(task_dir)
            summary, transcript_text = split_card(summary_path.read_text(encoding="utf-8"))
            run.update(state="interrupted", recovered_at=now_iso(), recovery_note=args.note)
            raw_log = Path(run["raw_log"])
            if native_file_path(raw_log).is_file() and native_file_path(raw_log).stat().st_size:
                raw_output = native_file_path(raw_log).read_text(encoding="utf-8", errors="replace")
                last_msg = manifest.with_name(manifest.name.removesuffix(".run.json") + "_last.txt")
                parsed = parse_agent_output(run["agent"], raw_output, last_msg)
                if parsed["session_id"]:
                    run["session_id"] = parsed["session_id"]
                if parsed.get("model"):
                    run["model"] = parsed["model"]
            changes = {"last_run_id": run["run_id"], "updated_at": run["recovered_at"]}
            if run.get("session_id"):
                changes[f"{run['agent']}_session_id"] = run["session_id"]
            transcript = summary_path
            run["transcript"] = str(transcript)
            marker = f"<!-- recovered:{run['run_id']} -->"
            if not any(plain and line.strip() == marker for line, plain in markdown_lines(transcript_text)):
                round_marker = f"<!-- round:{run['round']} -->"
                short_agent = agent_label(run["agent"], run.get("model", ""))
                heading = "" if run["round"] in transcript_rounds(transcript) else (
                    f"{round_marker}\n{progress_heading(run.get('sender', '主控'), run['started_at'])}\n\n"
                    f"{format_model_callout(run.get('sender', '主控'), subagents=[{'agent': short_agent, 'model': run.get('model', ''), 'effort': effort_label(run.get('model', ''), run.get('effort', ''))}])}\n\n"
                )
                evidence = f"运行 `{run['run_id']}` · 会话 `{run.get('session_id') or '未捕获'}`"
                if native_file_path(raw_log).is_file():
                    evidence += f" · [打开原始 JSONL](<{raw_log.resolve().as_uri()}>)"
                note = to_callout("ad-alert", "已核对中断派单", message_markdown(args.note) + "\n\n" + evidence)
                if heading:
                    transcript_text = active_transcript(transcript_text, run.get("new_volume", False), prepend=True)
                transcript_text = prepend_history(
                    transcript_text,
                    f"{heading}{marker}\n### 中断核对 {run['recovered_at']}\n\n{note}",
                )
            save_card(summary_path, update_frontmatter(summary, changes), transcript_text)
            save_manifest(manifest, run)
    print(json.dumps({**run, "manifest": str(manifest)}, ensure_ascii=False, indent=2))
    return 0


def cmd_note(args: argparse.Namespace) -> int:
    """Append a Web review/plan remark or user note to the progress timeline."""
    task_dir = writable_card(Path(args.task_dir))
    summary_path = resolve_card(task_dir)

    role_map = {
        "gemini-review": ("Web", "ad-evidence", "审查意见"),
        "gemini-plan": ("Web", "ad-next", "决策与安排"),
        "user": ("用户", "ad-dispatch", "指示原文"),
    }
    controller, kind, title = role_map[args.role]
    msg = Path(args.message_file).read_text(encoding="utf-8") if args.message_file else args.message
    stamp = now_iso()
    folded = args.role == "user" and (len(msg) > 240 or len(msg.splitlines()) > 4)
    heading = progress_heading(controller, stamp)
    model_box = format_model_callout(controller)
    block = f"{heading}\n\n{model_box}\n\n" + to_callout(kind, title, message_markdown(msg), folded)
    with file_lock(task_lock_path(task_dir, "records")):
        summary_path = resolve_card(task_dir)
        summary, history = split_card(summary_path.read_text(encoding="utf-8"))
        save_card(summary_path, update_frontmatter(summary, {"updated_at": stamp}), prepend_history(history, block))
    print(f"已追加至 {summary_path}#{INTERACTIONS_HEADING}")
    return 0


def load_child_task_record(
    child_task_id: str,
    root: Path | None = None,
) -> dict[str, Any] | None:
    """Query Deck Core DB for a single child task record by `id`."""
    clean_id = (child_task_id or "").strip()
    if not clean_id:
        return None
    db_path = agentdeck_db_path(root)
    if not db_path.is_file():
        return None
    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
            select_cols = [
                c
                for c in (
                    "id", "agent", "status", "prompt", "result", "error", "session_id",
                    "model_override", "observed_model", "model_tier", "effort", "permission",
                    "worktree_path", "reassignments", "handoff_reason", "rework_of",
                    "changed_files_json", "log_path", "created_at",
                )
                if c in cols
            ]
            if "id" not in select_cols:
                return None
            row = conn.execute(
                f"SELECT {', '.join(select_cols)} FROM tasks WHERE id = ?",
                (clean_id,),
            ).fetchone()
            if row is None:
                return None
            runs: list[dict[str, Any]] = []
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_runs'").fetchone():
                run_rows = conn.execute(
                    "SELECT agent, model, effort, model_tier, status, started_at, finished_at, usage_json, error "
                    "FROM task_runs WHERE task_id = ? ORDER BY id",
                    (clean_id,),
                ).fetchall()
                runs = [dict(r) for r in run_rows]
            item = dict(row)
            item["runs"] = runs
            return item
        finally:
            conn.close()
    except sqlite3.Error as exc:
        print(f"AgentDeck: 读取子派单记录失败：{exc}", file=sys.stderr)
        return None


def cmd_subagent(args: argparse.Namespace) -> int:
    """Attach a subagent to the newest round or refresh its existing backfill."""
    child_id = str(getattr(args, "child_task_id", "") or "").strip()
    if not child_id and not (args.agent or "").strip():
        raise SystemExit("必须提供 --agent 或 --child-task-id")
    task_dir = writable_card(Path(args.task_dir))
    prompt_text = Path(args.prompt_file).read_text(encoding="utf-8") if args.prompt_file else (args.prompt or "")
    reply_text = Path(args.reply_file).read_text(encoding="utf-8") if args.reply_file else (args.reply or "")
    trace_text = Path(args.trace_file).read_text(encoding="utf-8") if args.trace_file else (args.trace or "")
    sub_model = args.model or ""
    sub_effort = args.effort or ""
    with file_lock(task_lock_path(task_dir, "records"), wait_seconds=30):
        summary_path = resolve_card(task_dir)
        summary, history = split_card(summary_path.read_text(encoding="utf-8"))
        sub_label = agent_label(args.agent, args.model)
        status_suffix = ""
        blocks: list[str] = []
        auto_blocks: list[str] = []
        has_overrides = any(text.strip() for text in (prompt_text, reply_text, trace_text))
        if child_id:
            child = load_child_task_record(child_id, HUB_ROOT)
            if child is None:
                raise SystemExit(f"找不到子派单记录：{child_id}")
            sub_meta, child_reply, auto_blocks = _render_nocard_child_blocks(child, HUB_ROOT)
            if not (args.agent or "").strip():
                sub_label = sub_meta["agent"]
            sub_model = sub_model or sub_meta["model"]
            sub_effort = sub_effort or sub_meta["effort"]
            status_suffix = sub_meta["status_suffix"]
            prompt_text = prompt_text if prompt_text.strip() else str(child.get("prompt") or "")
            reply_text = reply_text if reply_text.strip() else child_reply
            sub_summary = format_child_status_summary(
                reply_text, status=str(child.get("status") or ""),
                permission=str(child.get("permission") or ""), error_text=str(child.get("error") or ""),
            )
            blocks.append(auto_blocks[0])
        else:
            sub_summary = format_reply_summary(reply_text)

        if child_id and not has_overrides:
            blocks = auto_blocks
        else:
            if prompt_text.strip():
                blocks.append(to_callout("ad-dispatch", "Prompt", format_dispatch_prompt(prompt_text), True).rstrip())
            if reply_text.strip():
                blocks.append(format_handoff_reply_callout(reply_text, legacy_atx=True))
            if trace_text.strip():
                blocks.append(to_callout("ad-trace", "过程细节", message_markdown(trace_text, 6), True).rstrip())
            elif child_id:
                blocks.append(auto_blocks[-1])

        updated = None
        if child_id:
            sub_line = format_model_token_line(sub_label, sub_model, sub_effort, status_suffix)
            body = "\n\n".join(part.strip() for part in (sub_summary, *blocks) if part.strip())
            updated = update_subagent_by_id(history, child_id, sub_line, body)
        if updated is None:
            updated = attach_subagent_structured(
                history,
                sub_agent=sub_label,
                sub_model=sub_model,
                sub_effort=sub_effort,
                status_suffix=status_suffix,
                sub_summary=sub_summary,
                callouts=blocks,
                force_h3=bool(child_id),
                show_inline_summary=sub_summary.startswith('<div class="ad-receipt" '),
            )
        if updated != history:
            save_card(summary_path, update_frontmatter(summary, {"updated_at": now_iso()}), updated)
    print(f"已挂载子 Agent 记录至 {summary_path}#{INTERACTIONS_HEADING}")
    return 0


def handoff_progress(args: argparse.Namespace, status: str) -> str:
    """Summarize a controller handoff concisely as a bulleted list."""
    lines: list[str] = []
    log = (getattr(args, "log", "") or "").rstrip()
    if log.strip():
        if structured_markdown(log):
            return log
        for item in split_progress_items([log]):
            lines.append(f"- {item}")
        return "\n".join(lines)
    done_items = split_progress_items(getattr(args, "done", None) or [])
    if done_items:
        return "\n".join(f"- {item}" for item in done_items)
    next_items = split_progress_items(getattr(args, "next", None) or [])
    if next_items:
        return "\n".join(f"- {item}" for item in next_items)
    if args.status:
        return f"- 推进状态为 `{status}`"
    return ""


def _read_handoff_reply(args: argparse.Namespace) -> str:
    reply_file = (getattr(args, "reply_file", "") or "").strip()
    if reply_file:
        return Path(reply_file).read_text(encoding="utf-8")
    return getattr(args, "reply", "") or ""


def _read_handoff_attachment_callout(args: argparse.Namespace) -> str:
    attachment_file = (getattr(args, "attachment_file", "") or "").strip()
    attachment_inline = getattr(args, "attachment", "") or ""
    attachment_title = getattr(args, "attachment_title", "") or ""
    attachment_lang = getattr(args, "attachment_lang", "") or ""
    if attachment_file and attachment_inline:
        raise ValueError("--attachment 与 --attachment-file 不能同时传入。")
    body = Path(attachment_file).read_text(encoding="utf-8") if attachment_file else attachment_inline
    if not body:
        if attachment_title.strip() or attachment_lang.strip():
            raise ValueError("传入 --attachment-title 或 --attachment-lang 时，必须同时提供 --attachment 或 --attachment-file。")
        return ""
    return format_attachment_callout(attachment_title, body, attachment_lang)


def infer_caller_metadata(
    agent: str,
    model: str = "",
    effort: str = "",
) -> tuple[str, str]:
    """Infer caller (model, effort) from explicit args, env, or CLI session/settings."""
    m = (model or os.environ.get("AGENTDECK_MODEL", "")).strip()
    e = (effort or os.environ.get("AGENTDECK_EFFORT", "")).strip()
    norm_agent = (agent or "").strip().casefold()

    if norm_agent == "codex" and (not m or not e):
        thread_id = os.environ.get("CODEX_THREAD_ID", "").strip()
        codex_home = Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))
        sessions_dir = codex_home / "sessions"
        if thread_id and sessions_dir.is_dir():
            candidates = sorted(sessions_dir.rglob(f"*{thread_id}*.jsonl"), key=lambda path: path.stat().st_mtime, reverse=True)
            for session_file in candidates[:2]:
                try:
                    for raw_line in session_file.read_text(encoding="utf-8", errors="ignore").splitlines():
                        raw_line = raw_line.strip()
                        if not raw_line.startswith("{"):
                            continue
                        evt = json.loads(raw_line)
                        if not isinstance(evt, dict):
                            continue
                        payload = evt.get("payload") if isinstance(evt.get("payload"), dict) else evt
                        if not m and isinstance(payload.get("model"), str) and payload["model"].strip():
                            m = payload["model"].strip()
                        if not e:
                            for key in ("effort", "reasoning_effort"):
                                val = payload.get(key)
                                if isinstance(val, str) and val.strip():
                                    e = val.strip()
                                    break
                        if m and e:
                            break
                except OSError:
                    continue
                if m and e:
                    break

    if norm_agent == "claude" and (not m or not e):
        if not m:
            m = os.environ.get("ANTHROPIC_MODEL", "").strip()
        if not e:
            e = os.environ.get("ANTHROPIC_REASONING_EFFORT", "").strip()
        if not m:
            claude_settings = Path.home() / ".claude" / "settings.json"
            if claude_settings.is_file():
                try:
                    data = json.loads(claude_settings.read_text(encoding="utf-8"))
                    if isinstance(data, dict) and isinstance(data.get("model"), str):
                        m = data["model"].strip()
                except (OSError, ValueError):
                    pass

    return m, e


def _merge_card_models(existing: Any, new_model: str) -> list[str]:
    return normalize_model_list(existing or [], new_model or "")


def clean_models_frontmatter(path: Path) -> bool:
    """Normalize a card's `models` frontmatter into a clean block list; touch nothing else.

    Returns True when the file was rewritten.
    """
    raw = Path(path).read_bytes()
    text = raw.decode("utf-8")
    match = re.match(r"^(\ufeff?---)(\r?\n)(.*?)(\r?\n---(?:\r?\n|$))", text, flags=re.DOTALL)
    if match is None:
        return False
    newline = match.group(2)
    header = match.group(3)
    key_re = re.compile(r"^models:[^\r\n]*(?:\r?\n[ \t]*-[ \t]+[^\r\n]*)*(?=\r?$)", re.MULTILINE)
    block = key_re.search(header)
    if block is None:
        return False
    meta, _ = parse_frontmatter("---\n" + block.group(0).replace("\r\n", "\n") + "\n---\n")
    current = meta.get("models", [])
    if isinstance(current, str) and current.startswith("[") and current.endswith("]"):
        try:
            current = json.loads(current)
        except ValueError:
            pass
    items = normalize_model_list(current)
    if not items:
        return False
    new_block = format_frontmatter_entry("models", items, newline)
    if new_block == block.group(0):
        return False
    new_header = header[:block.start()] + new_block + header[block.end():]
    new_text = text[:match.start(3)] + new_header + text[match.end(3):]
    Path(path).write_bytes(new_text.encode("utf-8"))
    return True


def clean_all_cards_models(root: Path | None = None) -> list[Path]:
    """Run clean_models_frontmatter over every card under 项目/ and 其他任务/."""
    base = root or HUB_ROOT
    changed: list[Path] = []
    for top in card_codes.CARD_FOLDERS:
        folder = base / top
        if not folder.is_dir():
            continue
        for card in sorted(folder.rglob("*.md")):
            try:
                if clean_models_frontmatter(card):
                    changed.append(card)
            except (OSError, UnicodeDecodeError) as exc:
                print(f"AgentDeck: models 清理跳过 {card}: {exc}", file=sys.stderr)
    return changed


def mark_agentdeck_web_handoff_delivered(task_id: str, card_code: str, root: Path | None = None) -> int:
    """Mark matching pending Deck Core web_handoff notices (including broadcast ones) delivered."""
    hub_root = root or HUB_ROOT
    state_dir = os.environ.get("AGENTDECK_STATE_DIR", "").strip()
    db_path = Path(state_dir).resolve() / "agentdeck.db" if state_dir else (hub_root / ".agentdeck/state" / "agentdeck.db")
    if not db_path.is_file():
        return 0
    clean_id = (task_id or "").strip()
    clean_code = (card_code or "").strip().casefold()
    if not clean_id and not clean_code:
        return 0
    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
    except sqlite3.Error:
        return 0
    try:
        rows = conn.execute(
            "SELECT id, task_id, message FROM notices WHERE delivered_at IS NULL AND kind = 'web_handoff'"
        ).fetchall()
        matched: list[int] = []
        for notice_id, row_task_id, message in rows:
            if clean_id and row_task_id == clean_id:
                matched.append(int(notice_id))
                continue
            try:
                payload = json.loads(message) if message else {}
            except (TypeError, ValueError):
                payload = {}
            if not isinstance(payload, dict):
                continue
            msg_tid = str(payload.get("taskId") or "").strip()
            msg_code = str(payload.get("cardCode") or "").strip().casefold()
            if (clean_id and msg_tid == clean_id) or (clean_code and msg_code == clean_code):
                matched.append(int(notice_id))
        if not matched:
            return 0
        delivered_at = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
        placeholders = ",".join("?" for _ in matched)
        conn.execute(
            f"UPDATE notices SET delivered_at = ? WHERE id IN ({placeholders})",
            [delivered_at, *matched],
        )
        conn.commit()
        return len(matched)
    except sqlite3.Error:
        return 0
    finally:
        conn.close()


def record_antigravity_task_run(
    task_id: str,
    *,
    card_status: str,
    review_status: str = "",
    model: str = "",
    effort: str = "",
    prev_updated_at: str = "",
    finished_at: str = "",
    root: Path | None = None,
) -> bool:
    """Idempotently record a lightweight task_runs telemetry row for interactive Antigravity handoffs."""
    clean_id = (task_id or "").strip()
    if not clean_id:
        return False
    hub_root = root or HUB_ROOT
    state_dir = os.environ.get("AGENTDECK_STATE_DIR", "").strip()
    db_path = Path(state_dir).resolve() / "agentdeck.db" if state_dir else (hub_root / ".agentdeck/state" / "agentdeck.db")
    if not db_path.is_file():
        return False

    norm_status = (card_status or "").strip().lower()
    norm_review = (review_status or "").strip().lower()
    if norm_status in {"failed", "blocked"} or norm_review == "failed":
        run_status = "failed"
    elif norm_status == "cancelled":
        run_status = "cancelled"
    else:
        run_status = "completed"

    def _parse_ts(raw: str) -> dt.datetime | None:
        text = (raw or "").strip()
        if not text:
            return None
        try:
            if re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$", text):
                return dt.datetime.fromisoformat(text.replace(" ", "T") + "+08:00").astimezone(dt.timezone.utc)
            parsed = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)
        except ValueError:
            return None

    fin_dt = _parse_ts(finished_at) or dt.datetime.now(dt.timezone.utc)
    fin_iso = fin_dt.isoformat().replace("+00:00", "Z")
    prev_dt = _parse_ts(prev_updated_at)
    if prev_dt and 0 <= (fin_dt - prev_dt).total_seconds() <= 14400:
        start_iso = prev_dt.isoformat().replace("+00:00", "Z")
    else:
        start_iso = fin_iso

    eff_model = (model or "").strip()
    if not eff_model or eff_model.lower() in {"unknown", "agent default", "default", "null", "none", "~"}:
        eff_model = default_model_for_agent("antigravity")
    eff_effort = (effort or "").strip()
    if not eff_effort or eff_effort.lower() in {"unknown", "default", "null", "none", "~"}:
        eff_effort = default_effort_for_agent("antigravity", eff_model)

    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
    except sqlite3.Error:
        return False
    try:
        has_runs = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_runs'"
        ).fetchone()
        has_task = conn.execute("SELECT 1 FROM tasks WHERE id = ?", (clean_id,)).fetchone()
        if not has_runs or not has_task:
            return False
        latest = conn.execute(
            "SELECT status, finished_at FROM task_runs WHERE task_id = ? AND agent = 'antigravity' ORDER BY id DESC LIMIT 1",
            (clean_id,),
        ).fetchone()
        if latest:
            prev_status, prev_fin = latest
            if prev_fin == fin_iso:
                return False
            prev_fin_dt = _parse_ts(str(prev_fin or ""))
            if prev_status == run_status and prev_fin_dt and abs((fin_dt - prev_fin_dt).total_seconds()) < 5.0:
                return False
        conn.execute(
            """
            INSERT INTO task_runs (task_id, agent, model, effort, resumed, status, started_at, finished_at)
            VALUES (?, 'antigravity', ?, ?, 0, ?, ?, ?)
            """,
            (clean_id, eff_model, eff_effort, run_status, start_iso, fin_iso),
        )
        conn.commit()
        return True
    except sqlite3.Error:
        return False
    finally:
        conn.close()


def collect_nocard_children(
    task_id: str,
    history: str,
    root: Path | None = None,
) -> list[dict[str, Any]]:
    """Query Deck Core DB for unrendered `no_card = 1` child delegations under `task_id`."""
    clean_id = (task_id or "").strip()
    if not clean_id:
        return []
    db_path = agentdeck_db_path(root)
    if not db_path.is_file():
        return []
    rendered_ids = set(re.findall(r"<!--\s*ad:sub:([^\s>]+)\s*-->", history or ""))
    children: list[dict[str, Any]] = []
    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
            if "parent_id" not in cols or "no_card" not in cols:
                return []
            rows = conn.execute(
                """
                SELECT id, agent, status, prompt, result, error, session_id, model_override,
                       observed_model, model_tier, effort, permission, worktree_path,
                       reassignments, handoff_reason, rework_of, changed_files_json, log_path, created_at
                FROM tasks
                WHERE parent_id = ? AND COALESCE(no_card, 0) = 1
                ORDER BY created_at, id
                """,
                (clean_id,),
            ).fetchall()
            has_runs = bool(
                conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_runs'").fetchone()
            )
            for row in rows:
                cid = str(row["id"])
                if cid in rendered_ids:
                    continue
                runs: list[dict[str, Any]] = []
                if has_runs:
                    run_rows = conn.execute(
                        "SELECT agent, model, effort, model_tier, status, started_at, finished_at, usage_json, error "
                        "FROM task_runs WHERE task_id = ? ORDER BY id",
                        (cid,),
                    ).fetchall()
                    runs = [dict(r) for r in run_rows]
                item = dict(row)
                item["runs"] = runs
                children.append(item)
        finally:
            conn.close()
    except sqlite3.Error as exc:
        print(f"AgentDeck: 读取子派单列表失败：{exc}", file=sys.stderr)
        return []
    return children


def _render_nocard_child_blocks(
    child: dict[str, Any],
    hub_root: Path,
) -> tuple[dict[str, str], str, list[str]]:
    """Build the model entry, reply text, and callouts for one no-card child."""
    runs = child.get("runs") or []
    last_run = runs[-1] if runs else {}
    eff_agent = str(last_run.get("agent") or child.get("agent") or "agent")
    eff_tier = str(child.get("model_tier") or last_run.get("model_tier") or "balanced")
    raw_eff_model = str(
        child.get("observed_model")
        or child.get("model_override")
        or last_run.get("model")
        or ""
    ).strip()
    eff_model = (
        raw_eff_model
        if raw_eff_model and raw_eff_model.lower() not in _MISSING_MODEL_TOKENS
        else default_model_for_agent(eff_agent, eff_tier)
    )
    eff_effort = str(child.get("effort") or last_run.get("effort") or "").strip()
    if not eff_effort or eff_effort.lower() in _MISSING_MODEL_TOKENS:
        resolved_eff = default_effort_for_agent(eff_agent, eff_model, eff_tier)
        eff_effort = "" if resolved_eff == "default" else resolved_eff
    chain: list[str] = []
    for r in runs:
        a = str(r.get("agent") or "").strip()
        if a and (not chain or chain[-1] != a):
            chain.append(a)
    transferred = len(chain) > 1 or int(child.get("reassignments") or 0) > 0
    started = str(last_run.get("started_at") or "")
    finished = str(last_run.get("finished_at") or "")
    dur = _format_duration_seconds(started, finished)
    st = str(child.get("status") or "")
    mark = "✓" if st == "completed" else ("…" if st in _ACTIVE_CHILD_STATUSES else "×")
    chain_display = " → ".join(agent_label(a) for a in chain) if chain else ""
    status_parts = []
    if transferred and chain_display:
        status_parts.append(f"转派 {chain_display}")
    status_parts.append(f"{mark} {dur}".strip())
    sub_meta = {
        "agent": agent_label(eff_agent, eff_model),
        "model": eff_model,
        "effort": effort_label(eff_model, eff_effort),
        "status_suffix": " ".join(p for p in status_parts if p),
    }

    prompt_txt = str(child.get("prompt") or "").strip() or "（无 Prompt）"
    reply_txt = str(child.get("result") or child.get("error") or "").strip()
    prompt_callout = to_callout("ad-dispatch", "Prompt", format_dispatch_prompt(prompt_txt), collapsed=True).rstrip()
    reply_callout = format_handoff_reply_callout(reply_txt or "（子 Agent 尚未返回结果）")

    usage_parsed: dict[str, Any] = {"traces": [], "written": []}
    try:
        cf = json.loads(child.get("changed_files_json") or "[]")
        if isinstance(cf, list):
            usage_parsed["written"] = [str(x) for x in cf if str(x).strip()]
    except (ValueError, TypeError):
        pass
    try:
        uj = json.loads(last_run.get("usage_json") or "{}")
        if isinstance(uj, dict):
            inp = uj.get("inputTokens")
            cached = uj.get("cachedInputTokens", 0)
            out = uj.get("outputTokens")
            if any(isinstance(v, int) for v in (inp, cached, out)):
                usage_parsed["usage"] = {"input": inp or 0, "cached": cached or 0, "output": out or 0}
    except (ValueError, TypeError):
        pass

    log_raw = str(child.get("log_path") or "").strip()
    raw_uri = (hub_root / log_raw).resolve().as_uri() if log_raw else (hub_root / ".agentdeck" / "raw" / "by-id" / str(child["id"]) / "dispatch.log").resolve().as_uri()
    active_status = st if st in _ACTIVE_CHILD_STATUSES else ""
    trace_lines = format_trace_4lines(
        parsed=usage_parsed,
        exit_code=0 if st == "completed" or active_status else 1,
        raw_uri=raw_uri,
        effective_sid=str(child.get("session_id") or ""),
        run_id=str(child["id"]),
        permission=str(child.get("permission") or "read-only"),
        worktree=str(child.get("worktree_path") or ""),
        started_at=started,
        finished_at=finished,
        stderr_text=str(child.get("error") or ""),
        status_label=active_status,
    )
    if transferred and chain:
        reason = str(child.get("handoff_reason") or "").strip()
        route = " → ".join(chain) + (f"（{reason}）" if reason else "")
        trace_lines[3] = f"{trace_lines[3]} · 转派链路 `{route}`"
    trace_callout = to_callout("ad-trace", "过程细节", "\n".join(trace_lines), collapsed=True).rstrip()
    return sub_meta, reply_txt, [f"<!-- ad:sub:{child['id']} -->", prompt_callout, reply_callout, trace_callout]


def cmd_handoff(args: argparse.Namespace) -> int:
    """Update 断点摘要.md structured checkpoint fields."""
    task_dir = writable_card(Path(args.task_dir))
    summary_path = resolve_card(task_dir)
    with file_lock(task_lock_path(task_dir, "records")):
        summary_path = resolve_card(task_dir)
        summary, history = split_card(summary_path.read_text(encoding="utf-8"))
        meta, _ = parse_frontmatter(summary)
        existing_meta = card_codes.metadata(summary)
        status = args.status or meta.get("status", "in_progress")
        changes: dict[str, Any] = {"updated_at": now_iso()}
        existing_agent = meta.get("agent", "")
        inferred = infer_card_agent()
        agent = args.agent or (inferred if (missing_card_agent(meta) or is_web_agent(existing_agent)) else None)
        if agent:
            changes["agent"] = agent
            if is_web_agent(existing_agent) and not meta.get("created_by"):
                changes["created_by"] = existing_agent
            if "updated_by" in meta or is_web_agent(existing_agent):
                changes["updated_by"] = agent
        if args.status:
            changes["status"] = args.status
        if getattr(args, "parent", ""):
            parent_card = resolve_card(Path(args.parent))
            parent_info = card_codes.read_header(parent_card)
            changes["parent"] = parent_info.get("code") or args.parent
        if getattr(args, "derived_from", None):
            if merged_derived := merge_relation_values(card_codes.values(existing_meta, "derived_from"), args.derived_from):
                changes["derived_from"] = merged_derived
        if getattr(args, "depends_on", None):
            if merged_depends := merge_relation_values(card_codes.values(existing_meta, "depends_on"), args.depends_on):
                changes["depends_on"] = merged_depends
        if args.review_round is not None and not args.review_status:
            raise ValueError("--review-round 必须与 --review-status 一起使用。")
        if args.review_status:
            runs = {run["round"]: run for _, run in run_manifests(task_dir)}
            latest = max([0, *round_numbers(history), *runs])
            target = args.review_round
            if args.review_status in {"passed", "failed"} and latest and target is None:
                raise ValueError("请用 --review-round 指定实际复核的交付轮次。")
            if target is not None and target != latest:
                raise ValueError(f"复核针对第 {target} 轮，当前为第 {latest} 轮。卡片未更新。")
            run = runs.get(latest)
            if args.review_status in {"passed", "failed"} and run and run["state"] != "completed":
                raise ValueError(f"第 {latest} 轮尚无已完成的交付，不能登记复核结论。")
            changes["review_status"] = args.review_status
            changes["review_round"] = str(latest)
        if args.status or args.review_status:
            summary = update_displayed_status(summary, status, args.review_status or meta.get("review_status", ""))
        summary = apply_card_fields(summary, args, status=status)
        progress = handoff_progress(args, status)
        reply_text = _read_handoff_reply(args)
        attachment_callout = _read_handoff_attachment_callout(args)
        extra_blocks_list: list[str] = []
        if reply_text.strip():
            extra_blocks_list.append(format_handoff_reply_callout(reply_text))
        if attachment_callout:
            extra_blocks_list.append(attachment_callout)
        extra_blocks = extra_blocks_list or None
        if extra_blocks and not progress.strip():
            progress = (
                "- 已归档完整文本附件，详见下方折叠记录。"
                if attachment_callout and not reply_text.strip()
                else "- 完成本轮执行，详细回报见下方折叠记录。"
            )
        if progress.strip() or extra_blocks:
            owner = args.agent or (inferred if is_web_agent(existing_agent) else None) or agent or inferred or existing_agent or "agent"
            run_model, run_effort = latest_run_identity(task_dir, owner)
            owner_model, owner_effort = infer_caller_metadata(
                owner,
                getattr(args, "model", "") or run_model,
                getattr(args, "effort", "") or run_effort,
            )
            if owner_model:
                changes["model"] = owner_model
                changes["models"] = _merge_card_models(meta.get("models") or meta.get("model"), owner_model)
            if owner_effort:
                changes["effort"] = owner_effort
            card_task_id = str(meta.get("task_id") or "")
            auto_children = (
                []
                if getattr(args, "no_auto_subagents", False)
                else collect_nocard_children(card_task_id, history, root=HUB_ROOT)
            )
            if auto_children:
                ctrl_label = agent_label(owner)
                stamp = now_iso()
                sub_metas: list[dict[str, str]] = []
                child_sections: list[str] = []
                for idx, child in enumerate(auto_children, start=1):
                    sub_meta, child_reply, sub_blocks = _render_nocard_child_blocks(child, HUB_ROOT)
                    sub_metas.append(sub_meta)
                    sub_summary = format_child_status_summary(
                        child_reply, status=str(child.get("status") or ""),
                        permission=str(child.get("permission") or ""), error_text=str(child.get("error") or ""),
                    )
                    if sub_summary.startswith('<div class="ad-receipt" '):
                        sub_blocks.insert(0, sub_summary)
                    if len(auto_children) >= 2 or is_web_agent(owner):
                        child_sections.append(f"### Subagent {idx}\n\n" + "\n\n".join(sub_blocks))
                    else:
                        child_sections.extend(sub_blocks)
                heading = progress_heading(ctrl_label, stamp)
                model_box = format_model_callout(ctrl_label, model=owner_model, effort=owner_effort, subagents=sub_metas)
                raw_prog = progress.strip()
                prog_body = message_markdown(raw_prog) if (raw_prog.startswith("- ") or "\n  - " in raw_prog) else (
                    message_markdown(brief_items([raw_prog])) if raw_prog else ""
                )
                parts = [heading, model_box]
                if prog_body:
                    parts.append(prog_body)
                if extra_blocks:
                    parts.extend(b.strip() for b in extra_blocks if b.strip())
                parts.extend(child_sections)
                history = prepend_history(history, "\n\n".join(parts))
            else:
                history = append_progress(history, agent_label(owner), now_iso(), progress,
                                          model=owner_model, effort=owner_effort, extra_blocks=extra_blocks)
        staged_cmd_count = len(re.findall(r"(?m)^>\s*\[!ad-command\]", summary))
        changes["staged_commands_count"] = staged_cmd_count if staged_cmd_count > 0 else None
        accepted_handoff = bool(
            getattr(args, "ack_handoff", False)
            or status != "open"
            or progress.strip()
            or extra_blocks
        )
        if accepted_handoff or status in ("closed", "cancelled"):
            changes["handoff_pending"] = None
        summary_path = save_card(summary_path, update_frontmatter(summary, changes), history, args.written_file,
                                 explicit_code=getattr(args, "code", "") or "")
        saved_meta, _ = parse_frontmatter(summary_path.read_text(encoding="utf-8"))
        effective_owner = (
            args.agent
            or (inferred if is_web_agent(existing_agent) else None)
            or agent
            or inferred
            or existing_agent
            or ""
        ).strip().lower()
        if effective_owner == "antigravity" and status in {"in_progress", "completed", "closed", "failed", "blocked", "cancelled"}:
            record_antigravity_task_run(
                saved_meta.get("task_id") or meta.get("task_id", ""),
                card_status=status,
                review_status=args.review_status or saved_meta.get("review_status", ""),
                model=str(changes.get("model") or saved_meta.get("model") or ""),
                effort=str(changes.get("effort") or saved_meta.get("effort") or ""),
                prev_updated_at=str(meta.get("updated_at") or ""),
                finished_at=str(changes.get("updated_at") or ""),
                root=HUB_ROOT,
            )
        if accepted_handoff:
            mark_agentdeck_web_handoff_delivered(meta.get("task_id", ""), saved_meta.get("code") or meta.get("code", ""), root=HUB_ROOT)
    print(f"Updated handoff summary: {summary_path} (status={status})")
    return 0


def cmd_stage(args: argparse.Namespace) -> int:
    """Bridge staged commands for any card directly into Deck Core's unified SQLite kernel."""
    task_dir = writable_card(Path(args.task_dir))
    summary_path = resolve_card(task_dir)
    summary, _ = split_card(summary_path.read_text(encoding="utf-8"))
    meta, _ = parse_frontmatter(summary)
    task_id = str(meta.get("task_id") or "").strip()
    if not task_id:
        raise ValueError(f"任务卡缺少 task_id：{summary_path}")
    sync_task_to_agentdeck_db(task_id, meta, summary_path)
    agentdeck_cli = HUB_ROOT / ".agentdeck" / "core" / "bin" / "agentdeck.mjs"
    if not agentdeck_cli.is_file():
        agentdeck_cli = Path(__file__).resolve().parent / "core" / "bin" / "agentdeck.mjs"
    if not agentdeck_cli.is_file():
        raise ValueError(f"未找到 Deck Core CLI：{agentdeck_cli}")
    payload = {
        "command": args.command_text,
        "purpose": args.purpose,
        "cwd": args.cwd or str(meta.get("workspace") or HUB_ROOT),
        "prerequisites": [line.strip() for line in args.prerequisites.splitlines() if line.strip()],
    }
    state = card_codes.state_path(HUB_ROOT)
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="stage-", dir=state) as scratch:
        payload_file = Path(scratch) / "command.json"
        payload_file.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        cmd = [resolve_cli("node"), str(agentdeck_cli), "command", "stage", "--task", task_id,
               "--file", str(payload_file), "--project-root", str(HUB_ROOT)]
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                              creationflags=CREATE_NO_WINDOW, check=False)
    if proc.stdout:
        print(proc.stdout.rstrip())
    if proc.stderr:
        print(proc.stderr.rstrip(), file=sys.stderr)
    return proc.returncode


def cmd_list(args: argparse.Namespace) -> int:
    """List tasks filtered by status and sorted by updated_at descending."""
    entries = collect_task_entries()
    if args.status == "active":
        entries = [e for e in entries if e["status"] in ("in_progress", "open", "blocked", "async", "deferred", "completed")]
    elif args.status != "all":
        entries = [e for e in entries if e["status"] == args.status]
    print(json.dumps(entries, ensure_ascii=False, indent=2))
    return 0


def positive_seconds(value: str) -> int:
    seconds = int(value)
    if seconds <= 0:
        raise argparse.ArgumentTypeError("超时秒数须为正整数")
    return seconds


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="AgentDeck multi-agent dispatcher")
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init", help="Initialize a task directory")
    p_init.add_argument("--agent", type=normalize_card_agent, choices=CARD_AGENTS, help="任务卡所属端")
    p_init.add_argument("--status", choices=["open", "pending", "todo", "in_progress"],
                        help="初始状态；显式指定 --agent 时默认 in_progress，建待办队列卡可传 pending/todo/open")
    p_init.add_argument("--project", default="", help="项目候选名称，归类依据是实际交付文件")
    p_init.add_argument("--written-file", action="append", default=[], help="本任务实际创建或修改的项目文件，可重复")
    p_init.add_argument("--title", required=True)
    p_init.add_argument("--parent", help="父任务短号或卡片路径")
    p_init.add_argument("--derived-from", action="append", default=[], help="衍生来源卡片短号、路径或双链，可重复")
    p_init.add_argument("--depends-on", action="append", default=[], help="前置依赖卡片短号、路径或双链，可重复")
    p_init.add_argument("--code", "--experiment", dest="code", default="",
                        help="Project .0 or a numbered code for a configured project prefix (no --parent)")
    p_init.add_argument("--folder", default="")
    p_init.add_argument("--workspace", required=True)
    p_init.add_argument("--worktree", default="")
    p_init.add_argument("--goal", default="", help="任务目标与范围")
    p_init.add_argument("--acceptance", default="", help="验收标准")
    p_init.add_argument("--constraints", default="", help="方案与关键约束")
    p_init.add_argument("--done", default="", help="已完成项")
    p_init.add_argument("--next", default="", help="下一步")
    p_init.add_argument("--evidence", default="", help="验证与证据")
    p_init.add_argument("--log", default=None, help="建卡时写入的进展记录；省略则记录建卡动作")
    p_init.add_argument("--model", default="", help="主控当前模型名称")
    p_init.add_argument("--effort", default="", help="主控当前推理强度")
    p_init.add_argument("--with-log", action="store_true")
    p_init.set_defaults(func=cmd_init)

    p_run = sub.add_parser("run", help="Invoke Claude Code, Codex, or Antigravity and log to Obsidian")
    p_run.add_argument("--task-dir", required=True)
    p_run.add_argument("--agent", required=True)
    p_run.add_argument("--sender", default="主控")
    p_run.add_argument("--cwd", default="")
    p_run.add_argument("--prompt", default=None)
    p_run.add_argument("--prompt-file", default="")
    p_run.add_argument("--session-id", default="")
    p_run.add_argument("--auto-resume", action="store_true")
    p_run.add_argument("-m", "--model", default="")
    p_run.add_argument("--service-tier", default="")
    p_run.add_argument("--tier", choices=["fast", "balanced", "strong"], default="")
    p_run.add_argument("--reasoning-effort", default="")
    p_run.add_argument(
        "--permission-mode",
        default="plan",
        choices=["plan", "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk"],
    )
    p_run.add_argument("--sandbox", default="read-only", choices=["read-only", "workspace-write", "danger-full-access"])
    p_run.add_argument("--no-wrap", action="store_true", help="Do not prepend sub-agent constraint header")
    p_run.add_argument("--timeout", type=positive_seconds, default=DEFAULT_TIMEOUT,
                       help=f"CLI timeout in seconds (default: {DEFAULT_TIMEOUT})")
    p_run.add_argument("--new-log-volume", action="store_true", help="Start a transcript volume for a new phase")
    p_run.add_argument("--attach", action="store_true", help="Attach ### ↳ sub-agent block to the latest H2 entry")
    p_run.add_argument("--scope", action="append", default=[], help="Allowed relative paths for this run")
    p_run.set_defaults(func=cmd_run)

    p_status = sub.add_parser("status", help="Look up the latest dispatch or a specific run ID")
    p_status.add_argument("--task-dir", required=True)
    p_status.add_argument("--run-id", default="")
    p_status.set_defaults(func=cmd_status)

    p_recover = sub.add_parser("recover", help="Record an interrupted dispatch after checking the process and project state")
    p_recover.add_argument("--task-dir", required=True)
    p_recover.add_argument("--run-id", required=True)
    p_recover.add_argument("--note", required=True)
    p_recover.set_defaults(func=cmd_recover)

    p_note = sub.add_parser("note", help="Append Gemini review or user note")
    p_note.add_argument("--task-dir", required=True)
    p_note.add_argument("--role", default="gemini-review", choices=["gemini-review", "gemini-plan", "user"])
    p_note.add_argument("--message", default="")
    p_note.add_argument("--message-file", default="")
    p_note.set_defaults(func=cmd_note)

    p_handoff = sub.add_parser("handoff", help="Update 断点摘要.md")
    p_handoff.add_argument("--task-dir", required=True)
    p_handoff.add_argument("--code", default="", help="将当前随机 hash 短号升级为正式编号（如 8.3 或 ad-demo.8.3）")
    p_handoff.add_argument("--agent", type=normalize_card_agent, choices=CARD_AGENTS, help="任务卡所属端")
    p_handoff.add_argument("--status", default=None,
                           choices=CARD_STATUSES)
    p_handoff.add_argument("--parent", default="", help="关联父任务短号或卡片路径")
    p_handoff.add_argument("--derived-from", action="append", default=[], help="补充衍生来源卡片短号、路径或双链，可重复")
    p_handoff.add_argument("--depends-on", action="append", default=[], help="补充前置依赖卡片短号、路径或双链，可重复")
    p_handoff.add_argument("--written-file", action="append", default=[], help="已核验的本任务交付文件，可重复")
    p_handoff.add_argument("--done", action="append", default=[], help="已完成项，可重复传参")
    p_handoff.add_argument("--next", action="append", default=[], help="下一步，可重复传参")
    p_handoff.add_argument("--goal", default="", help="任务目标与范围")
    p_handoff.add_argument("--acceptance", default="", help="验收标准")
    p_handoff.add_argument("--constraints", "--decisions", dest="decisions", default="", help="方案与关键约束")
    p_handoff.add_argument("--evidence", action="append", default=[], help="验证与证据，可重复传参")
    p_handoff.add_argument("--log", default="", help="追加一条单 Agent 进展记录；省略时按结构化字段生成摘要")
    p_handoff.add_argument("--reply", default="", help="单端长回报正文，自动折叠为 > [!ad-reply]- Reply 并降级标题")
    p_handoff.add_argument("--reply-file", default="", help="从 UTF-8 文件读取单端长回报正文")
    p_handoff.add_argument("--attachment-title", default="", help="自由折叠附件块 [!ad-attachment]- 的自定义标题")
    p_handoff.add_argument("--attachment", default="", help="自由折叠附件正文，原样归档为 > [!ad-attachment]- <标题>（不做列表前缀改写）")
    p_handoff.add_argument("--attachment-file", default="", help="从 UTF-8 文件读取自由折叠附件正文")
    p_handoff.add_argument("--attachment-lang", default="", help="可选：为附件正文包裹指定语言围栏代码块（如 latex、yaml、json）")
    p_handoff.add_argument("--model", default="", help="主控当前模型名称")
    p_handoff.add_argument("--effort", default="", help="主控当前推理强度")
    p_handoff.add_argument("--review-status", choices=["pending", "passed", "failed"])
    p_handoff.add_argument("--review-round", type=int, help="已核对的交付轮次，登记有派单轮次的复核结论时必填")
    p_handoff.add_argument("--ack-handoff", action="store_true", help="显式确认已接单并标记对应 Deck Core web_handoff 通知为已投递")
    p_handoff.add_argument("--no-auto-subagents", action="store_true", help="禁用自动从 Deck Core DB 渲染 >=2 个 no_card 子派单为 ### Subagent N")
    p_handoff.add_argument("--experiment", action="append", default=[], metavar="ID-STATE-RECEIPT",
                           help="Record experiment scheduler ID, state and evidence; repeat for several jobs")
    p_handoff.set_defaults(func=cmd_handoff)

    p_sub = sub.add_parser("subagent", help="Attach a ### ↳ sub-agent block under the newest H2 entry")
    p_sub.add_argument("--task-dir", required=True)
    p_sub.add_argument("--agent", default="", help="子 Agent 名称（传入 --child-task-id 时可省略）")
    p_sub.add_argument("--child-task-id", default="", help="Deck Core 子派单 ID，从 SQLite 无损回填 Prompt/Reply/Trace")
    p_sub.add_argument("--model", default="", help="子 Agent 模型名称")
    p_sub.add_argument("--effort", default="", help="子 Agent 推理强度")
    p_sub.add_argument("--prompt", default="")
    p_sub.add_argument("--prompt-file", default="")
    p_sub.add_argument("--reply", default="")
    p_sub.add_argument("--reply-file", default="")
    p_sub.add_argument("--trace", default="")
    p_sub.add_argument("--trace-file", default="")
    p_sub.set_defaults(func=cmd_subagent)

    p_list = sub.add_parser("list", help="List tasks from disk sorted by updated_at")
    p_list.add_argument("--status", default="active",
                        choices=["active", "all", *CARD_STATUSES])
    p_list.set_defaults(func=cmd_list)

    p_stage = sub.add_parser("stage", help="Stage a command into Deck Core SQLite for any card")
    p_stage.add_argument("--task-dir", required=True)
    p_stage.add_argument("--command", dest="command_text", required=True)
    p_stage.add_argument("--purpose", required=True)
    p_stage.add_argument("--cwd", default="")
    p_stage.add_argument("--prerequisites", default="")
    p_stage.set_defaults(func=cmd_stage)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        return args.func(args)
    except (LockBusy, ValueError) as exc:
        print(f"AgentDeck: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
