"""Read-only audit by default. Explicit repairs only affect damaged lookup hints."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3

import card_codes as cc
import archive_index


def rows(path, queries):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise ValueError("quick_check failed")
        return {key: list(db.execute(sql)) for key, sql in queries.items()}


def audit(root, verify_history=False, state=None, *, project=None, task=None, kind=None):
    root = Path(root).resolve()
    state = Path(state).resolve() if state else root / ".agentdeck/state"
    warnings, evidence, refs, cards = [], [], {}, {}
    counts = Counter()
    def flag(kind, identity, *detail):
        warnings.append([kind, identity, *detail])

    def read(name, path, queries):
        try:
            return rows(path, queries)
        except (sqlite3.Error, ValueError) as exc:
            flag("unavailable", name, str(exc))
            return {}

    pattern = cc.code_pattern(cc.load_numbering(root, state))
    for path in cc.card_files(root):
        data = cc.read_header(path)
        rel = path.relative_to(root).as_posix()
        identity = data.get("task_id")
        if not identity:
            if data.get("code"):
                flag("legacy_without_id", rel)
            continue
        if identity in cards:
            flag("duplicate_id", identity, rel)
        data["project"] = cc.card_project(root, path, data)
        cards[identity] = data
        for key in (identity, data.get("code"), rel, path.stem, rel[:-3], *cc.values(data, "aliases"),
                    *cc.values(data, "initial_card"), *cc.values(data, "legacy_paths"), *cc.values(data, "legacy_path")):
            if key and refs.setdefault(key.casefold(), identity) != identity:
                flag("ambiguous_reference", identity, key)
        data["_file"] = path
    counts["cards"] = len(cards)
    registry = read("ledger", cc.registry_path(root), {
        "identities":"SELECT task_id,code,parent_id,project FROM card_identity",
        "codes":"SELECT code,task_id FROM issued_code"})
    if registry:
        with closing(sqlite3.connect(cc.registry_path(root).as_uri()+"?mode=ro", uri=True)) as db:
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lookup_hint'").fetchone():
                for rel, stamp, payload, digest in db.execute("SELECT path, stamp, data, digest FROM lookup_hint"):
                    if not cc.valid_hint(rel, stamp, payload, digest):
                        flag("invalid_hint", refs.get(rel.casefold(), rel), rel)
    issued = dict(registry.get("codes", []))
    for code, identity in issued.items():
        if code in refs and refs[code] != identity:
            flag("code_conflict", identity, code)
        refs.setdefault(code, identity)
    target = refs.get(task.casefold(), task) if task else None
    def selected(key):
        return (not project or cards.get(key, {}).get("project") == project) and (not task or key == target)
    focus = [key for key in cards if selected(key)]
    counts["selected_cards"] = len(focus)
    if verify_history:
        for key in focus:
            verify(root, cards[key]["_file"], key, counts, flag)
    parents = {}
    for key, card in cards.items():
        if ref := card.get("parent"):
            parent = refs.get(cc.parent_key(ref))
            if parent not in cards:
                flag("missing_parent", key, ref)
            else:
                parents[key] = parent
                if cards[parent].get("project") != card.get("project"):
                    flag("project_boundary", key, parent)
        if registry:
            for code in [card.get("code"), *cc.values(card,"aliases")]:
                if code and pattern.fullmatch(code) and code.casefold() not in issued:
                    flag("unregistered_reference", key, code)
    for key in parents:
        seen = set()
        node = key
        while node in parents:
            if node in seen:
                flag("parent_cycle", key)
                break
            seen.add(node)
            node = parents[node]
    for key, code, parent, recorded_project in registry.get("identities", []):
        if key not in cards:
            evidence.append(["ledger_only", key, code])
        elif (code, parent, recorded_project or "") != (cards[key].get("code"), parents.get(key), cards[key].get("project") or ""):
            evidence.append(["ledger_difference", key, code, parent, recorded_project,
                             cards[key].get("code"), parents.get(key), cards[key].get("project")])
    runtime = read("runtime", state/"agentdeck.db", {
        "tasks":"SELECT id,status,parent_id,mirror_path,worker_pid,agent_pid FROM tasks",
        "runs":"SELECT task_id,status FROM task_runs",
        "commands":"SELECT task_id,status,id FROM staged_commands WHERE status IN ('staged','submitted','running')",
        "leases":"SELECT task_id,card_ref,expires_at,id FROM claims",
        "foreign":"PRAGMA foreign_key_check"})
    for item in runtime.get("foreign", []):
        flag("foreign_key", *item)
    contract = json.loads((Path(__file__).resolve().parents[3]/"status-contract.json").read_text(encoding="utf8"))
    terminal = set(contract["task"]["persistedTerminal"])
    live = {"running","queued","async","starting"}
    hubs = {key for key, c in cards.items() if c.get("ad_type") in ("project_hub","sub_hub")}
    done = {key for key,c in cards.items() if key not in hubs and c.get("status") in terminal}
    runs = defaultdict(Counter)
    for key, status in runtime.get("runs", []):
        runs[key][status] += 1
    tasks = runtime.get("tasks", [])
    done.update(key for key,status,*_ in tasks if status in terminal)
    for key,status,parent,path,wp,ap in tasks:
        if key in hubs or (path and refs.get(path.replace("\\","/").casefold()) in hubs):
            hubs.add(key)
            evidence.append(["coordinator_row", key, status, runs[key]])
    for key,status,parent,path,wp,ap in tasks:
        if status in live and (key in hubs or key in done or (parent in done and parent not in hubs)):
            flag("residual_execution", key, status, parent, runs[key], wp, ap)
        if path and key in cards and refs.get(path.replace("\\","/").casefold()) != key:
            flag("mirror_mismatch", key, path)
        if key in cards and key not in hubs and status in terminal and cards[key].get("status") in ("open","in_progress","async"):
            flag("terminal_row_active_card", key, status)
    for key, states in runs.items():
        if (key in hubs or key in done) and live.intersection(states):
            flag("residual_run", key, states)
    for key, status, cmd in runtime.get("commands", []):
        if key in done or key in hubs:
            flag("residual_command", key, status, cmd)
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")
    for key, ref, expiry, lease in runtime.get("leases", []):
        identity = key or refs.get((ref or "").casefold())
        if expiry <= now:
            counts["expired_leases"] += 1
        elif identity in done or identity in hubs:
            flag("residual_claim", identity, lease)
        elif identity and cards.get(identity,{}).get("status") in ("open","todo","pending"):
            flag("promotion_pending", identity, lease)
    for key in done | hubs:
        c = cards.get(key,{})
        if c.get("external_ref") and not c.get("external_result"):
            flag("unconfirmed_external", key, c.get("external_state"))
    if task or project or kind:
        def include(row):
            return row[0] == "unavailable" or (selected(row[1]) and (not kind or row[0] == kind))
        warnings = list(filter(include, warnings))
        evidence = list(filter(include, evidence))
        if (task or project) and not focus and not evidence and not warnings:
            flag("unknown_scope", task or project)
    counts.update(row[0] for row in evidence + warnings)
    manual = {"project_boundary", "residual_execution", "residual_command", "unconfirmed_external",
              "residual_run", "terminal_row_active_card", "mirror_mismatch", "unlinked_volume"}
    active = {row[1] for row in warnings if row[0] == "residual_execution"}
    groups = {"compatible": [], "manual": [], "fault": [], "repairable": []}
    for row in evidence:
        uncertain = row[0] == "ledger_only" or (row[0] == "ledger_difference" and
                    (row[2] != row[5] or (row[4] or "") != (row[7] or "") or row[3] is not None)) or (row[0] == "coordinator_row" and row[1] in active)
        groups["manual" if uncertain else "compatible"].append(row[:2])
    for row in warnings:
        group = "repairable" if row[0] == "invalid_hint" else "manual" if row[0] in manual else "fault"
        groups[group].append(row[:2])
    return dict(counts=counts, review=warnings, historical=evidence, classification=groups)


def verify(root, path, identity, counts, flag):
    raw = cc.native_file_path(path).read_text(encoding="utf8")
    index = re.search(r"(?ms)^<!-- ad:archive -->\n(.*?)^<!-- /ad:archive -->", raw)
    if "<!-- ad:archive -->" in raw and not index:
        flag("broken_archive_index",identity)
    if not re.fullmatch(r"[\w-]{1,128}", identity):
        if index:
            flag("bad_archive_identity",identity)
        return
    base = cc.native_file_path(root / ".agentdeck/raw/by-id" / identity / "history")
    if base.resolve() != base:
        flag("bad_archive_path",identity)
        return
    body = index[1] if index else ""
    pages = archive_index.PAGE.findall(body)
    try:
        body = archive_index.expand(body, base)
        counts["verified_pages"] += len(pages)
    except (OSError, ValueError) as exc:
        flag("bad_archive_page", identity, str(exc))
        return
    links = archive_index.VOLUME.findall(body)
    if index and (len(links) != body.count(".md>") or not links):
        flag("broken_archive_index",identity)
    if len(set(links)) != len(links):
        flag("duplicate_volume_link",identity)
    for digest in sorted(set(links)):
        target = cc.native_file_path(base / (digest+".md"))
        try:
            if (target.resolve() != target
                    or hashlib.sha256(target.read_bytes()).hexdigest() != digest):
                raise ValueError()
            counts["verified_volumes"] += 1
        except (OSError,ValueError):
            flag("bad_volume",identity,digest)
    if base.is_dir():
        for digest in sorted({p.stem for p in base.glob("*.md")} - set(links) - {key+".index" for key in pages}):
            flag("unlinked_volume", identity, digest)


def repair_hint(root, path, backup=None, restore=False):
    """Remove one checksum-invalid cache entry. Missing hints always trigger real header reads."""
    ledger = cc.registry_path(Path(root).resolve())
    mode = "rw" if backup else "ro"
    with closing(sqlite3.connect(ledger.as_uri()+"?mode="+mode, uri=True)) as db:
        db.execute("BEGIN IMMEDIATE" if backup else "BEGIN")
        row = db.execute("SELECT path,stamp,data,digest FROM lookup_hint WHERE path=?", (path,)).fetchone()
        if restore:
            saved = json.loads(Path(backup).read_text(encoding="utf8"))
            original = tuple(saved["row"])
            if saved["ledger"] != str(ledger) or original[0] != path or cc.valid_hint(*original):
                raise ValueError("Wrong backup or scope")
            if row == original:
                return "unchanged"
            if row is not None:
                raise ValueError("Hint changed since backup")
            db.execute("INSERT INTO lookup_hint(path,stamp,data,digest) VALUES(?,?,?,?)", original)
            db.commit()
            return "restored"
        if not row or cc.valid_hint(*row):
            return "unchanged"
        if not backup:
            return "would invalidate"
        with Path(backup).open("x", encoding="utf8") as file:
            json.dump({"ledger": str(ledger), "row": row}, file)
            file.flush()
            os.fsync(file.fileno())
        db.execute("DELETE FROM lookup_hint WHERE path=?", (path,))
        db.commit()
        return "invalidated"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root",type=Path)
    parser.add_argument("--state-dir",type=Path)
    parser.add_argument("--history",action="store_true")
    parser.add_argument("--project")
    parser.add_argument("--task")
    parser.add_argument("--kind")
    parser.add_argument("--hint", help="Exact ledger path to preview one damaged hint")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--invalidate-with-backup", type=Path)
    action.add_argument("--restore-from", type=Path)
    args=parser.parse_args()
    if args.hint or args.invalidate_with_backup or args.restore_from:
        if not args.hint or any((args.state_dir,args.task,args.project,args.kind,args.history)):
            parser.error("Use --hint with an exact path and no audit filters")
        print(json.dumps({"result": repair_hint(args.root, args.hint,
                         args.invalidate_with_backup or args.restore_from, bool(args.restore_from))}))
        raise SystemExit(0)
    result=audit(args.root,args.history,args.state_dir,project=args.project,task=args.task,kind=args.kind)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    raise SystemExit(int(bool(result["review"])))

