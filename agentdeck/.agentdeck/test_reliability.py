"""Offline registry and recovery tests. No live vault data is used."""
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import agent_dispatch as dispatch
import card_codes as cc
import deck_health


class ReliabilityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        sample = Path(__file__).parent / "core/test/fixtures/identity-cards.json"
        self.sample = json.loads(sample.read_text(encoding="utf8"))
        folder = self.root / "Projects/Demo"
        folder.mkdir(parents=True)
        self.item = folder / "ad-demo.7_Item.md"
        self.item.write_bytes(self.sample["body"].encode())
        self.hub = folder / "ad-demo.1_Group.md"
        self.hub.write_bytes(b"---\ncode: ad-demo.1\ntask_id: group\nad_type: sub_hub\nproject: Demo\n---\n")
        self.sync()

    def sync(self):
        with cc.registry(self.root) as db:
            cc.sync_disk(db,self.root)

    def check_refs(self):
        for ref in self.sample["refs"]:
            record = cc.lookup(self.root,ref)
            self.assertEqual(record,dict(path=str(self.item),task_id="rec-7",code="ad-demo.7",project="Demo",depth=2))

    def test_shared_references_and_missing_or_damaged_hints(self):
        self.check_refs()
        with cc.registry(self.root) as db:
            db.execute("UPDATE lookup_hint SET data='{}'")
        self.check_refs()
        with cc.registry(self.root) as db:
            db.execute("DROP TABLE lookup_hint")
        self.check_refs()
        self.sync()
        self.sync()
        self.check_refs()

    def test_restored_timestamp_and_new_duplicate(self):
        stamp = self.item.stat()
        self.item.write_bytes(self.item.read_bytes().replace(b"rec-7",b"rec-8"))
        os.utime(self.item,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
        self.assertIsNone(cc.lookup(self.root,"rec-7"))
        self.assertEqual(cc.lookup(self.root,"rec-8")["code"], "ad-demo.7")
        self.item.with_name("copy.md").write_bytes(self.item.read_bytes())
        with self.assertRaises(ValueError):
            cc.lookup(self.root,"ad-demo.7")

    def test_lost_and_corrupt_ledger_never_erasures(self):
        ledger = cc.registry_path(self.root)
        saved = ledger.read_bytes()
        ledger.unlink()
        self.check_refs()
        self.sync()
        self.check_refs()
        ledger.write_bytes(b"bad")
        with self.assertRaises(sqlite3.DatabaseError):
            self.sync()
        self.assertEqual(ledger.read_bytes(), b"bad")
        ledger.write_bytes(saved)
        self.check_refs()
        self.assertEqual(self.item.read_bytes(),self.sample["body"].encode())

    def test_changed_text_and_interrupted_replace(self):
        old = self.item.read_bytes()
        manual = old + b"Manual edits\n"
        self.item.write_bytes(manual)
        with self.assertRaisesRegex(ValueError,"changed"):
            dispatch.atomic_write(self.item,"overwrite",expected=old)
        with patch.object(dispatch.os,"replace",side_effect=OSError("full")):
            with self.assertRaises(OSError):
                dispatch.atomic_write(self.item,"overwrite",expected=manual)
        self.assertEqual(self.item.read_bytes(),manual)
        self.assertFalse(list(self.item.parent.glob(".ad-*")))

    def test_rollbacks_and_cycles(self):
        with self.assertRaises(RuntimeError):
            with cc.registry(self.root) as db:
                cc.remember(db,"ad-demo.99","aborted")
                raise RuntimeError()
        with cc.registry(self.root,preview=True) as db:
            self.assertFalse(cc.issued(db,"aborted"))
        self.hub.write_bytes(self.hub.read_bytes().replace(b"project: Demo",b"project: Demo\nparent: ad-demo.7"))
        with self.assertRaisesRegex(ValueError,"Cyclic"):
            cc.lookup(self.root,"rec-7")
        report = deck_health.audit(self.root)
        self.assertEqual(report["counts"]["parent_cycle"],2)
        self.assertEqual(report["counts"]["unavailable"],1)
        self.assertFalse((self.root/".agentdeck/state/agentdeck.db").exists())


    def test_unlinked_volume_is_detected_without_deletion(self):
        import hashlib
        folder = self.root/".agentdeck/raw/by-id/rec-7/history"
        folder.mkdir(parents=True)
        target = folder / (hashlib.sha256(b"evidence").hexdigest()+".md")
        dispatch.atomic_write(target,b"evidence")
        self.assertEqual(deck_health.audit(self.root,True)["counts"]["unlinked_volume"],1)
        self.assertEqual(dispatch.native_file_path(target).read_bytes(),b"evidence")
