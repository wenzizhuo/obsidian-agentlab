"""AgentDeck card identities for the Python dispatcher and the Deck Core mirror."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path


def load_routes(root: Path | None = None, state_dir: Path | None = None) -> dict:
    candidates: list[Path] = []
    if env_path := os.environ.get("AGENTDECK_PROJECT_ROUTING", "").strip():
        candidates.append(Path(env_path))
    if state_dir is not None:
        candidates.append(state_dir / "project-routing.local.json")
    if root is not None:
        candidates.append(root / ".agentdeck" / "state" / "project-routing.local.json")
    if hub := os.environ.get("AGENTDECK_HUB_ROOT", "").strip():
        candidates.append(Path(hub) / ".agentdeck" / "state" / "project-routing.local.json")
    # Default hub root: .agentdeck/core/src/core/card_codes.py -> up 4 levels
    hub_candidate = Path(__file__).resolve().parents[4] / ".agentdeck/state" / "project-routing.local.json"
    candidates.append(hub_candidate)
    candidates.append(Path(__file__).with_name("project-routing.json"))
    for candidate in candidates:
        try:
            if candidate.is_file():
                data = json.loads(candidate.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return {
                        "projectParent": data.get("projectParent", ""),
                        "roots": data.get("roots") if isinstance(data.get("roots"), dict) else {},
                        "aliases": data.get("aliases") if isinstance(data.get("aliases"), dict) else {},
                        "codes": data.get("codes") if isinstance(data.get("codes"), dict) else {},
                    }
        except (OSError, json.JSONDecodeError):
            continue
    return {"projectParent": "", "roots": {}, "aliases": {}, "codes": {}}


ROUTES = load_routes()
FORMAT = json.loads(Path(__file__).with_name("card-code-format.json").read_text(encoding="utf-8"))
DEFAULT_NUMBERING = FORMAT["defaults"]
PROJECT_MODES = ("hierarchical", "sequential", "hash")


def state_path(root):
    return Path(os.environ.get("AGENTDECK_STATE_DIR") or root / ".agentdeck/state")


def load_numbering(root, state_dir=None):
    candidates = dict.fromkeys([state_dir or state_path(root), root / ".agentdeck/state"])
    for state in candidates:
        try:
            policy = json.loads((state / "card-policy.json").read_text(encoding="utf-8-sig"))
            if isinstance(policy, dict):
                break
        except (OSError, ValueError):
            pass
    else:
        return DEFAULT_NUMBERING
    raw = policy.get("numbering")
    if not isinstance(raw, dict):
        return DEFAULT_NUMBERING

    def valid_prefix(value):
        return isinstance(value, str) and re.fullmatch(FORMAT["prefixPattern"], value, re.ASCII | re.I)

    prefix = raw.get("prefix")
    accepted = raw.get("acceptedPrefixes")
    mode = raw.get("defaultProjectMode")
    modes = raw.get("projectModes")
    inbox = raw.get("inboxStyle")
    zero = raw.get("allowInitZero")
    return {
        "prefix": prefix.lower() if valid_prefix(prefix) else DEFAULT_NUMBERING["prefix"],
        "acceptedPrefixes": [item.lower() for item in accepted if valid_prefix(item)]
            if isinstance(accepted, list) else DEFAULT_NUMBERING["acceptedPrefixes"],
        "defaultProjectMode": mode if mode in PROJECT_MODES else DEFAULT_NUMBERING["defaultProjectMode"],
        "projectModes": {key: value for key, value in modes.items() if value in PROJECT_MODES}
            if isinstance(modes, dict) else {},
        "inboxStyle": inbox if inbox in ("hash", "sequential") else DEFAULT_NUMBERING["inboxStyle"],
        "allowInitZero": zero if isinstance(zero, bool) else DEFAULT_NUMBERING["allowInitZero"],
    }


def code_pattern(numbering):
    prefixes = dict.fromkeys([numbering["prefix"], *numbering["acceptedPrefixes"]])
    return re.compile(r"(?:" + "|".join(map(re.escape, prefixes)) + ")-" + FORMAT["bodyPattern"], re.ASCII | re.I)


NUMBERED_CODE = re.compile(r"(?P<direction>[1-9]\d*(?:\.(?:0|[1-9]\d*))*)(?:[._-]?s0*(?P<step>[1-9]\d*))?\Z", re.ASCII | re.I)
DECK_LABELS = json.loads(Path(__file__).with_name("i18n.json").read_text(encoding="utf-8"))
PROJECT_FOLDERS = tuple(labels["projects"] for labels in DECK_LABELS.values())
ALTERNATE_CHINESE_INBOX = "Other Tasks"
INBOX_FOLDERS = (*[labels["inbox"] for labels in DECK_LABELS.values()], ALTERNATE_CHINESE_INBOX)
CARD_FOLDERS = (*PROJECT_FOLDERS, *INBOX_FOLDERS)


def resolve_deck_lang(root: Path, vault: Path) -> str:
    override = os.environ.get("AGENTDECK_LANG")
    if override in DECK_LABELS:
        return override
    state = Path(os.environ.get("AGENTDECK_STATE_DIR") or root / ".agentdeck/state")
    try:
        config = json.loads((state / "deck.config.json").read_text(encoding="utf-8"))
        if isinstance(config, dict) and config.get("lang") in ("en", "zh"):
            return config["lang"]
    except (FileNotFoundError, json.JSONDecodeError):
        pass
    for lang, labels in DECK_LABELS.items():
        if any((vault / labels[key]).exists() for key in ("dashboard", "projects", "inbox")):
            return lang
    return "zh"


def resolve_inbox_folder(vault: Path, lang: str) -> str:
    if lang == "zh" and (vault / ALTERNATE_CHINESE_INBOX).is_dir():
        return ALTERNATE_CHINESE_INBOX
    return DECK_LABELS[lang]["inbox"]


def is_inbox_card(card: Path, vault: Path) -> bool:
    return (card.parent.name.casefold() in {folder.casefold() for folder in INBOX_FOLDERS}
            and card.parent.parent.resolve() == vault.resolve())


LEGACY = re.compile(r"(?P<hour>\d{8})_(?P<title>.+)\.md\Z", re.I)
HEADER = re.compile(r"^\ufeff?---\r?\n(.*?)\r?\n---(?=\r?\n|$)", re.S)
ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
SCHEMA = """
CREATE TABLE IF NOT EXISTS card_identity (
    task_id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, project TEXT, parent_id TEXT
);
CREATE TABLE IF NOT EXISTS issued_code (code TEXT PRIMARY KEY, task_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS project_code (project TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS code_counter (sequence TEXT PRIMARY KEY, value INTEGER NOT NULL);
"""


def scalar(value):
    value = value.strip()
    if value.startswith(('"', '[')):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            if value.startswith("[") and value.endswith("]"):
                return [scalar(item) for item in value[1:-1].split(",") if item.strip()]
    if value.startswith("'") and value.endswith("'"):
        return value[1:-1].replace("''", "'")
    return value


def metadata(text):
    header = HEADER.match(text)
    if not header:
        return {}
    result = {}
    key = None
    for line in header[1].splitlines():
        if match := re.match(r"^([\w-]+):[ \t]*(.*)$", line):
            key, value = match.groups()
            result[key] = scalar(value)
        elif key and not result[key] and re.match(r"^\s*-\s+", line):
            result[key] = [scalar(line.lstrip()[2:])]
        elif key and isinstance(result[key], list) and re.match(r"^\s*-\s+", line):
            result[key].append(scalar(line.lstrip()[2:]))
        else:
            key = None
    return result


def values(data, key):
    value = data.get(key)
    if isinstance(value, list):
        return [item for item in value if isinstance(item, str) and item]
    return [value] if isinstance(value, str) and value else []


def card_files(root):
    for folder in CARD_FOLDERS:
        base = root / folder
        if base.is_symlink() or getattr(base, "is_junction", lambda: False)():
            raise ValueError(f"任务目录指向库外：{base}")
        for location, dirs, names in os.walk(base):
            directory = Path(location)
            dirs[:] = [name for name in dirs if not (directory / name).is_symlink()
                       and not getattr(directory / name, "is_junction", lambda: False)()]
            for name in names:
                path = directory / name
                if path.suffix.lower() == ".md" and not path.is_symlink():
                    yield path


def read_header(path):
    try:
        with path.open(encoding="utf-8") as file:
            return metadata(file.read(65536))
    except FileNotFoundError:
        return {}


def filename_code(path, pattern):
    prefix = path.stem.partition("_")[0]
    return prefix.lower() if pattern.fullmatch(prefix) else ""


def project_of(root, path):
    if not path.is_relative_to(root):
        return ""
    parts = path.relative_to(root).parts
    return ROUTES["aliases"].get(parts[1], parts[1]) if len(parts) > 2 and parts[0] in PROJECT_FOLDERS else ""


def registry_path(root):
    # Identity is scoped to the vault. Dispatchers with different runtime state share the same sequence.
    return root / ".agentdeck/state/card-codes.db"


@contextmanager
def registry(root, *, preview=False):
    path = registry_path(root)
    if not preview:
        path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(":memory:" if preview else path, timeout=30)
    try:
        if preview and path.is_file():
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as source:
                source.backup(db)
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()
    finally:
        db.close()


def remember(db, code, identity):
    row = db.execute("SELECT task_id FROM issued_code WHERE code = ?", (code,)).fetchone()
    if row and row[0] != identity:
        raise ValueError(f"重复的任务短号：{code} ({row[0]}, {identity})")
    db.execute("INSERT OR IGNORE INTO issued_code VALUES (?, ?)", (code, identity))


def sync_disk(db, root, numbering=None):
    pattern = code_pattern(numbering or load_numbering(root))
    imported = []
    for path in card_files(root):
        prefix = filename_code(path, pattern)
        data = read_header(path)
        if not data and not path.is_file():
            continue
        identity = data.get("task_id") or path.relative_to(root).as_posix()
        code = data.get("code") or prefix
        if not isinstance(code, str) or not pattern.fullmatch(code):
            continue
        for alias in {code, prefix, *values(data, "aliases")}:
            if isinstance(alias, str) and pattern.fullmatch(alias):
                remember(db, alias.lower(), identity)
        imported.append((path, data, identity, code))
    for path, data, identity, code in imported:
        parent = data.get("parent")
        parent_id = db.execute("SELECT task_id FROM issued_code WHERE code = ?", (str(parent).lower(),)).fetchone()
        db.execute("INSERT OR IGNORE INTO card_identity VALUES (?, ?, ?, ?)",
                   (identity, code.lower(), card_project(root, path, data) or None, parent_id[0] if parent_id else None))


def card_project(root, path, data):
    project = data.get("project", project_of(root, path))
    return project if isinstance(project, str) and project not in ("null", "~") else ""


def encode_hash(seed, length):
    number = int.from_bytes(hashlib.sha256(seed.encode("utf-8")).digest(), "big")
    chars = []
    for _ in range(length):
        number, index = divmod(number, len(ALPHABET))
        chars.append(ALPHABET[index])
    return "".join(chars)


def register_project_codes(db):
    codes = {}
    projects = {}
    for name, raw in ROUTES["codes"].items():
        project = ROUTES["aliases"].get(name, name)
        if not isinstance(raw, str) or not re.fullmatch(r"[a-z0-9]+", raw, re.ASCII | re.I):
            raise ValueError(f"Invalid configured project code for {project!r}: {raw!r}")
        code = raw.lower()
        if codes.get(code, project) != project or projects.get(project, code) != code:
            raise ValueError(f"Conflicting configured project code {code!r} for {project!r}.")
        codes[code] = project
        projects[project] = code
    for project, code in projects.items():
        existing = db.execute("SELECT project FROM project_code WHERE code = ?", (code,)).fetchone()
        if existing and existing[0] != project:
            raise ValueError(f"Configured project code {code!r} already belongs to {existing[0]!r}.")
        db.execute("INSERT INTO project_code VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET code=excluded.code",
                   (project, code))


def project_code(db, project):
    if existing := db.execute("SELECT code FROM project_code WHERE project = ?", (project,)).fetchone():
        return existing[0]
    for salt in range(10000):
        code = "p" + encode_hash(f"{project}:{salt}", 5)
        if db.execute("INSERT OR IGNORE INTO project_code VALUES (?, ?)", (project, code)).rowcount:
            return code
    raise ValueError(f"无法为项目分配代号：{project}")


def issued(db, identity):
    return [row[0] for row in db.execute(
        "SELECT code FROM issued_code WHERE task_id = ? ORDER BY code", (identity,)
    )]


def next_number(db, sequence, historical_codes, stems):
    stored = db.execute("SELECT value FROM code_counter WHERE sequence = ?", (sequence,)).fetchone()
    maximum = stored[0] if stored else 0
    for code in historical_codes:
        body = code.partition("-")[2]
        for stem in stems:
            if body.startswith(stem):
                suffix = body[len(stem):].partition(".")[0]
                if suffix.isascii() and suffix.isdecimal():
                    maximum = max(maximum, int(suffix))
    number = maximum + 1
    if number >= (1 << 63):
        raise ValueError("Card sequence exhausted.")
    db.execute("INSERT INTO code_counter VALUES (?, ?) ON CONFLICT(sequence) DO UPDATE SET value=excluded.value",
               (sequence, number))
    return number


def project_history(db, project, stem):
    return (row[0] for row in db.execute(
        "SELECT i.code FROM issued_code i LEFT JOIN card_identity c ON c.task_id = i.task_id "
        "WHERE c.project = ? OR i.code GLOB ?", (project, "*-" + stem + ".*")))


def project_number(db, project, stem, requested=None):
    codes = project_history(db, project, stem)
    sequence = "project:" + project
    if requested is None:
        return next_number(db, sequence, codes, [stem + "."])
    number = int(requested.partition(".")[0])
    if number >= (1 << 63) - 1:
        raise ValueError("Project card number exceeds the supported sequence range.")
    db.execute("INSERT INTO code_counter VALUES (?, ?) ON CONFLICT(sequence) "
               "DO UPDATE SET value=max(value,excluded.value)", (sequence, number))


def explicit_card_code(raw, stem, numbering):
    suffix = raw.removeprefix(".")
    for prefix in (numbering["prefix"], *numbering["acceptedPrefixes"], ""):
        form = (f"{prefix}-" if prefix else "") + stem + "."
        if raw.startswith(form):
            suffix = raw[len(form):]
            break
    if suffix == "0" and numbering["allowInitZero"]:
        return suffix
    if match := NUMBERED_CODE.fullmatch(suffix):
        return match["direction"] + ("." + match["step"] if match["step"] else "")
    raise ValueError("--code requires a numbered code matching the configured project prefix; .0 requires allowInitZero.")


def hashed_code(db, prefix, seed):
    for attempt in range(32768):
        short = encode_hash(f"{seed}:{attempt}", 4 if attempt < 256 else 5)
        if short.isalpha() or short.isdecimal():
            continue
        code = prefix + short
        if not db.execute("SELECT 1 FROM issued_code WHERE code = ?", (code,)).fetchone():
            return code
    raise ValueError("任务短号空间已用尽")


def is_hash_code(code):
    """Return True when a card code's trailing suffix is an unnumbered hash identifier."""
    body = code.partition("-")[2].lower()
    suffix = body.partition(".")[2] if "." in body else body
    return (
        len(suffix) >= 4
        and suffix.isalnum()
        and any(ch.isalpha() for ch in suffix)
        and any(ch.isdigit() for ch in suffix)
        and not NUMBERED_CODE.fullmatch(suffix)
    )


def reserve(db, identity, project="", *, parent_id=None, seed=None, explicit_code="", numbering=None):
    numbering = numbering or DEFAULT_NUMBERING
    register_project_codes(db)
    project = ROUTES["aliases"].get(project, project)
    prefix = numbering["prefix"] + "-"
    raw_explicit = explicit_code.strip().lower()
    requested = ""
    suffix = None
    if raw_explicit:
        if not project or parent_id:
            raise ValueError("--code requires a project and cannot be combined with a parent card.")
        stem = project_code(db, project)
        suffix = explicit_card_code(raw_explicit, stem, numbering)
        requested = prefix + stem + "." + suffix
    row = db.execute("SELECT code, project, parent_id FROM card_identity WHERE task_id = ?", (identity,)).fetchone()
    if row and requested and requested not in issued(db, identity):
        can_recode = is_hash_code(row[0]) and (not row[1] or row[1] == project)
        if not can_recode:
            raise ValueError(f"任务已有短号 {row[0]}，不能改为 {requested}。")
    if requested and row and row[0] == requested:
        parent = db.execute("SELECT code FROM card_identity WHERE task_id = ?", (parent_id,)).fetchone() if parent_id else None
        return {"code": row[0], "aliases": [alias for alias in issued(db, identity) if alias != row[0]],
                "parent": parent[0] if parent else None}
    if requested:
        remember(db, requested, identity)
    row = db.execute("SELECT code, project, parent_id FROM card_identity WHERE task_id = ?", (identity,)).fetchone()
    parent_id = parent_id or (row[2] if row else None)
    if row and not row[2] and parent_id:
        # A card imported from disk can have been scanned before its parent.
        db.execute("UPDATE card_identity SET parent_id = ? WHERE task_id = ?", (parent_id, identity))
    parent = db.execute("SELECT code, project FROM card_identity WHERE task_id = ?", (parent_id,)).fetchone() if parent_id else None
    if parent_id and not parent:
        raise ValueError(f"父任务尚无短号：{parent_id}。请先迁移或生成父卡。")
    if parent and not project:
        project = parent[1] or ""
    mode = numbering["projectModes"].get(project, numbering["defaultProjectMode"])
    if requested:
        code = requested
        project_number(db, project, stem, suffix)
    elif row and (parent_id or row[1] or not project):
        code = row[0]
    elif parent and (not project or mode == "hierarchical"):
        stem = parent[0].partition("-")[2]
        stems = [code.partition("-")[2] + "." for code in issued(db, parent_id)]
        children = (row[0] for row in db.execute("SELECT code FROM issued_code WHERE code LIKE '%.%'"))
        number = next_number(db, "child:" + parent_id, children, stems)
        code = f"{prefix}{stem}.{number}"
    elif project:
        stem = project_code(db, project)
        if mode == "hash":
            code = hashed_code(db, f"{prefix}{stem}.", seed or identity)
        else:
            code = f"{prefix}{stem}.{project_number(db, project, stem)}"
    elif numbering["inboxStyle"] == "sequential":
        history = (row[0] for row in db.execute("SELECT code FROM issued_code WHERE code NOT LIKE '%.%'"))
        code = prefix + str(next_number(db, "inbox", history, [""]))
    else:
        code = hashed_code(db, prefix, seed or identity)
    remember(db, code, identity)
    db.execute("INSERT INTO card_identity VALUES (?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE "
               "SET code=excluded.code, project=COALESCE(excluded.project,card_identity.project), parent_id=excluded.parent_id",
               (identity, code, project or None, parent_id))
    return {"code": code, "aliases": [alias for alias in issued(db, identity) if alias != code],
            "parent": parent[0] if parent else None}


def lookup(root, reference, *, state_dir=None, numbering=None):
    ref = reference.replace("\\", "/")
    root = root.resolve()
    ref_path = Path(ref)
    if ref_path.is_absolute():
        if not ref_path.resolve().is_relative_to(root):
            return None
        ref = ref_path.resolve().relative_to(root).as_posix()
    scoped = "/" in ref
    pattern = code_pattern(numbering or load_numbering(root, state_dir))
    short = bool(pattern.fullmatch(ref))
    identity = None
    database = registry_path(root)
    lineage = {}
    if database.is_file():
        with closing(sqlite3.connect(Path(str(database).removeprefix("\\\\?\\")).as_uri() + "?mode=ro", uri=True, timeout=30)) as db:
            if db.execute("SELECT 1 FROM sqlite_master WHERE name='issued_code'").fetchone():
                row = db.execute("SELECT task_id FROM issued_code WHERE code = ?", (ref.lower(),)).fetchone()
                identity = row[0] if row else None
                lineage = dict(db.execute("SELECT task_id, parent_id FROM card_identity"))
    matches = []
    parents = {}
    card_codes = {}
    for card in card_files(root):
        relative = card.relative_to(root).as_posix()
        data = read_header(card)
        code = data.get("code") or filename_code(card, pattern)
        task_id = data.get("task_id") or relative
        parent_ref = data.get("parent")
        if isinstance(parent_ref, str) and parent_ref:
            parents[task_id] = parent_ref.casefold()
        identifiers = [task_id, code, filename_code(card, pattern), *values(data, "aliases")]
        card_codes.update((item.casefold(), task_id) for item in identifiers if isinstance(item, str) and item)
        prior_paths = [*values(data, "legacy_path"), *values(data, "legacy_paths"), *values(data, "initial_card")]
        if scoped:
            choices = [relative, *prior_paths]
        else:
            choices = [*identifiers, card.name, *values(data, "legacy_name"), *(Path(p).name for p in prior_paths)]
        if (ref.casefold() in {p.replace("\\", "/").casefold() for p in choices if isinstance(p, str) and p}
                or (not short and not ref.lower().endswith(".md")
                    and ref.casefold() in {p.removesuffix(".md").casefold() for p in choices if isinstance(p, str)})
                or (not scoped and identity and identity == data.get("task_id"))):
            matches.append((task_id, {"path": str(card), "task_id": data.get("task_id"), "code": code,
                                      "project": card_project(root, card, data)}))
    if len(matches) > 1:
        raise ValueError(f"任务引用不唯一：{reference}")
    if not matches:
        return None
    task_id, result = matches[0]
    depth = 1
    seen = {task_id}
    current = task_id
    while parent := (lineage.get(current) or card_codes.get(parents.get(current))):
        if parent in seen:
            raise ValueError(f"Cyclic card lineage for {reference!r}.")
        seen.add(parent)
        depth += 1
        current = parent
    if depth == 1 and task_id not in lineage and task_id not in parents and result["code"]:
        # Filename-only legacy cards have no recorded lineage.
        parts = result["code"].split(".")
        depth = max(1, len(parts) - 1 if result["project"] else len(parts))
    return {**result, "depth": depth}


def main():
    global ROUTES

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["reserve", "lookup"])
    parser.add_argument("root", type=Path)
    parser.add_argument("value")
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--project", default="")
    parser.add_argument("--parent-id")
    parser.add_argument("--code", default="", help="Project .0 or a numbered code for a configured project prefix")
    args = parser.parse_args()
    root = args.root.resolve()
    state = args.state_dir or state_path(root)
    ROUTES = load_routes(root, state)
    numbering = load_numbering(root, state)
    if args.operation == "lookup":
        result = lookup(root, args.value, state_dir=state, numbering=numbering)
    else:
        with registry(root) as db:
            sync_disk(db, root, numbering)
            result = reserve(db, args.value, args.project, parent_id=args.parent_id, explicit_code=args.code, numbering=numbering)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
