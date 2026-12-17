from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent / "core/src/core"))
import archive_index as ai
import card_codes as cc
import deck_health as health


class ArchiveTests(unittest.TestCase):
    def test_inline_and_paged_replay(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            links = [f"> - [History](<{base.as_uri()}/{i:064x}.md>)\n<!-- ad:handoff:{i:x}:ab -->" for i in range(203)]
            index = "\n".join(links)
            def write(p, body):
                p.write_bytes(body.encode())
            paged = ai.paginate(index, base, "History", write)
            self.assertEqual(len(ai.PAGE.findall(paged)), 2)
            self.assertEqual(ai.paginate(paged, base, "History", write), paged)
            expanded = ai.expand(paged, base)
            self.assertEqual(expanded, index)
            for i in range(203):
                self.assertEqual(expanded.count(f"<!-- ad:handoff:{i:x}:ab -->"), 1)
            next(base.glob("*.index.md")).write_bytes(b"changed")
            with self.assertRaises(ValueError):
                ai.expand(paged, base)

    def test_long_header_and_cold_collision(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            folder = root / "Projects"
            folder.mkdir()
            for i in range(2):
                f = folder / f"{i}.md"
                f.write_text("---\ntitle: " + "x"*70000 + f"\ntask_id: id{i}\ncode: ad-a.1\n---\n")
                self.assertEqual(cc.read_header(f)["task_id"], f"id{i}")
            with self.assertRaises(ValueError):
                with cc.registry(root) as db:
                    cc.sync_disk(db, root)
            with cc.registry(root) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM issued_code").fetchone()[0], 0)

    def test_cache_backup_and_concurrent_rebuild(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            card = root / "Projects" / "sample.md"
            card.parent.mkdir()
            card.write_text("---\ntask_id: s\ncode: ad-a.1\n---\n")
            path, backup = "Projects/sample.md", root / "backup.json"
            with cc.registry(root) as db:
                cc.sync_disk(db, root)
                db.execute("UPDATE lookup_hint SET data='damaged'")
            self.assertEqual(health.repair_hint(root,path), "would invalidate")
            self.assertEqual(health.repair_hint(root,path,backup), "invalidated")
            self.assertEqual(health.repair_hint(root,path,backup), "unchanged")
            self.assertEqual(cc.lookup(root,"ad-a.1")["task_id"], "s")
            self.assertEqual(health.repair_hint(root,path,backup,True), "restored")
            self.assertEqual(health.repair_hint(root,path,backup,True), "unchanged")
            with cc.registry(root) as db:
                cc.sync_disk(db, root)
            with self.assertRaises(ValueError):
                health.repair_hint(root,path,backup,True)
            self.assertEqual(health.repair_hint(root,path), "unchanged")
