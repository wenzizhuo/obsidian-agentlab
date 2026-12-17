"""Regression tests using real local processes in an isolated AgentDeck."""

import datetime as dt
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import agent_dispatch as dispatch


THIS_FILE = Path(__file__).resolve()
OVERVIEW = "<!-- AGENTDECK_TASKS_START -->\n<!-- AGENTDECK_TASKS_END -->\n"
AGENT_ENV = dict.fromkeys((
    "AGENTDECK_AGENT", "AGENTDECK_OBSIDIAN_DIR", "AGENTDECK_STATE_DIR", "AGENTDECK_LANG", "CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE",
    "DSH_HOME", "DSH_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID",
), "")


def run_in_test_hub(root, arguments):
    """Keep the production CLI and command assembly, replacing only the agent executable."""
    root = Path(root)
    lang = dispatch.card_codes.resolve_deck_lang(root, root)
    labels = dispatch.DECK_LABELS[lang]
    command = dispatch.agent_command

    def stub_command(*args):
        return [sys.executable, "-B", str(THIS_FILE), "_stub", *command(*args)[1:]]

    with patch.object(dispatch.card_codes, "ROUTES", {"codes": {"Example Project": "ex", "信号与系统实验": "sig"}, "aliases": {}}), patch.multiple(
        dispatch, HUB_ROOT=root, META_DIR=root / ".agentdeck", RAW_ROOT=root / ".agentdeck/raw",
        PROJECTS_ROOT=root / labels["projects"], OTHER_TASKS_ROOT=root / dispatch.card_codes.resolve_inbox_folder(root, lang), LABELS=labels,
        ROUTING={"projectParent": str(root / "业务仓"), "roots": {"信号与系统实验": str(root / "课程实验")}, "aliases": {"EX": "Example Project"}},
        resolve_cli=lambda agent: agent, agent_command=stub_command, check_git_context=lambda cwd: (False, ""),
    ):
        sys.argv = [str(THIS_FILE), *arguments]
        return dispatch.main()


def agent_stub(arguments):
    if "--mode" in arguments:
        assert "--print=" in arguments and not any(arg.startswith("-p=") for arg in arguments)
        assert arguments[arguments.index("--input-format") + 1] == "stream-json"
        assert arguments[arguments.index("--output-format") + 1] == "stream-json"
        request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        assert request["event"] == "user"
        prompt = request["message"]["content"]
        sid = arguments[arguments.index("--conversation") + 1] if "--conversation" in arguments else "agy-session"
        init = {"model": "claude-opus-5-5-high"} if "--effort" in arguments else {}
        print(json.dumps({"event": "init", "init": init}), flush=True)
        print(json.dumps({"event": "result", "result": {
            "status": "ERROR" if prompt.endswith("fail envelope") else "SUCCESS",
            "conversation_id": sid,
            "response": prompt.splitlines()[-1],
        }}), flush=True)
        if prompt.endswith("long stdin fixture"):
            Path("agy-received.txt").write_bytes(prompt.encode("utf-8"))
        return 0
    prompt = sys.stdin.read().splitlines()[-1]
    claude = arguments[0] == "-p"
    resume = "--resume" if claude else "resume"
    sid = arguments[arguments.index(resume) + 1] if resume in arguments else "stub-session"
    start = {"type": "system", "subtype": "init", "session_id": sid} if claude else {
        "type": "thread.started", "thread_id": sid,
    }
    print(json.dumps(start), flush=True)
    print("stub diagnostics", file=sys.stderr, flush=True)
    if prompt == "wait for release":
        while not Path("release").exists():
            time.sleep(0.03)
    elif prompt == "spawn and wait":
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(40)"],
                                 creationflags=dispatch.CREATE_NO_WINDOW)
        Path("child-pid").write_text(str(child.pid), encoding="utf-8")
        child.wait()
    elif prompt == "write deliverable":
        Path("交付.md").write_text("已交付", encoding="utf-8")
        print(json.dumps({"type": "item.completed", "item": {"type": "file_change", "status": "completed",
            "changes": [{"kind": "add", "path": "交付.md"}]}}), flush=True)
    elif prompt == "fail":
        return 7
    if claude:
        print(json.dumps({"type": "result", "result": "stub reply", "session_id": sid}), flush=True)
    else:
        reply = "[PARTIAL | IMPLEMENTATION]\n**FACT**\nThe attached run finished one step." if prompt == "receipt fixture" else "stub reply"
        Path(arguments[arguments.index("-o") + 1]).write_text(reply, encoding="utf-8")
        print(json.dumps({"type": "turn.completed", "usage": {}}), flush=True)
    return 0


class DispatchTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {**AGENT_ENV,
            "AGENTDECK_AGENTS_CONFIG": str(Path(__file__).resolve().parent / "state" / "agents.example.yaml")}))
        temporary = tempfile.TemporaryDirectory(prefix="ad-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.enterContext(patch.object(dispatch, "META_DIR", self.root / ".agentdeck"))
        self.overview = self.root / "任务总览.md"
        self.task = self.new_task("修复测试")
        self.summary = self.task

    def test_readable_checkpoint_and_poll_deduplication(self):
        self.task_cli("handoff", "--status", "in_progress", "--log", "Audit", "--done", "找到三处重复。")
        self.assertIn("找到三处重复", self.task.read_text(encoding="utf8"))
        event = self.root/"event.json"
        event.write_text(json.dumps(dict(id="fix",topic="去重",summary="已按编号合并三条记录。",
                                        resume=dict(phase="delivery",failed="timeout"))),encoding="utf8")
        self.task_cli("handoff","--handoff-file",str(event))
        self.task_cli("handoff","--status","completed")
        self.task_cli("handoff","--status","in_progress")
        for seq in (1,2):
            event.write_text(json.dumps(dict(ref="example",sequence=seq,state="polling")),encoding="utf8")
            self.task_cli("handoff","--external-event",str(event))
        summary,history = dispatch.split_card(self.task.read_text(encoding="utf8"))
        self.assertIn("**去重** · 已按编号合并三条记录。",history)
        self.assertNotIn("交接前记录",history)
        self.assertNotIn("推进状态为",history)
        self.assertEqual(history.count("正在查询进度"),1)
        self.assertEqual(str(dispatch.fields(self.task)["external_sequence"]),"2")
        self.assertNotIn("delivery",dispatch.read_checkpoint(summary,"resume"))
        self.assertIn("timeout",dispatch.read_checkpoint(summary,"resume"))

    def test_external_second_submission_does_not_inherit_terminal_result(self):
        self.task_cli("handoff", "--status", "in_progress")
        e = self.root/"event.json"
        def event(job,state,seq):
            e.write_text(json.dumps(dict(ref=job,state=state,sequence=seq)),encoding="utf8")
            self.task_cli("handoff","--external-event",str(e))
        event("first","completed",1)
        self.task_cli("handoff","--status","in_progress")
        self.task_cli("handoff","--external-state","queued")
        self.assertFalse(dispatch.fields(self.task).get("external_result"))
        event("second","running",1)
        self.assertEqual(dispatch.fields(self.task)["external_ref"],"second")
        event("second","completed",2)
        self.task_cli("handoff","--status","in_progress")
        e.write_text(json.dumps(dict(ref="first",state="running",sequence=3)),encoding="utf8")
        r = subprocess.run(self.command("handoff","--task-dir",str(self.task),"--external-event",str(e)),
                           capture_output=True,encoding="utf8",creationflags=dispatch.CREATE_NO_WINDOW)
        self.assertNotEqual(r.returncode,0)
        self.assertIn("Stale",r.stderr)

    def test_child_manual_annotation_retained_on_refresh(self):
        block = "<!-- ad:sub:c -->\n\nold\n\n<!-- /ad:sub:c -->"
        history = dispatch.prepend_history("", "## 2026-12-13 00:00:00\n\n### Subagent 1\n\n" + block)
        annotated = history.replace("old","user annotation")
        updated = dispatch.update_subagent_by_id(annotated,"c","mock",block.replace("old","new receipt"))
        self.assertIn("user annotation",updated)
        self.assertIn("new receipt",updated)

    def test_child_seal_respects_manual_edits(self):
        entry = dispatch.prepend_history("", "## 2026-12-13 00:00:00\n\n- Work")
        for original, valid in [(entry,True),(entry.replace("Work","Manual"),False)]:
            edited = original.rstrip()+"\n\n### Subagent 1\n\nReply\n"
            text = dispatch.reseal_child_update(original,edited)
            if valid:
                self.assertTrue(text.rstrip().endswith("-->"))
                self.assertIn(dispatch.checksum(text.split("<!-- ad:sealed:")[0].rstrip()),text)
            else:
                self.assertEqual(edited,text)

    def test_run_request_id(self):
        first = self.run_agent("inspect", "--request-id", "one")
        retry = self.run_agent("inspect", "--request-id", "one")
        self.assertTrue(retry["deduplicated"])
        self.assertEqual(retry["run_id"], first["run_id"])
        self.assertEqual(len(list((self.root / ".agentdeck/raw").rglob("*.run.json"))), 1)

    def test_external_observer(self):
        self.task_cli("handoff", "--status", "in_progress", "--log", "Prepare job")
        event = self.root / "event.json"
        def observe(seq, state, code=0):
            event.write_text(json.dumps(dict(ref="job-1", sequence=seq, state=state, summary="batch")), encoding="utf8")
            self.task_cli("handoff", "--external-event", str(event), returncode=code)
        for i, phase in enumerate(["queued", "running", "polling", "waiting", "completed"], 1):
            observe(i, phase)
            fm_state = dispatch.fields(self.task)
            self.assertEqual(fm_state["status"], "in_progress")
            self.assertEqual(fm_state["async"], "true")
            saved = self.task.read_bytes()
            observe(i, phase)
            self.assertEqual(saved, self.task.read_bytes())
        self.assertEqual(dispatch.fields(self.task)["external_result"], "completed")
        self.task_cli("handoff", "--status", "in_progress", "--log", "Analyze")
        self.assertEqual(dispatch.fields(self.task)["status"], "in_progress")
        event.write_text(json.dumps(dict(ref="job-1", sequence=2, state="running")), encoding="utf8")
        result = subprocess.run(self.command("handoff", "--task-dir", str(self.task), "--external-event",str(event)),
                                capture_output=True, text=True, encoding="utf8", timeout=15, creationflags=dispatch.CREATE_NO_WINDOW)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Stale", result.stderr)

    def test_fixed_local_service_template(self):
        args = dispatch.build_parser().parse_args(["run","--task-dir",str(self.task),"--agent","codex",
                                                   "--tier","fast","--service-tier","flex","--reasoning-effort","high"])
        reg = dispatch.agent_registry()
        direct = reg["codex"]["dispatch"]
        for mode in ["run","resume"]:
            direct[mode] = [x.replace("{serviceTier}", "default") for x in direct[mode]]
        with patch.object(dispatch, "agent_registry",return_value=reg), patch.object(dispatch,"resolve_cli",return_value="codex"):
            for session in ("","saved"):
                cmd = dispatch.agent_command(args,self.root,session,True,self.root/"last")
                self.assertEqual([x for x in cmd if x.startswith("service_tier=")], ['service_tier="flex"'])
                self.assertIn('model_reasoning_effort="high"',cmd)

    def test_archive_interruption(self):
        history = ""
        for i in range(5):
            history = dispatch.prepend_history(history, "## 2026-12-12 12:33:00\n\n" + str(i)*8000)
        with patch.object(dispatch,"RAW_ROOT",self.root/"raw"):
            original = self.task.read_bytes()
            with patch.object(dispatch,"atomic_write",side_effect=OSError("full")):
                with self.assertRaises(OSError):
                    dispatch.compact_history("",history,"sample")
            self.assertEqual(original,self.task.read_bytes())
            index, recent = dispatch.compact_history("",history,"sample")
            self.assertIn("history",index)
            self.assertEqual(recent.count("ad:sealed:"),3)
            self.assertEqual((index,recent),dispatch.compact_history("",history,"sample"))

    def test_archive_roundtrip(self):
        event = self.root / "round.json"
        def submit(i):
            obj = dict(id=str(i), summary="记录"+str(i), reply="receipt-"+str(i),
                       user_instructions=["prompt-"+str(i)], artifacts=[dict(path="job:/file",purpose="test",status="unverified")])
            event.write_text(json.dumps(obj), encoding="utf8")
            self.task_cli("handoff", "--handoff-file", str(event))
        submit(0)
        self.task.write_text(self.task.read_text(encoding="utf8").replace("receipt-0","receipt-0 manual"),encoding="utf8")
        for i in range(1,10):
            submit(i)
        current = self.task.read_bytes()
        submit(1)
        self.assertEqual(current, self.task.read_bytes())
        archive = list((self.root/".agentdeck/raw/by-id").glob("*/history/*.md"))
        self.assertTrue(archive)
        text = current.decode()
        self.assertIn("receipt-0 manual", text)
        self.assertIn("receipt-9", text)
        self.assertNotIn("receipt-1\n", text)
        self.assertEqual(text.count("job:/file"),1)
        for p in archive:
            body = p.read_text(encoding="utf8")
            self.assertEqual(dispatch.checksum(body),p.stem)
            text += body
        for i in range(10):
            self.assertIn("prompt-"+str(i), text)
            self.assertIn("receipt-"+str(i), text)

    def test_incremental_resume(self):
        event = self.root / "resume.json"
        def update(i, patch):
            event.write_text(json.dumps(dict(id=str(i), summary="恢复检查", resume=patch)), encoding="utf8")
            self.task_cli("handoff", "--handoff-file", str(event))
        update(1, dict(permissions="read only", external="job 1", decisions={"task:v1":{"text":"first"}}))
        update(2, dict(external=None, failed="timeout", unverified="quota", decisions={"task:v2":{"text":"second","supersedes":"task:v1"}}))
        text = self.task.read_text(encoding="utf8")
        block = text.split("<!-- ad:resume -->")[-1].split("<!-- /ad:resume -->")[0]
        self.assertIn("read only", block)
        self.assertIn("second", block)
        self.assertNotIn("job 1", block)
        self.assertNotIn("first", block)
        self.assertNotIn("first", text)
        self.assertNotIn("ad:retained", text)

    def test_structured_round_replay_and_completion(self):
        event = self.root / "handoff.json"
        def send(data, status):
            event.write_text(json.dumps(data), encoding="utf8")
            self.task_cli("handoff", "--status", status, "--handoff-file", str(event))
            return self.task.read_text(encoding="utf8")
        payload = dict(id="one", summary="完成样本核对。", next=["待复查。"], evidence=["proof01"],
                       user_instructions=["原文\n## 原始标题\n~~~", "第二条\n  继续", "第三条"], reply="## reply", decisions="Keep history")
        first = send(payload, "in_progress")
        self.assertEqual(first, send(payload, "in_progress"))
        self.assertLess(first.index("完成样本核对。", first.index("ad:interactions")), first.index("[!ad-model]"))
        self.assertIn("> ## 原始标题", first)
        self.assertIn("> ## reply", first)
        self.assertEqual(first.count("[!ad-dispatch]- 用户指令原文"), 1)
        self.assertEqual(first.count("[!ad-trace]- 执行细节"), 1)
        self.assertIn("> 第二条\n>   继续", first)
        self.assertLess(first.index("第二条"), first.index("第三条"))
        self.assertNotIn("[!ad-reply]- Reply", first)
        final = send(dict(id="two", summary="核对已完成。", deliverables=["report.md"], evidence=["proof02"]), "completed")
        overview, history = dispatch.split_card(final)
        self.assertIn("交付物", overview)
        self.assertNotIn("[!ad-next]", overview)
        self.assertNotIn("待复查。", final)
        self.assertNotIn("ad:status", final)
        self.assertNotIn("ad:retained", final)
        self.assertIn("proof01", history)
        self.assertIn("proof02", overview)
        self.assertEqual(final.count("ad:handoff:"), 2)

    def test_local_turn_only_records_incremental_details(self):
        def latest(*args):
            self.task_cli("handoff", *args)
            _, history = dispatch.split_card(self.task.read_text(encoding="utf8"))
            return history.split("<!-- ad:sealed:", 1)[0]
        for args in [("--summary", "讨论方案", "--next", "等待拍板"),
                     ("--summary", "方案已定。", "--log", "方案已定", "--next", "明天再看"),
                     ("--status", "in_progress")]:
            entry = latest(*args)
            self.assertNotIn("[!ad-dispatch]", entry)
            self.assertNotIn("[!ad-trace]", entry)
        event = self.root / "discussion.json"
        event.write_text(json.dumps(dict(id="proposal", summary="保留提案", next=["等待反馈"])), encoding="utf8")
        self.assertNotIn("[!ad-trace]", latest("--handoff-file", str(event)))
        entry = latest("--summary", "重试结束", "--log", "首次超时", "--evidence", "retry 2 passed",
                       "--deliverable", "result.ts", "--user-instruction", "请保留原话")
        self.assertEqual(entry.count("[!ad-trace]- 执行细节"), 1)
        for item in ("首次超时", "retry 2 passed", "result.ts", "[!ad-dispatch]- 用户指令原文", "请保留原话"):
            self.assertIn(item, entry)

    def test_instruction_groups_are_round_local(self):
        args = ["handoff", "--summary", "完成核对。"]
        for n in range(7):
            args.extend(["--user-instruction", f"指令 {n}\n\n  原文 ~~~ {n}"])
        self.task_cli(*args)
        self.task_cli("handoff", "--summary", "补充核查。", "--user-instruction", "下一轮")
        _, history = dispatch.split_card(self.task.read_text(encoding="utf8"))
        self.assertEqual(history.count("[!ad-dispatch]- 用户指令原文"), 2)
        self.assertEqual(history.count("> ~~~~text"), 7)
        self.assertLess(history.index("下一轮"), history.index("指令 0"))
        for n in range(7):
            self.assertEqual(history.count(f"> 指令 {n}\n>\n>   原文 ~~~ {n}"), 1)
        self.assertEqual(dispatch.instruction_block([]), "")

    def test_run_exchange_preserves_attempts(self):
        child = dict(runs=[dict(id=1, agent="A", status="failed", effective_prompt="first", error="timeout"),
                           dict(id=2, agent="B", status="completed", effective_prompt="second", agent_reply="returned",
                                transfer_reason="retry")],
                     messages=[dict(role="user", content="follow up"), dict(role="assistant", content="returned")],
                     result="returned")
        blocks = "\n".join(dispatch.child_exchange(child))
        self.assertLess(blocks.index("first"), blocks.index("timeout"))
        self.assertLess(blocks.index("second"), blocks.index("returned"))
        self.assertEqual(blocks.count("returned"), 1)
        for value in ["Reply 未捕获", "retry", "follow up"]:
            self.assertIn(value, blocks)

    def test_management_route(self):
        args = ("init", "--workspace", str(self.root), "--title", "修复 测试")
        original = self.task.read_bytes()
        self.assertEqual(json.loads(self.cli(*args, "--preview").stdout)["action"], "reuse")
        self.assertEqual(self.task.read_bytes(), original)
        self.assertEqual(Path(self.cli(*args).stdout.strip()), self.task)
        self.task_cli("handoff", "--status", "completed")
        self.task_cli("handoff", "--review-status", "passed")
        self.assertEqual(json.loads(self.cli(*args, "--preview").stdout)["action"], "ask")
        self.cli(*args, returncode=1)
        self.assertEqual(Path(self.cli(*args, "--intent", "correction").stdout.strip()), self.task)
        self.assertIn("completed/passed", self.task.read_text(encoding="utf8"))
        self.assertEqual(dispatch.fields(self.task)["status"], "in_progress")
        other = Path(self.cli(*args, "--intent", "new").stdout.strip())
        self.assertNotEqual(other, self.task)
        self.assertEqual(json.loads(self.cli(*args, "--preview").stdout)["action"], "ask")
        self.cli(*args, returncode=1)
        self.assertEqual(Path(self.cli(*args, "--ref", dispatch.fields(other)["code"]).stdout.strip()), other)
        self.assertEqual(len(json.loads(self.cli("list").stdout)), 2)

    def test_management_unregistered_inbox(self):
        folder = self.root / "业务仓" / "unregistered"
        folder.mkdir(parents=True)
        (folder / "output.md").touch()
        args = ("init", "--workspace", str(folder), "--title", "Await project registration")
        original = Path(self.cli(*args).stdout.strip())
        self.assertEqual(Path(self.cli(*args, "--written-file", "output.md").stdout.strip()), original)
        self.cli("handoff", "--task-dir", str(original), "--written-file", "output.md")
        self.assertTrue(original.is_file())
        self.assertFalse((self.root / "项目" / "unregistered").exists())

    def test_management_guardrails(self):
        code = dispatch.fields(self.task)["code"]
        other = self.new_task("第二项")
        ref = dispatch.fields(other)["code"]
        for target in ("ad-unknown", code):
            self.task_cli("handoff", "--depends-on", target, "--relation-evidence", "Input", returncode=1)
        self.task_cli("handoff", "--related", ref, "--depends-on", ref, "--derived-from", ref,
                      "--user-approved")
        self.assertIn(f"Relations derived_from={ref} depends_on={ref} related={ref}", self.task.read_text(encoding="utf8"))
        self.assertNotIn("Relations related=", dispatch.relation_record(dispatch.build_parser().parse_args(["handoff", "--task-dir", str(self.task)])))
        self.assertIn(other.stem, dispatch.card_codes.read_header(self.task)["related"][0])
        self.task_cli("handoff", "--parent", ref)
        self.cli("handoff", "--task-dir", ref, "--parent", code, "--user-approved", returncode=1)
        self.cli("init", "--workspace", str(self.root), "--title", "Unsafe code", "--code", "../escape", returncode=1)
        original = self.task.read_text(encoding="utf8")
        self.task.write_text(dispatch.update_frontmatter(original, {"raw_key": "../escape"}), encoding="utf8")
        self.task_cli("handoff", "--done", "Must not escape the raw directory", returncode=1)
        self.task.write_text(original, encoding="utf8")
        self.task_cli("handoff", "--status", "cancelled", returncode=1)
        self.task_cli("handoff", "--status", "cancelled", "--log", "Superseded")
        self.assertIn("Superseded", self.task.read_text(encoding="utf8"))

    def test_lifecycle_reopen_and_gpu(self):
        self.task_cli("handoff", "--needs-decision")
        self.assertEqual(json.loads(self.cli("list").stdout)[0]["reason"], "decision")
        self.assertIn("待决策", self.task.read_text(encoding="utf8"))
        for phase in ("queued", "waiting", "polling"):
            self.task_cli("handoff", "--external-state", phase)
            self.assertEqual(json.loads(self.cli("list").stdout)[0]["group"], "async")
        self.task_cli("handoff", "--status", "in_progress")
        self.assertEqual(json.loads(self.cli("list").stdout)[0]["group"], "in_progress")
        self.task_cli("handoff", "--status", "completed")
        self.assertEqual(json.loads(self.cli("list").stdout)[0]["reason"], "acceptance")
        self.task_cli("handoff", "--review-status", "passed")
        self.assertEqual(json.loads(self.cli("list").stdout), [])
        self.task_cli("handoff", "--status", "closed")
        self.task_cli("handoff", "--status", "in_progress")
        self.task_cli("handoff", "--status", "completed")
        card = self.task.read_text(encoding="utf8")
        self.assertIn("closed/passed", dispatch.read_checkpoint(card, "lifecycle"))
        self.assertIn("closed/passed", card)
        self.assertIn("completed/passed", card)
        self.assertEqual(json.loads(self.cli("list").stdout)[0]["reason"], "acceptance")

    def new_task(self, title):
        return Path(self.cli("init", "--title", title, "--workspace", str(self.root)).stdout.strip())

    def test_similar_title_does_not_block_new_card(self):
        similar = self.new_task("修复测试补充说明")
        self.assertNotEqual(similar, self.task)
        self.assertEqual(dispatch.fields(similar)["title"], "修复测试补充说明")

    def command(self, *args):
        return [sys.executable, "-B", "-X", "utf8", str(THIS_FILE), "_dispatch", str(self.root), *args]

    def cli(self, *args, returncode=0):
        result = subprocess.run(self.command(*args), capture_output=True, text=True, encoding="utf-8",
                                creationflags=dispatch.CREATE_NO_WINDOW, timeout=15)
        self.assertEqual(result.returncode, returncode, result.stdout + result.stderr)
        return result

    def task_cli(self, action, *args, returncode=0):
        return self.cli(action, "--task-dir", str(self.task), *args, returncode=returncode)

    def run_agent(self, prompt, *args, agent="codex", returncode=0):
        result = self.task_cli("run", "--agent", agent, "--sender", "Gemini", "--prompt", prompt, *args, returncode=returncode)
        return json.loads(result.stdout)

    def start_agent(self, prompt, *args):
        proc = subprocess.Popen(
            self.command("run", "--task-dir", str(self.task), "--agent", "codex", "--prompt", prompt, *args),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
            creationflags=dispatch.CREATE_NO_WINDOW,
        )
        self.addCleanup(self.stop_fixture, proc)
        return proc

    def stop_fixture(self, proc):
        (self.root / "release").touch()
        try:
            proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            dispatch.stop_process_tree(proc) if os.name == "nt" else proc.kill()
            proc.communicate(timeout=5)

    def wait_for(self, condition):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            result = condition()
            if result:
                return result
            time.sleep(0.05)
        self.fail("Test process did not produce the expected state")

    def get_live_run(self, process):
        def load():
            if process.poll() is not None:
                stdout, stderr = process.communicate()
                self.fail(f"Dispatcher exited before reaching running state: {stdout}\n{stderr}")
            files = list((self.root / ".agentdeck/raw").rglob("*.run.json"))
            if files:
                run = json.loads(files[0].read_text(encoding="utf-8"))
                if (run["state"] == "running" and dispatch.native_file_path(Path(run["raw_log"])).stat().st_size
                        and dispatch.native_file_path(Path(run["stderr_log"])).stat().st_size):
                    return run
            return None
        return self.wait_for(load)

    def test_bilingual_card_lookup_and_history(self):
        root = self.root
        with patch.dict(os.environ, {"AGENTDECK_LANG": "", "AGENTDECK_STATE_DIR": ""}):
            self.assertEqual(dispatch.card_codes.resolve_deck_lang(root, root), "zh")
            (root / "Projects" / "Example").mkdir(parents=True)
            self.assertEqual(dispatch.card_codes.resolve_deck_lang(root, root), "en")
        card = root / "Projects" / "Example" / "ad-pr1.0_Starter.md"
        card.write_text("---\ntask_id: english\ncode: ad-pr1.0\nstatus: open\n---\n", encoding="utf-8")
        self.assertIn(card, list(dispatch.card_codes.card_files(root)))
        labels = dispatch.DECK_LABELS["en"]
        summary = f"# {labels['overview']}\n\n---\n\n# {labels['details']}\n\nEvidence"
        heading = f"# {labels['progress']}"
        joined = dispatch.join_card(summary, "## Historical entry\n\n- Reply", heading)
        restored, history = dispatch.split_card(joined)
        self.assertIn("Evidence", restored)
        self.assertIn("Reply", history)
        self.assertEqual(dispatch.card_heading(joined), heading)

    def test_english_init_and_handoff_use_localized_headings(self):
        state = self.root / ".agentdeck" / "state"
        state.mkdir(parents=True, exist_ok=True)
        (state / "deck.config.json").write_text('{"lang":"en"}', encoding="utf-8")
        created = self.cli("init", "--workspace", str(self.root), "--title", "English card",
                           "--goal", "Create the artifact", "--with-log")
        card = Path(created.stdout.strip())
        self.assertEqual(card.parent, self.root / "Inbox")
        self.cli("handoff", "--task-dir", str(card), "--next", "Verify the artifact")
        text = card.read_text(encoding="utf-8")
        for heading in ("Task Overview", "Progress and Execution History", "Details (Constraints · Acceptance · Evidence)"):
            self.assertIn(f"# {heading}\n", text)
        self.assertIn("> [!ad-goal] Goal", text)
        self.assertIn("> [!ad-next] Next Steps", text)
        self.assertIn("Verify the artifact", text)

    def test_sub_hub_lifecycle_keeps_sections_and_rejects_coordinator_work(self):
        workspace = self.root / "workspace"
        workspace.mkdir()
        hub_dir = self.root / "项目" / "Example Project"
        hub_dir.mkdir(parents=True)
        project_hub = hub_dir / "Example Project.md"
        project_hub.write_text(
            "---\nad_type: project_hub\nproject: Example Project\n"
            "initialized_at: 2026-12-01T00:00:00Z\n---\n\n# Example Project\n",
            encoding="utf-8",
        )

        created = self.cli("init", "--user-approved", "--ad-type", "sub_hub", "--project", "Example Project",
                           "--workspace", str(workspace), "--title", "S08 交付组",
                           "--goal", "整理 S08 交付", "--notes", "先搭骨架")
        sub_hub = Path(created.stdout.strip())
        self.assertEqual(sub_hub.parent, hub_dir)
        header = dispatch.card_codes.read_header(sub_hub)
        self.assertEqual(header["ad_type"], "sub_hub")
        self.assertEqual(header["status"], "active")
        self.assertEqual(header["project"], "Example Project")
        self.assertTrue(header["task_id"])
        self.assertRegex(header["code"], r"^ad-[a-z0-9]+\.[0-9]+$")

        for status in ("archived", "active"):
            self.cli("handoff", "--task-dir", str(sub_hub), "--status", status)
            self.assertEqual(dispatch.card_codes.read_header(sub_hub)["status"], status)
            text = sub_hub.read_text(encoding="utf-8")
            for key in ("goal", "children", "notes"):
                self.assertEqual(text.count(f"<!-- ad:hub-{key} -->"), 1, key)
                self.assertEqual(text.count(f"<!-- /ad:hub-{key} -->"), 1, key)
            self.assertIn("整理 S08 交付", text)
            self.assertIn("先搭骨架", text)
            self.assertNotIn("ad:hub-stats", text)
            self.assertNotIn("[!ad-hub-archive]", text)

        self.cli("handoff", "--task-dir", str(sub_hub), "--notes", "结论已更新")
        text = sub_hub.read_text(encoding="utf-8")
        self.assertIn("结论已更新", text)
        self.assertNotIn("先搭骨架", text)
        self.assertIn("整理 S08 交付", text)

        for card, label in ((project_hub, "project_hub"), (sub_hub, "sub_hub")):
            attached = self.cli("subagent", "--task-dir", str(card), "--agent", "codex",
                                "--prompt", "fixture", returncode=1)
            self.assertIn("Coordinator card", attached.stderr, label)
            self.assertIn("cannot attach a worker", attached.stderr, label)
            staged = self.cli("stage", "--task-dir", str(card), "--command", "echo fixture",
                              "--purpose", "fixture", returncode=1)
            self.assertIn("Coordinator card", staged.stderr, label)
            self.assertIn("cannot stage a command", staged.stderr, label)

        leaf_path = Path(self.cli("init", "--title", "S08 子交付", "--workspace", str(workspace),
                                  "--user-approved", "--parent", str(sub_hub)).stdout.strip())
        leaf = dispatch.card_codes.read_header(leaf_path)
        self.assertEqual(leaf_path.parent, hub_dir)
        self.assertEqual(leaf["parent"], header["code"])
        self.assertEqual(leaf["project"], "Example Project")
        self.assertTrue(leaf["code"].startswith(header["code"] + "."), leaf["code"])

    def test_child_and_sub_hub_inherit_parent_workspace(self):
        workspace = self.root / "inherited-workspace"
        workspace.mkdir()
        parent = Path(self.cli(
            "init", "--ad-type", "sub_hub", "--project", "Example Project",
            "--workspace", str(workspace), "--title", "Inherited workspace hub",
        ).stdout.strip())
        child = Path(self.cli("init", "--title", "Inherited workspace child", "--parent", str(parent)).stdout.strip())
        nested = Path(self.cli(
            "init", "--ad-type", "sub_hub", "--title", "Inherited nested hub", "--parent", str(parent),
        ).stdout.strip())
        for card in (child, nested):
            self.assertEqual(Path(dispatch.fields(card)["workspace"]), workspace)
            self.assertNotIn("ad:status", card.read_text(encoding="utf8"))
            self.assertNotIn("ad:retained", card.read_text(encoding="utf8"))
        self.cli("init", "--title", "Workspace missing", returncode=1)
        self.cli("init", "--ad-type", "sub_hub", "--project", "Example Project",
                 "--title", "Hub workspace missing", returncode=1)

    def test_hub_refresh_sorts_across_roles_and_uses_clean_wikilinks(self):
        workspace = str(self.root)
        project = self.root / "项目" / "Example Project"
        self.root.joinpath("工作台.md").write_text(OVERVIEW, encoding="utf-8")
        project.mkdir(parents=True)
        hub = project / "Example Project.md"
        hub.write_text(
            "---\nad_type: project_hub\nproject: Example Project\nproject_code: ex\n"
            "workspace: /example\ninitialized_at: '2026-12-11'\n---\n\n# Example Project\n",
            encoding="utf-8",
        )
        for suffix, title, display in (("10", "EX.10 Second coordinator", "Second coordinator"),
                                        ("2", "Ex.2 · First coordinator", "First coordinator")):
            result = self.cli("init", "--user-approved", "--ad-type", "sub_hub", "--project", "Example Project",
                              "--workspace", workspace, "--code", "ad-ex." + suffix,
                              "--title", title, "--goal", "Coordinate a reproducible baseline.")
            sub = Path(result.stdout.strip()).read_text(encoding="utf-8")
            self.assertIn('<div class="ad-header"><span class="ad-code">ad-ex.' + suffix, sub)
            self.assertIn(f'<span class="ad-title">{display}</span>', sub)
            self.assertIn('> [!ad-goal] 定位与目标', sub)

        for index, (code, title) in enumerate((
            ("ad-ex.12", "EX.12 Task twelve"),
            ("ad-ex.3", "Task three"),
            ("ad-ex.12.4.0.1", "EX.12.4.0.1 Deep task"),
            ("ad-ex.z9q8", "Hash first"),
            ("ad-ex.a1b2", "Hash second"),
        )):
            (project / f"ordered-{index}.md").write_text(
                f"---\ntask_id: fixture-{index}\ncode: {code}\ntitle: {title}\n"
                "project: Example Project\nstatus: open\n---\n",
                encoding="utf-8",
            )
        cli = THIS_FILE.parent / "core" / "bin" / "agentdeck.mjs"
        result = subprocess.run(
            ["node", str(cli), "workbench", "refresh", "--project-root", workspace,
             "--obsidian-dir", workspace, "--hub-project", "Example Project"],
            cwd=workspace, encoding="utf-8", capture_output=True, timeout=30,
            creationflags=dispatch.CREATE_NO_WINDOW,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        root = hub.read_text(encoding="utf-8")
        self.assertIn('<div class="ad-header">', root)
        self.assertIn('<div class="ad-meta"><span><b>项目代号</b> ex</span>', root)
        self.assertIn('<span class="ad-hub-breadcrumb"></span>← [[工作台|工作台]]', root)
        self.assertIn('> [!ad-goal] 定位与目标', root)
        self.assertNotIn('ad:hub-stats', root)
        self.assertNotIn('[!ad-hub-archive]', root)
        directory = root.split('<!-- ad:hub-children -->')[1].split('<!-- /ad:hub-children -->')[0]
        # Static Markdown and Reading View share natural sibling order across
        # roles. Unnumbered codes sort last, independently of creation order.
        self.assertEqual(re.findall(r'<span class="ad-code">([^<]+)</span>', directory),
                         ['ad-ex.2', 'ad-ex.3', 'ad-ex.10', 'ad-ex.12', 'ad-ex.12.4.0.1',
                          'ad-ex.a1b2', 'ad-ex.z9q8'])
        self.assertIn('ad-hub-role-coordinator">统筹</span>', directory)
        self.assertIn('ad-hub-role-task">执行</span>', directory)
        self.assertIn('[[项目/Example Project/ordered-0|Task twelve]]', directory)
        self.assertIn('[[项目/Example Project/ordered-2|Deep task]]', directory)
        self.assertIn('|First coordinator]]', directory)
        self.assertIn('|Second coordinator]]', directory)

    def test_configured_card_numbering_preserves_issued_sequences_and_lineage(self):
        engine = dispatch.card_codes
        state = self.root / ".agentdeck" / "state"
        state.mkdir(parents=True, exist_ok=True)
        policy = state / "card-policy.json"
        project = self.root / "Projects" / "Example Project"
        project.mkdir(parents=True)
        routes = {"aliases": {}, "codes": {"Example Project": "ex", "Flat": "flat", "Hashed": "hashed"}}

        def reserve(task, project="", **args):
            numbering = engine.load_numbering(self.root)
            with engine.registry(self.root) as db:
                engine.sync_disk(db, self.root, numbering)
                return engine.reserve(db, task, project, numbering=numbering, **args)["code"]

        with patch.object(engine, "ROUTES", routes):
            with self.assertRaisesRegex(ValueError, "allowInitZero"):
                reserve("zero-default", "Example Project", explicit_code=".0")
            policy.write_text(json.dumps({"numbering": {"allowInitZero": True}}), encoding="utf-8")
            self.assertEqual(reserve("legacy", "Example Project", explicit_code=".0"), "ad-ex.0")
            self.assertEqual(reserve("manual", "Example Project", explicit_code="7.5.s10"), "ad-ex.7.5.10")
            (project / "ad-ex.7.5.10_Manual.md").write_text(
                "---\ntask_id: manual\ncode: ad-ex.7.5.10\n---\n", encoding="utf-8"
            )
            policy.write_text(json.dumps({"numbering": {
                "prefix": "deck", "acceptedPrefixes": ["ad", "ah"], "allowInitZero": False,
                "defaultProjectMode": "hierarchical", "projectModes": {"Flat": "sequential", "Hashed": "hash"},
                "inboxStyle": "sequential",
            }}), encoding="utf-8")
            self.assertEqual(reserve("next", "Example Project"), "deck-ex.8")
            with self.assertRaisesRegex(ValueError, "allowInitZero"):
                reserve("zero", "Example Project", explicit_code=".0")
            # Sub-segment 0 (e.g. 1.4.0.1) is allowed even when top-level allowInitZero is False,
            # while leading-zero segments like 1.04 stay rejected.
            self.assertEqual(reserve("sub-zero", "Example Project", explicit_code="1.4.0.1"), "deck-ex.1.4.0.1")
            with self.assertRaisesRegex(ValueError, "allowInitZero"):
                reserve("leading-zero", "Example Project", explicit_code="1.04")
            self.assertEqual(reserve("child", "Example Project", parent_id="manual"), "deck-ex.7.5.10.1")
            (project / "deck-ex.7.5.10.1_Child.md").write_text(
                "---\ntask_id: child\ncode: deck-ex.7.5.10.1\nparent: ad-ex.7.5.10\n---\n", encoding="utf-8"
            )
            self.assertEqual(engine.lookup(self.root, "ad-ex.7.5.10")["depth"], 1)
            self.assertEqual(engine.lookup(self.root, "deck-ex.7.5.10.1")["depth"], 2)
            self.assertEqual(reserve("flat-parent", "Flat"), "deck-flat.1")
            self.assertEqual(reserve("flat-child", "Flat", parent_id="flat-parent"), "deck-flat.1.1")
            with self.assertRaisesRegex(ValueError, "不能改为"):
                reserve("flat-parent", "Flat", explicit_code="9")
            original_code = reserve("hash", "")
            self.assertTrue(engine.is_hash_code(original_code))
            numbering = engine.load_numbering(self.root)
            with engine.registry(self.root) as db:
                engine.sync_disk(db, self.root, numbering)
                recoded = engine.reserve(db, "hash", "Hashed", explicit_code="8.3", numbering=numbering)
            self.assertEqual(recoded["code"], "deck-hashed.8.3")
            self.assertEqual(recoded["aliases"], [original_code])
            self.assertEqual(reserve("hash", "Hashed", explicit_code="8.3"), "deck-hashed.8.3")
            with self.assertRaisesRegex(ValueError, "不能改为"):
                reserve("hash", "Hashed", explicit_code="8.4")
            with self.assertRaisesRegex(ValueError, "重复的任务短号"):
                reserve("hash-other", "Hashed", explicit_code="8.3")
            inbox_code = reserve("inbox")
            self.assertTrue(engine.is_hash_code(inbox_code))
            self.assertRegex(inbox_code, r"^deck-[a-z0-9]{4,5}$")

        with patch.object(engine, "ROUTES", {"aliases": {}, "codes": {"First": "duplicate", "Second": "DUPLICATE"}}):
            with self.assertRaisesRegex(ValueError, "Conflicting configured project code"):
                reserve("duplicate", "First")

    def test_stage_sends_utf8_json_to_core_and_cleans_up(self):
        import argparse
        card = self.root / "Staged Card.md"
        card.write_text("---\ntask_id: staged-card\n---\n", encoding="utf-8")
        args = argparse.Namespace(
            task_dir=str(card), command_text="echo 验证", purpose="阶段检查", cwd=str(self.root),
            prerequisites="First check\n\nSecond check",
        )
        paths = []

        def run(command, **kwargs):
            self.assertEqual(command[2:6], ["command", "stage", "--task", "staged-card"])
            self.assertEqual(command[6], "--file")
            payload = Path(command[7])
            paths.append(payload)
            self.assertEqual(json.loads(payload.read_text(encoding="utf-8")), {
                "command": "echo 验证", "purpose": "阶段检查", "cwd": str(self.root),
                "prerequisites": ["First check", "Second check"],
            })
            self.assertEqual(kwargs["creationflags"], dispatch.CREATE_NO_WINDOW)
            return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

        with patch.object(dispatch, "HUB_ROOT", self.root), patch.object(dispatch, "writable_card", return_value=card), \
             patch.object(dispatch, "resolve_card", return_value=card), patch.object(dispatch, "sync_task_to_agentdeck_db"), \
             patch.object(dispatch, "resolve_cli", return_value="node"), patch.object(dispatch.subprocess, "run", side_effect=run):
            self.assertEqual(dispatch.cmd_stage(args), 0)
        self.assertFalse(paths[0].exists())

    def test_dispatch_prompt_preserves_markdown_escapes_and_fences(self):
        prompt = "\n".join([
            "[ORDER | mode: L2 | scope: `src/main.ts`]",
            r"Check \.agentdeck and [[!Plan|plan]].",
            "- First item",
            "```md",
            "# Literal",
            "```",
        ])
        rendered = dispatch.format_dispatch_prompt(prompt)
        self.assertTrue(rendered.startswith("**ORDER** · ` mode: L2 ` · `` scope: `src/main.ts` ``\n\n"))
        self.assertIn(r"Check \\.agentdeck and [[!Plan|plan]]." + "\n\n- First item\n\n```md\n# Literal\n```", rendered)

    def test_brackets_in_relation_link_are_idempotent(self):
        value = "ad-a12b_[!ad-attachment]-"
        link = f"[[{value}]]"
        self.assertEqual(dispatch.relation_link(value), link)
        self.assertEqual(dispatch.relation_link(link), link)
        self.assertEqual(dispatch.relation_link(f"[[{link}]]"), link)

    def test_handoff_preserves_nested_lists_and_fenced_code(self):
        note = "- Parent\n    - Nested\n\n~~~python\n  x = 1; y = 2;\n\n  # source\n~~~"
        self.task_cli("handoff", "--log", note)
        body = self.task.read_text(encoding="utf-8")
        self.assertIn(note, "\n".join(row.removeprefix(">").removeprefix(" ") for row in body.splitlines()))
        self.assertNotIn("- x = 1", body)

    def test_review_is_bound_to_the_delivery_round(self):
        self.run_agent("v1")
        self.task_cli("handoff", "--review-status", "passed", "--review-round", "1")
        self.run_agent("v2")
        note = self.summary.read_text(encoding="utf-8")
        fields, _ = dispatch.parse_frontmatter(note)
        self.assertEqual(fields["review_status"], "pending")
        self.assertEqual(fields["review_round"], "2")
        self.assertIn("第 1 轮 · ✓ 已通过", note)
        self.assertIn("> [!ad-evidence] 历史复核", note)
        self.assertNotIn("ad:status", note)

    def test_late_review_cannot_approve_a_running_or_newer_delivery(self):
        self.run_agent("v1")
        worker = self.start_agent("wait for release")

        def second_round_is_running():
            for manifest in (self.root / ".agentdeck/raw").rglob("*.run.json"):
                run = json.loads(manifest.read_text(encoding="utf-8"))
                if run["round"] == 2 and run["state"] == "running" and dispatch.native_file_path(Path(run["stderr_log"])).stat().st_size:
                    return True
            return False

        self.wait_for(second_round_is_running)
        before = self.summary.read_bytes()
        self.task_cli("handoff", "--review-status", "passed", returncode=1)
        self.task_cli("handoff", "--review-status", "passed", "--review-round", "1", "--status", "closed", returncode=1)
        self.task_cli("handoff", "--review-status", "passed", "--review-round", "2", returncode=1)
        self.assertEqual(self.summary.read_bytes(), before)

        (self.root / "release").touch()
        stdout, stderr = worker.communicate(timeout=10)
        self.assertEqual(worker.returncode, 0, stdout + stderr)
        self.task_cli("handoff", "--review-status", "passed", "--review-round", "1", returncode=1)
        self.task_cli("handoff", "--review-status", "passed", returncode=1)
        fields = dispatch.parse_frontmatter(self.summary.read_text(encoding="utf-8"))[0]
        self.assertEqual((fields["review_status"], fields["review_round"]), ("pending", "2"))
        self.task_cli("handoff", "--review-status", "passed", "--review-round", "2")
        fields = dispatch.parse_frontmatter(self.summary.read_text(encoding="utf-8"))[0]
        self.assertEqual((fields["review_status"], fields["review_round"]), ("passed", "2"))

    def test_handoff_preserves_migrated_summary_and_records_evidence(self):
        original = (
            "---\nproject: EX\ntitle: 迁移摘要\nstatus: in_progress\n"
            "legacy_beads_id:\n- beads-demo.1\n- beads-demo.2\nremote_experiment: /home/demo/run\n---\n\n"
            "# 迁移摘要\n\n- **最近调度回读。** 原运行编号。\n\n"
            "## 人工维护的小节\n\n保留这段和证据链接。\n"
        )
        self.summary.write_text(original, encoding="utf-8")
        self.task_cli("handoff", "--next", "核验回执", "--review-status", "pending",
                      "--experiment", "job-01 | running | queue log",
                      "--experiment", "job-02 | completed | receipt.json")
        updated = self.summary.read_text(encoding="utf-8")
        self.assertIn("legacy_beads_id:\n- beads-demo.1\n- beads-demo.2\n", updated)
        self.assertIn("remote_experiment: /home/demo/run\n", updated)
        self.assertIn(original.split("---\n", 2)[2], updated)
        self.assertIn("job-02 | completed | receipt.json", updated)
        self.assertEqual(dispatch.parse_frontmatter(updated)[0]["review_status"], "pending")
        self.task_cli("handoff", "--done", "已核验两项作业")
        after = self.summary.read_text(encoding="utf-8")
        for text in ("核验回执", "job-01 | running", "最近调度回读", "已核验两项作业"):
            self.assertIn(text, after)

    def test_retry_init_preserves_closed_summary_and_lists_it_once(self):
        self.task_cli("handoff", "--status", "closed", "--review-status", "passed", "--evidence", "测试回执")
        closed = self.summary.read_bytes()
        self.overview.write_text(OVERVIEW, encoding="utf-8")
        self.cli("init", "--workspace", str(self.root), "--title", "修复测试", returncode=1)
        self.assertEqual(self.summary.read_bytes(), closed)
        self.assertEqual(["修复测试"], [row["title"] for row in json.loads(self.cli("list", "--status", "closed").stdout)])
        self.assertEqual(json.loads(self.cli("list").stdout), [])
        self.assertEqual(self.overview.read_text(encoding="utf-8"), OVERVIEW)

    @unittest.skipUnless(os.name == "nt", "Windows sharing violation")
    def test_atomic_replace_retries_when_a_windows_reader_has_file_open(self):
        original_replace = os.replace
        attempts = []

        def replace_after_reader_closes(source, destination):
            attempts.append(destination)
            if len(attempts) == 1:
                raise PermissionError("destination briefly held open by a reader")
            original_replace(source, destination)

        target = self.root / "manifest.json"
        target.write_text("old", encoding="utf-8")
        with patch.object(dispatch.os, "replace", replace_after_reader_closes):
            dispatch.atomic_write(target, "new")
        self.assertEqual((len(attempts), target.read_text(encoding="utf-8")), (2, "new"))

    def test_checkpoint_agent_explicit_normalizes_and_handoff_can_reassign(self):
        init = ("init", "--title", "自建任务", "--workspace", str(self.root))
        with patch.dict(os.environ, {**AGENT_ENV, "AGENTDECK_AGENT": "codex"}):
            card = Path(self.cli(*init, "--agent", " Gemini ").stdout.strip())
            self.assertEqual(dispatch.fields(card)["agent"], "antigravity")
            original = card.read_bytes()
            self.assertEqual(Path(self.cli(*init, "--agent", "dsh").stdout.strip()), card)
            self.assertEqual(card.read_bytes(), original)

            self.cli("handoff", "--task-dir", str(card), "--status", "in_progress")
            self.assertEqual(dispatch.fields(card)["agent"], "antigravity")
            self.cli("handoff", "--task-dir", str(card), "--agent", " Claude Code ")
            self.assertEqual(dispatch.fields(card)["agent"], "claude")

            self.cli(*init, "--agent", "unsupported", returncode=2)
            self.cli("handoff", "--task-dir", str(card), "--agent", "unsupported", returncode=2)
            self.assertEqual(dispatch.fields(card)["agent"], "claude")

    def test_init_infers_agent_from_supported_host_environment(self):
        cases = [
            ({"AGENTDECK_AGENT": " DSH ", "CODEX_THREAD_ID": "codex-session"}, "dsh"),
            ({"AGENTDECK_AGENT": "unknown", "CODEX_THREAD_ID": "codex-session",
              "ANTIGRAVITY_CONVERSATION_ID": "inherited-conversation"}, "codex"),
            ({"CLAUDE_CODE_SESSION_ID": "claude-session"}, "claude"),
            ({"CLAUDECODE": "1"}, "claude"),
            ({"DSH_SESSION_ID": "dsh-session"}, "dsh"),
            ({"DSH_HOME": "test-dsh-home"}, "dsh"),
            ({"ANTIGRAVITY_CONVERSATION_ID": "gemini-session"}, "antigravity"),
        ]
        for index, (environment, expected) in enumerate(cases):
            with self.subTest(environment=environment), patch.dict(os.environ, {**AGENT_ENV, **environment}):
                card = self.new_task(f"宿主推断 {index}")
                self.assertEqual(dispatch.fields(card)["agent"], expected)

    def test_init_and_handoff_preserve_unknown_agent_until_explicit_takeover(self):
        with patch.dict(os.environ, {**AGENT_ENV, "AGENTDECK_AGENT": "unsupported"}):
            retry = self.new_task("续接既有卡")
            checkpoint = self.new_task("从旧卡更新进度")
            self.cli("handoff", "--task-dir", str(checkpoint), "--status", "in_progress")
            self.assertNotIn("agent", dispatch.fields(retry))
            self.assertNotIn("agent", dispatch.fields(checkpoint))
        original = checkpoint.read_text(encoding="utf-8")
        checkpoint.write_text(original.replace("---\n", "---\nagent: null\n", 1), encoding="utf-8")

        with patch.dict(os.environ, {**AGENT_ENV, "ANTIGRAVITY_CONVERSATION_ID": "gemini-session"}):
            self.assertEqual(self.new_task("续接既有卡"), retry)
            self.cli("handoff", "--task-dir", str(checkpoint), "--status", "in_progress")
            # A manual status edit or ordinary progress never invents a missing owner.
            self.assertTrue(dispatch.missing_card_agent(dispatch.fields(checkpoint)))
            self.cli("handoff", "--task-dir", str(checkpoint), "--takeover")
        for card in (retry, checkpoint):
            self.assertEqual(dispatch.fields(card)["agent"], "antigravity")
        self.assertEqual(dispatch.fields(checkpoint)["status"], "in_progress")

    def test_init_reuses_existing_task_across_time_prefix_changes(self):
        prior = self.cli("init", "--title", "旧任务", "--folder", "20010100_旧任务", "--workspace", str(self.root))
        self.assertEqual(self.new_task("旧任务"), Path(prior.stdout.strip()))
        self.assertEqual(len(list((self.root / "其他任务").glob("*旧任务*.md"))), 1)

    def test_overlapping_run_preserves_handoff_and_streams_live_logs(self):
        first = self.start_agent("wait for release")
        live = self.get_live_run(first)
        self.assertIn("stub diagnostics", dispatch.native_file_path(Path(live["stderr_log"])).read_text(encoding="utf-8"))
        status = self.task_cli("status", "--run-id", live["run_id"])
        self.assertEqual(json.loads(status.stdout)["state"], "running")
        self.assertIn("<b>状态</b> 进行中", self.summary.read_text(encoding="utf-8"))
        rejected = self.task_cli("run", "--agent", "codex", "--prompt", "duplicate", returncode=1)
        self.assertIn("无法获取锁", rejected.stderr)
        self.task_cli("handoff", "--status", "blocked", "--next", "保留这条接续指示")
        self.task_cli("note", "--message", "运行期间的复核备注")
        (self.root / "release").touch()
        stdout, stderr = first.communicate(timeout=12)
        self.assertEqual(first.returncode, 0, stderr)
        completed = json.loads(stdout)
        self.assertEqual(completed["run_id"], live["run_id"])
        self.assertEqual(completed["state"], "completed")
        summary = self.summary.read_text(encoding="utf-8")
        self.assertIn("保留这条接续指示", summary)
        self.assertIn("运行期间的复核备注", summary)
        fm_summary = dispatch.parse_frontmatter(summary)[0]
        self.assertEqual(fm_summary["status"], "in_progress")
        self.assertEqual(fm_summary["blocked"], "true")
        second = self.run_agent("another run", "--auto-resume")
        self.assertEqual((completed["round"], second["round"]), (1, 2))
        self.assertNotEqual(completed["raw_log"], second["raw_log"])
        self.assertEqual(second["resume_session_id"], "stub-session")
        self.assertEqual(second["permission"], "read-only")

    def test_timeout_keeps_partial_logs_and_stops_descendant(self):
        result = self.run_agent("spawn and wait", "--timeout", "4", returncode=124)
        self.assertEqual(result["state"], "timed_out")
        self.assertIn("thread.started", dispatch.native_file_path(Path(result["raw_log"])).read_text(encoding="utf-8"))
        child_pid = int((self.root / "child-pid").read_text(encoding="utf-8"))
        self.wait_for(lambda: not dispatch.process_is_alive(child_pid))
        self.assertEqual(json.loads(self.task_cli("status").stdout)["state"], "timed_out")
        self.assertEqual(self.run_agent("after timeout")["round"], 2)

    def test_concurrent_notes_and_handoff_reread_one_card(self):
        requests = [("handoff", "--next", "并发交接仍然在")] + [("note", "--message", f"并发备注-{n}") for n in range(5)]
        jobs = [subprocess.Popen(self.command(action, "--task-dir", str(self.task), *args),
                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                 creationflags=dispatch.CREATE_NO_WINDOW) for action, *args in requests]
        for job in jobs:
            _, err = job.communicate(timeout=20)
            self.assertEqual(job.returncode, 0, err)
        summary, history = dispatch.split_card(self.task.read_text(encoding="utf-8"))
        self.assertIn("并发交接仍然在", summary)
        for n in range(5):
            self.assertEqual(history.count(f"并发备注-{n}"), 1)

    def test_real_cli_promotes_after_written_file_and_reuses_old_path_and_logs(self):
        project = self.root / "业务仓/EX/OnlineRep"
        project.mkdir(parents=True)
        self.task = Path(self.cli("init", "--workspace", str(project), "--title", "分类",
                                  "--project", "EX", "--folder", "26010101_分类", "--with-log").stdout.strip())
        self.assertEqual(self.task.parent, self.root / "其他任务")
        self.task_cli("run", "--agent", "codex", "--prompt", "discuss")
        self.assertTrue(self.task.exists())
        receipt = json.loads(self.task_cli("run", "--agent", "codex", "--prompt", "write deliverable",
                                           "--sandbox", "workspace-write").stdout)
        target = Path(receipt["transcript"])
        self.assertEqual(target.name, "ad-ex.1_分类.md")
        old_code = self.task.name.partition("_")[0]
        self.assertEqual(dispatch.card_codes.read_header(target)["aliases"], [old_code])
        self.assertFalse(self.task.exists())
        self.assertEqual(json.loads(self.task_cli("status").stdout)["run_id"], receipt["run_id"])
        self.assertEqual(json.loads(self.cli("status", "--task-dir", old_code).stdout)["run_id"], receipt["run_id"])
        self.task_cli("note", "--message", "旧路径仍可用")
        self.assertIn("旧路径仍可用", target.read_text(encoding="utf-8"))
        self.assertTrue(dispatch.native_file_path(Path(receipt["raw_log"])).is_file())
        course = self.root / "课程实验"; course.mkdir()
        (course / "报告.md").write_text("完成", encoding="utf-8")
        other = Path(self.cli("init", "--workspace", str(course), "--title", "课程报告",
                              "--written-file", "报告.md").stdout.strip())
        self.assertEqual(other.parent.name, "信号与系统实验")
        self.assertEqual(other.name, "ad-sig.1_课程报告.md")

    def test_other_tasks_remains_writable_and_both_inboxes_can_promote(self):
        project = self.root / "业务仓/EX"
        project.mkdir(parents=True)
        artifact = project / "交付.md"
        artifact.write_text("Done", encoding="utf-8")
        old_card = Path(self.cli("init", "--title", "旧收件任务", "--workspace", str(project)).stdout.strip())
        self.assertEqual(old_card.parent, self.root / "其他任务")
        alternate = self.root / "Other Tasks"
        alternate.mkdir()
        new_card = Path(self.cli("init", "--title", "沿用原收件目录", "--workspace", str(project)).stdout.strip())
        self.assertEqual(new_card.parent, alternate)
        self.assertIn("Other Tasks", new_card.read_text(encoding="utf-8"))

        for path in (new_card, old_card):
            self.cli("handoff", "--task-dir", str(path), "--written-file", str(artifact))
            self.assertFalse(path.exists())
        promoted = list((self.root / "项目/Example Project").glob("ad-ex.*.md"))
        self.assertEqual(len(promoted), 2)

    def test_numbered_parent_inference(self):
        workspace = self.root / "业务仓/EX"
        workspace.mkdir(parents=True)
        (workspace / "交付.md").touch()
        def create(number, *extra, hub=False):
            args = ["init", "--workspace", str(workspace), "--user-approved", "--intent", "auto",
                    "--written-file", "交付.md", "--title", "Unit " + number + " case", "--code", number]
            if hub:
                args.extend(["--ad-type", "sub_hub", "--goal", "Verify parent selection."])
            return Path(self.cli(*args, *extra).stdout.strip())
        state = self.root / ".agentdeck" / "state"
        state.mkdir(parents=True, exist_ok=True)
        (state / "card-policy.json").write_text(json.dumps({
            "numbering": {"projectModes": {"Example Project": "hash"}}
        }), encoding="utf8")
        root = create("8", hub=True)
        project = root.parent / "Example Project.md"
        if not project.exists():
            project.write_text("---\nad_type: project_hub\nproject: Example Project\n---\n", encoding="utf8")
        self.cli("handoff", "--task-dir", str(root), "--status", "archived")
        nested = create("8.7", hub=True)
        self.assertEqual(dispatch.fields(nested)["parent"], "ad-ex.8")
        self.assertIn(root.stem, nested.read_text(encoding="utf8"))
        leaf = create("8.7.0.2")
        self.assertEqual(dispatch.fields(leaf)["parent"], "ad-ex.8.7")
        self.assertIn(nested.stem, leaf.read_text(encoding="utf8"))
        self.assertEqual(dispatch.fields(create("8.7.3", "--parent", str(root)))["parent"], "ad-ex.8")
        self.assertEqual(dispatch.fields(create("8.2"))["parent"], "ad-ex.8")
        self.assertFalse(dispatch.fields(create("82.1")).get("parent"))
        self.assertFalse(dispatch.fields(create("8.4", "--parent", str(project))).get("parent"))
        self.assertEqual(dispatch.fields(create("8.2.1"))["parent"], "ad-ex.8")
        self.cli("init", "--workspace", str(workspace), "--title", "Without approval",
                 "--code", "8.9", "--parent", str(root))

    def test_short_codes_project_misc_and_parent_references(self):
        project = self.root / "业务仓/EX"
        future = self.root / "业务仓/新项目"
        for workspace in (project, future):
            workspace.mkdir(parents=True)
            (workspace / "交付.md").touch()

        def new(title, workspace=project, *extra):
            return Path(self.cli("init", "--title", title, "--workspace", str(workspace), *extra).stdout.strip())

        root = new("第一次交付", project, "--written-file", "交付.md")
        another = new("第二次交付", project, "--written-file", "交付.md")
        for card in (root, another):
            self.assertRegex(card.name, r"^ad-ex\.\d+_")
        root_code = dispatch.fields(root)["code"]
        child = new("子任务", project, "--user-approved", "--parent", root_code)
        sibling = new("另一子任务", project, "--user-approved", "--parent", str(root))
        grandchild = new("子任务详情", project, "--user-approved", "--parent", root_code + ".1")
        self.assertEqual([p.name for p in (child, sibling, grandchild)],
                         [root_code + ".1_子任务.md", root_code + ".2_另一子任务.md", root_code + ".1.1_子任务详情.md"])
        self.assertEqual(dispatch.fields(child)["parent"], root_code)
        self.assertEqual(new("子任务", project, "--user-approved", "--parent", root_code), child)
        self.assertEqual(json.loads(self.cli("status", "--task-dir", root_code).stdout)["transcript"], str(root))
        explicit = new("实验十", project, "--user-approved", "--code", "ex.7.5.s10", "--written-file", "交付.md")
        self.assertEqual(explicit.name, "ad-ex.7.5.10_实验十.md")
        self.assertEqual(new("实验八", project, "--user-approved", "--experiment", "ad-ex.7.5.8", "--written-file", "交付.md").name, "ad-ex.7.5.8_实验八.md")
        self.assertEqual(new("实验子卡", project, "--user-approved", "--parent", "ad-ex.7.5.10").name, "ad-ex.7.5.10.1_实验子卡.md")
        self.cli("init", "--title", "冲突实验号", "--workspace", str(project), "--user-approved", "--code", "ad-sig.1", "--written-file", "交付.md", returncode=1)
        numbered_child = new("指定子卡编号", project, "--user-approved", "--parent", root_code,
                             "--code", "ad-ex.7.5.11")
        self.assertEqual(dispatch.fields(numbered_child)["parent"], root_code)
        explicit.write_text(explicit.read_text(encoding="utf-8").replace(
            'title: "实验十"', 'title: "实验十"\nderived_from: ["' + root_code + '"]\noptimizes: "[[' + root.stem + ']]"'), encoding="utf-8")
        self.cli("note", "--task-dir", "ad-ex.7.5.10", "--message", "关系已更新")
        text = explicit.read_text(encoding="utf-8")
        self.assertIn("<!-- ad:relations -->", text)
        self.assertIn(f"- **延续**：[[{root.stem}]]", text)
        self.assertIn(f"- **优化**：[[{root.stem}]]", text)
        self.assertIn(f'derived_from: ["[[{root.stem}]]"]', text)

        misc = new("杂项", self.root)
        misc_code = dispatch.fields(misc)["code"]
        self.assertRegex(misc_code, r"^ad-(?=[a-z2-9]*[a-z])(?=[a-z2-9]*[2-9])[abcdefghjkmnpqrstuvwxyz2-9]{4}$")
        self.assertEqual(new("子杂项", self.root, "--user-approved", "--parent", misc_code).name, misc_code + ".1_子杂项.md")
        self.cli("handoff", "--task-dir", misc_code, "--done", "短号可用")
        self.cli("note", "--task-dir", misc_code, "--message", "继续执行")
        self.assertIn("继续执行", misc.read_text(encoding="utf-8"))
        future1 = new("新项目交付", future, "--written-file", "交付.md")
        future2 = new("新项目续交付", future, "--written-file", "交付.md")
        prefix = future1.name.partition(".")[0]
        self.assertRegex(prefix, r"^ad-p[abcdefghjkmnpqrstuvwxyz2-9]{5}$")
        self.assertEqual(future2.name, prefix + ".2_新项目续交付.md")

    def test_promotion_retains_children_and_continues_sibling_sequence(self):
        project = self.root / "业务仓/EX"
        project.mkdir(parents=True)
        (project / "交付.md").touch()
        args = ("--workspace", str(project))
        parent = Path(self.cli("init", *args, "--title", "待归类").stdout.strip())
        original = dispatch.fields(parent)["code"]
        first = Path(self.cli("init", *args, "--title", "子一", "--user-approved", "--parent", original).stdout.strip())
        promoted = Path(self.cli("init", *args, "--title", "待归类", "--written-file", "交付.md").stdout.strip())
        promoted_code = dispatch.fields(promoted)["code"]
        self.assertEqual(promoted_code, "ad-ex.1")
        second = Path(self.cli("init", *args, "--title", "子二", "--user-approved", "--parent", original).stdout.strip())
        self.assertEqual(second.name, promoted_code + ".2_子二.md")
        self.assertEqual(dispatch.fields(first)["parent"], original)
        self.assertEqual(dispatch.fields(second)["parent"], promoted_code)
        self.assertEqual(json.loads(self.cli("status", "--task-dir", original).stdout)["transcript"], str(promoted))

    def test_hierarchical_project_card_recodes_on_handoff_and_preserves_alias(self):
        project = self.root / "业务仓/EX"
        project.mkdir(parents=True)
        (project / "交付.md").touch()
        card = Path(self.cli(
            "init", "--workspace", str(project), "--title", "哈希定号",
            "--written-file", "交付.md",
        ).stdout.strip())
        original_code = dispatch.fields(card)["code"]
        self.assertEqual(original_code, "ad-ex.1")

        self.cli("handoff", "--task-dir", original_code, "--user-approved", "--code", "8.3", "--done", "已定号为 8.3")
        recoded = card.parent / "ad-ex.8.3_哈希定号.md"
        self.assertTrue(recoded.is_file())
        self.assertFalse(card.exists())
        fields = dispatch.fields(recoded)
        self.assertEqual(fields["code"], "ad-ex.8.3")
        self.assertEqual(dispatch.card_codes.read_header(recoded)["aliases"], [original_code])
        self.assertIn('<span class="ad-code">ad-ex.8.3</span>', recoded.read_text(encoding="utf-8"))
        self.assertEqual(json.loads(self.cli("status", "--task-dir", original_code).stdout)["transcript"], str(recoded))
        self.assertEqual(json.loads(self.cli("status", "--task-dir", "ad-ex.8.3").stdout)["transcript"], str(recoded))
        self.cli("handoff", "--task-dir", "ad-ex.8.3", "--code", "8.4")
        for ref in (original_code, "ad-ex.8.3", fields["task_id"]):
            self.assertIn("ad-ex.8.4_", json.loads(self.cli("status", "--task-dir", ref).stdout)["transcript"])

        course = self.root / "课程实验"
        course.mkdir(parents=True)
        (course / "报告.md").write_text("ok", encoding="utf-8")
        sig1 = Path(self.cli("init", "--workspace", str(course), "--title", "单号一", "--written-file", "报告.md").stdout.strip())
        sig2 = Path(self.cli("init", "--workspace", str(course), "--title", "单号二", "--parent", dispatch.fields(sig1)["code"]).stdout.strip())
        self.assertEqual(sig1.name, "ad-sig.1_单号一.md")
        self.assertEqual(sig2.name, "ad-sig.1.1_单号二.md")

    def test_interrupted_dispatch_requires_recovery_and_restores_session(self):
        proc = self.start_agent("wait for release")
        live = self.get_live_run(proc)
        proc.kill()
        proc.communicate(timeout=8)
        self.assertEqual(json.loads(self.task_cli("status").stdout)["state"], "needs_recovery")
        args = ("--run-id", live["run_id"], "--note", "核对本地 PID 和项目状态")
        self.assertIn("仍在运行", self.task_cli("recover", *args, returncode=1).stderr)
        rejected = self.task_cli("run", "--agent", "codex", "--prompt", "duplicate", returncode=1)
        self.assertIn(live["run_id"], rejected.stderr)
        (self.root / "release").touch()
        self.wait_for(lambda: not dispatch.process_is_alive(live["pid"]))
        recovered = json.loads(self.task_cli("recover", *args).stdout)
        self.assertEqual((recovered["state"], recovered["session_id"]), ("interrupted", "stub-session"))
        transcript = Path(recovered["transcript"]).read_text(encoding="utf-8")
        self.task_cli("recover", *args)
        self.assertEqual(Path(recovered["transcript"]).read_text(encoding="utf-8"), transcript)
        self.assertIn("核对本地 PID 和项目状态", transcript)
        self.assertIn("<!-- round:1 -->", transcript)
        self.assertIn("> [!ad-model] 协同模型", transcript)
        self.assertIn("- **Subagent 1**：`Codex`", transcript)
        self.assertIn("[!ad-alert]", transcript)
        self.assertIn(Path(recovered["raw_log"]).as_uri(), transcript)
        second = self.run_agent("resume work", "--auto-resume")
        self.assertEqual((second["round"], second["resume_session_id"]), (2, "stub-session"))

    def test_log_volumes_keep_one_entry_and_continuous_rounds(self):
        transcript = self.task
        summary_part, history_part = dispatch.split_card(transcript.read_text(encoding="utf-8"))
        seeded = history_part.rstrip() + "\n\n<!-- ad:volume:1 -->\n### 第 1 卷\n" + "".join(
            f"\n<!-- round:{number} -->\n" for number in range(1, 16)
        )
        transcript.write_text(dispatch.join_card(summary_part, seeded), encoding="utf-8")
        second_volume = self.run_agent("first volume rollover")
        third_volume = self.run_agent(
            "new phase", "--new-log-volume", agent="claude",
        )
        self.assertEqual(second_volume["round"], 16)
        self.assertEqual(third_volume["round"], 17)
        self.assertEqual(third_volume["permission"], "plan")
        self.assertIn("### 第 2 卷", transcript.read_text(encoding="utf-8"))
        self.assertIn("### 第 3 卷", transcript.read_text(encoding="utf-8"))
        self.task_cli("note", "--message", "追加验收记录")
        self.assertIn("追加验收记录", Path(third_volume["transcript"]).read_text(encoding="utf-8"))

    def test_single_card_volumes_15_16_31_and_project_evidence(self):
        history = ""
        for number in range(1, 32):
            history = dispatch.active_transcript(history) + f"\n<!-- round:{number} -->\n"
        for volume, number in [(1, 1), (2, 16), (3, 31)]:
            self.assertIn(f"### 第 {volume} 卷\n\n<!-- round:{number} -->", history)
        project = self.root / "项目仓" / "Example Project" / "OnlineRep"
        project.mkdir(parents=True)
        artifact = project / "规划.md"
        artifact.write_text("交付", encoding="utf-8")
        with patch.object(dispatch, "ROUTING", {"projectParent": str(self.root/"项目仓"), "roots": {}, "aliases": {"EX": "Example Project"}}):
            self.assertEqual(dispatch.project_for(project, []), "")
            self.assertEqual(dispatch.project_for(project, [str(artifact)]), "Example Project")
            self.assertEqual(dispatch.project_for(project, [str(self.task)]), "")

    def test_failed_cli_has_its_own_result_and_next_run_can_start(self):
        failed = self.run_agent(
            "fail", agent="claude", returncode=7,
        )
        self.assertEqual((failed["state"], failed["exit_code"]), ("failed", 7))
        self.assertEqual(dispatch.parse_frontmatter(self.summary.read_text(encoding="utf-8"))[0]["review_status"], "pending")
        retry = self.run_agent(
            "retry", "--auto-resume", agent="claude",
        )
        self.assertEqual((retry["round"], retry["resume_session_id"]), (2, "stub-session"))

    def test_parallel_tasks_each_appear_once_in_list(self):
        commands = [self.command("init", "--title", f"并行 {number}", "--workspace", str(self.root)) for number in range(6)]
        procs = [subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  creationflags=dispatch.CREATE_NO_WINDOW) for command in commands]
        for proc in procs:
            self.addCleanup(self.stop_fixture, proc)
        for proc in procs:
            stdout, stderr = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, stderr)
        rows = json.loads(self.cli("list", "--status", "all").stdout)
        self.assertCountEqual([row["title"] for row in rows if row["title"].startswith("并行 ")],
                              [f"并行 {i}" for i in range(len(commands))])
        self.assertFalse(self.overview.exists())

    def test_init_writes_goal_acceptance_and_first_progress_comment(self):
        card = Path(self.cli("init", "--title", "新结构建卡", "--workspace", str(self.root), "--agent", "codex",
                            "--goal", "把卡片改成上下两层", "--acceptance", "四项检查全部通过",
                            "--constraints", "不改其他卡", "--done", "模板已更新",
                            "--next", "整理实验记录", "--log", "按新结构建卡并写入首条记录").stdout.strip())
        text = card.read_text(encoding="utf-8")
        summary, history = dispatch.split_card(text)
        self.assertIn("# 进展与执行记录", text)
        self.assertNotIn("## 交互记录", text)
        for block in ("<!-- ad:goal -->", "<!-- ad:constraints -->", "<!-- ad:acceptance -->",
                      "<!-- ad:next -->", "<!-- ad:done -->", "<!-- ad:evidence -->"):
            self.assertIn(block, text)
        self.assertNotIn("ad:status", text)
        self.assertNotIn("ad:retained", text)
        self.assertIn("把卡片改成上下两层", text)
        self.assertIn("> [!ad-acceptance] 验收标准", text)
        self.assertIn("> [!ad-constraint] 方案边界与关键约束", text)
        self.assertIn("> - 模板已更新", text)
        self.assertRegex(history, r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertRegex(history, r"(?m)^> \[!ad-model\] model\r?\n> `Codex`$")
        self.assertNotRegex(history, r"(?m)^### ↳ ")
        self.assertIn("按新结构建卡并写入首条记录", history)

    def test_handoff_appends_comment_style_progress_and_keeps_goal_current(self):
        self.task_cli("handoff", "--status", "in_progress", "--goal", "完成 S08 组 3 成片",
                      "--acceptance", "251 段全部通过检查", "--log", "组 3 已到 94/251")
        _, history = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
        self.assertRegex(history, r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertRegex(history, r"(?m)^> \[!ad-model\] model\r?\n> `(Codex|DSH|Claude Code|Antigravity|主控)`$")
        self.assertNotRegex(history, r"(?m)^### ↳ ")
        self.assertIn("- 组 3 已到 94/251", history)
        self.assertIn("完成 S08 组 3 成片", self.summary.read_text(encoding="utf-8"))
        # A structured handoff without --log still leaves one concise summary without boilerplate.
        self.task_cli("handoff", "--status", "blocked", "--next", "等待 GPU 释放")
        _, history = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
        self.assertEqual(history.count("等待 GPU 释放"), 1)
        self.assertNotIn("**状态变更**", history)
        self.assertNotIn("**验证证据**", history)

    def test_run_writes_collapsed_prompt_reply_and_trace_comment(self):
        run = self.run_agent("检查折叠结构", "-m", "gpt-6.2-sol", "--reasoning-effort", "high")
        text = Path(run["transcript"]).read_text(encoding="utf-8")
        _, history = dispatch.split_card(text)
        self.assertRegex(history, r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertRegex(history, r"(?m)^> \[!ad-model\] 协同模型\r?\n> - \*\*总控\*\*：`Gemini` · `gpt-6\.2-sol` · `high`\r?\n> - \*\*Subagent 1\*\*：`Codex` · `gpt-6\.2-sol` · `high` · `✓ \d+\.\ds`$")
        self.assertNotRegex(history, r"(?m)^### ")
        self.assertIn("stub reply", history.split("> [!ad-dispatch]- Prompt", 1)[0])
        for block in ("> [!ad-dispatch]- Prompt", "> [!ad-reply]- Reply", "> [!ad-trace]- 执行细节"):
            self.assertIn(block, history)
        self.assertRegex(history, r"> - \*\*资源用量\*\*：[\s\S]*?> - \*\*变更与核验\*\*：[\s\S]*?> - \*\*执行边界\*\*：[\s\S]*?> - \*\*追溯句柄\*\*：")
        self.assertNotIn("## 交互记录", text)

    def test_attached_run_renders_receipt_even_without_subagent_heading(self):
        self.task_cli("handoff", "--status", "in_progress", "--log", "Controller round")
        run = self.run_agent("receipt fixture", "--attach")
        _, history = dispatch.split_card(Path(run["transcript"]).read_text(encoding="utf-8"))
        self.assertIn("> [!ad-collab]- 协作过程", history)
        self.assertRegex(history, r"> \*\*1\.\*\* `[^`]+` · \*\*Codex\*\* · 已记录 — The attached run finished one step\.")
        self.assertIn("> > [PARTIAL | IMPLEMENTATION]\n> > **FACT**", history)
        self.assertIn("> > [!ad-reply]- Reply", history)
        self.assertNotIn('<div class="ad-receipt"', history)
        self.assertNotRegex(history, r"(?m)^### Subagent \d+$")

    def test_legacy_card_keeps_its_own_history_heading(self):
        legacy = self.summary.read_text(encoding="utf-8").replace("# 进展与执行记录", "## 交互记录")
        self.summary.write_text(legacy, encoding="utf-8")
        self.task_cli("handoff", "--log", "旧卡继续按原结构追加")
        text = self.summary.read_text(encoding="utf-8")
        self.assertIn("## 交互记录", text)
        self.assertNotIn("# 进展与执行记录", text)
        self.assertIn("旧卡继续按原结构追加", text)

    def test_legacy_status_and_retained_blocks_remain_readable(self):
        legacy = self.summary.read_text(encoding="utf8") + (
            "\n<!-- ad:status -->\n> [!ad-status] Legacy state\n<!-- /ad:status -->\n\n"
            "<!-- ad:retained -->\n> **Previous**\n> Kept for reference\n<!-- /ad:retained -->\n"
        )
        self.assertIn("Legacy state", dispatch.read_checkpoint(legacy, "status"))
        self.assertIn("Kept for reference", dispatch.read_checkpoint(legacy, "retained"))
        updated = dispatch.update_displayed_status(legacy, "in_progress")
        self.assertIn("Legacy state", dispatch.read_checkpoint(updated, "status"))
        self.assertEqual(dispatch.retain_checkpoints("", updated, ""), updated)
        self.summary.write_text(legacy, encoding="utf8")
        self.task_cli("handoff", "--status", "in_progress", "--next", "Continue legacy card")
        migrated = self.summary.read_text(encoding="utf8")
        self.assertIn("Legacy state", migrated)
        self.assertIn("Kept for reference", migrated)
        self.assertEqual(migrated.count("ad:retained"), 2)

    def test_checkpoints_update_alert_focus_and_order_without_losing_manual_text(self):
        original = self.summary.read_text(encoding="utf-8")
        self.assertIn("cssclasses: [ad-card]", original)
        self.assertNotIn("ad:status", original)
        self.assertNotIn("ad:retained", original)
        self.assertIn('<div class="ad-meta" data-focus="next"', original)
        self.assertIn('<div class="ad-header">', original)
        self.assertNotIn("# 断点摘要：", original)
        self.assertIn("# 进展与执行记录", original)
        # Upper overview: goal → next → done; lower details: constraints → acceptance → evidence.
        order = ["<!-- ad:goal -->", "<!-- ad:next -->", "<!-- ad:done -->",
                 "<!-- ad:constraints -->", "<!-- ad:acceptance -->", "<!-- ad:evidence -->"]
        self.assertEqual(list(map(original.index, order)), sorted(original.index(item) for item in order))
        self.assertNotIn("<任务名称>", original)
        manual = "\n## 手写记录\n\n保留 [[证据]]。\n"
        self.summary.write_text(original + manual, encoding="utf-8")
        self.task_cli("handoff", "--status", "blocked", "--next", "核验第一份回执", "--decisions", "保持原编号",
                      "--goal", "完成 S08 组 3 成片", "--acceptance", "251 段全部通过检查",
                      "--review-status", "failed", "--done", "第一步已完成", "--evidence", "回执在案",
                      "--log", "复核第一份回执后发现阻塞")
        before = self.summary.read_text(encoding="utf-8")
        self.assertIn('"code": "ERR_REVIEW_FAILED"', before)
        fm_before = dispatch.fields(self.summary)
        self.assertEqual(fm_before["status"], "in_progress")
        self.assertEqual(fm_before["blocked"], "true")
        self.assertEqual(fm_before["review_status"], "failed")
        self.assertNotIn("ad:status", before)
        self.assertNotIn("ad:retained", before)
        self.assertEqual(before.count("> [!ad-alert]"), 1)
        self.assertIn("保持原编号", before)
        self.assertIn("> [!ad-constraint] 方案边界与关键约束", before)
        self.assertIn("完成 S08 组 3 成片", before)
        self.assertIn("> [!ad-acceptance] 验收标准", before)
        self.assertLess(before.index("> [!ad-alert]"), before.index("> [!ad-next]"))
        self.assertRegex(before, r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertRegex(before, r"(?m)^> \[!ad-model\] model\r?\n> `(DSH|Antigravity|Codex|Claude Code|主控)`$")
        self.assertNotRegex(before, r"(?m)^### ↳ ")
        self.assertIn("复核第一份回执后发现阻塞", before)
        self.assertEqual(json.loads(self.cli("list").stdout)[0]["focus"], "核验第一份回执")
        self.task_cli("handoff", "--status", "closed", "--review-status", "passed")
        closed = self.summary.read_text(encoding="utf-8")
        self.assertNotIn("> [!ad-alert]", closed)
        self.assertEqual(closed.count("> - 第一步已完成"), 1)
        self.assertNotIn("> [!ad-next]", dispatch.split_card(closed)[0])
        self.assertIn('<div class="ad-meta" data-focus="evidence"', closed)
        self.assertIn("> [!ad-reference]- 验证与证据（点击展开）", closed)
        self.assertIn(manual, closed)
        self.assertIn("交付物", dispatch.split_card(closed)[0])

    def test_legacy_bullet_handoff_replaces_only_requested_fields(self):
        legacy = "---\nstatus: open\nlegacy_beads_id: old-id\n---\n\n" + (
            "# 历史\n- **当前状态**：`open`\n- **已完成**：\n  - 保留\n"
            "- **未完成 / 下一步**：\n  - 旧动作\n\n## 人工\n手工内容\n")
        self.summary.write_text(legacy, encoding="utf-8")
        self.task_cli("handoff", "--status", "in_progress", "--next", "新动作")
        text = self.summary.read_text(encoding="utf-8")
        self.assertIn("- **当前状态**：`in_progress`", text)
        self.assertIn("legacy_beads_id: old-id", text)
        self.assertIn("- **已完成**：\n  - 保留", text)
        self.assertIn("## 人工\n手工内容", text)
        self.assertNotIn("旧动作", text)
        self.assertEqual(json.loads(self.cli("list").stdout)[0]["focus"], "新动作")

    def test_volume_index_is_after_frontmatter_and_code_examples_do_not_count_as_rounds(self):
        self.run_agent("first")
        first = self.task
        first_volume = first.read_text(encoding="utf-8")
        self.assertIn("<!-- ad:volume:1 -->", first_volume)
        self.assertNotIn("### 第 1 卷", first_volume)
        with first.open("a", encoding="utf-8") as handle:
            handle.write("\n~~~md\n<!-- round:400 -->\n~~~\n> <!-- round:800 -->\n")
        self.assertEqual(dispatch.transcript_rounds(first), [1])
        run = self.run_agent("second", "--new-log-volume")
        self.assertEqual(run["round"], 2)
        text = first.read_text(encoding="utf-8")
        meta, body = dispatch.parse_frontmatter(text)
        self.assertEqual(meta["cssclasses"], "[ad-card]")
        self.assertLess(body.index("# 进展与执行记录"), body.index("<!-- round:1 -->"))
        self.assertEqual(body.count("### 第 1 卷"), 1)
        self.assertEqual(body.count("### 第 2 卷"), 1)
        self.task_cli("note", "--role", "user", "--message", "保留用户原文")
        volume = Path(run["transcript"])
        note_text = volume.read_text(encoding="utf-8")
        self.assertRegex(note_text, r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertRegex(note_text, r"(?m)^> \[!ad-model\] model\r?\n> `用户`$")
        self.assertNotIn("### ↳ 用户", note_text)
        self.assertIn("[!ad-dispatch]- 指示原文", note_text)
        self.assertEqual(dispatch.transcript_rounds(volume), [1, 2])

    def test_short_checkpoint_items_preserve_literal_semicolons_and_link_targets(self):
        self.task_cli("handoff", "--done", "单测：21 项通过；命令：`echo a；echo b`",
                      "--evidence", "[报告](</D:/测试 项目/报告.md>)")
        text = self.summary.read_text(encoding="utf-8")
        self.assertIn("> - **单测**：21 项通过\n> - **命令**：`echo a；echo b`", text)
        self.assertIn("](<file:///D:/", text)

    def test_history_removes_legacy_backlink_row_and_preserves_quoted_example(self):
        intro = "[[#断点摘要：示例|断点摘要]] · 其他 · `D:/工作区`"
        history = ("<!-- ad:volume:1 -->\n### 第 1 卷\n\n" + intro +
                   "\n\n---\n\n<!-- round:1 -->\n#### 第 1 轮\n\n~~~md\n" + intro + "\n~~~\n")
        result = dispatch.style_history(history)
        self.assertEqual(result.count(intro), 1)
        self.assertNotIn("### 第 1 卷", result)
        self.assertNotIn("\n---\n", result)
        self.assertIn("<!-- ad:volume:1 -->", result)
        self.assertIn("~~~md\n" + intro + "\n~~~", result)
        self.assertEqual(dispatch.round_numbers(result), [1])

    def test_first_note_links_summary_and_mixed_legacy_rounds_stay_counted(self):
        self.task_cli("note", "--message", "先记录审查意见")
        self.assertIn("<!-- ad:interactions -->", self.summary.read_text(encoding="utf-8"))
        trace = self.task
        s_part, h_part = dispatch.split_card(trace.read_text(encoding="utf-8"))
        trace.write_text(
            dispatch.join_card(s_part, h_part.rstrip() + "\n\n## Round 1 (legacy)\n\n<!-- round:2 -->\n## Round 2 (legacy)\n"),
            encoding="utf-8",
        )
        self.assertEqual(dispatch.transcript_rounds(trace), [1, 2])

    def test_prompt_trace_and_raw_uri_keep_evidence_and_code_headings(self):
        command = r'''"C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -Command "rg 'a b' notes"'''
        event = {"type": "item.completed", "item": {"type": "command_execution", "command": command, "exit_code": 1}}
        parsed = dispatch.parse_codex_stream(json.dumps(event), self.root / "missing")
        self.assertEqual(parsed["traces"], [dispatch.TraceEvent("检索", "rg 'a b' notes", 1)])
        self.assertEqual(dispatch.clean_shell_wrapper("""powershell -Command 'Get-Content '"'"'a b'"'"''"""),
                         "Get-Content 'a b'")
        parsed["reply"] = "# 结论\n## 子项\n~~~sh\n# shell comment\n~~~"
        raw = self.root / "原始 日志 #1.jsonl"
        raw.touch()
        with patch.object(dispatch, "HUB_ROOT", self.root):
            section = dispatch.format_round_markdown(2, "Gemini", "codex", "2026-11-26 09:40", "2026-11-26 09:42",
                                                     self.root, "一\n二\n三\n四\n最后", parsed, "sid", 0, raw.name, True)
        for phrase in ("## 2026-11-26 09:40", "> [!ad-model] 协同模型", "- **总控**：`Gemini`", "- **Subagent 1**：`Codex`",
                       "本轮派单结束", "[!ad-dispatch]- Prompt", "> 最后", "# 结论", "## 子项",
                       "> # shell comment", "[!ad-trace]- 执行细节", "[!ad-reply]- Reply",
                       "- **资源用量**：未捕获 token 用量", "- **变更与核验**：无文件写入；执行 1 项操作（1 项非零返回）",
                       f"<{raw.as_uri()}>"):
            self.assertIn(phrase, section)
        self.assertNotIn("默认", section)
        self.assertNotIn("未知", section)
        self.assertNotIn("pwsh.exe", section)
        self.assertNotIn("[!ad-alert]", section)

    def test_role_preserves_adapter_identity_independent_of_model(self):
        for model, label in [("deepseek-flash", "Claude Code"), ("claude-sonnet", "Claude Code"), ("", "Claude Code")]:
            with self.subTest(model=model):
                data = dispatch.parse_claude_stream(json.dumps({"type": "system", "subtype": "init", "model": model}))
                text = dispatch.format_round_markdown(1, "Gemini", "claude", "18:00", "18:01", self.root,
                                                      "指令", data, "", 0, "example.jsonl", False)
                expected_ctrl = f"`Gemini` · `{model}`" if model else "`Gemini`"
                expected_sub = f"`{label}` · `{model}` · `✓`" if model else f"`{label}` · `✓`"
                self.assertIn("## 18:00", text)
                self.assertIn(f"- **总控**：{expected_ctrl}\n> - **Subagent 1**：{expected_sub}", text)
                self.assertIn("[!ad-reply]- Reply", text)

    def test_contract_receipts_render_round_capsules_and_demoted_reply_callouts(self):
        for status, mode, metadata in [
            ("DONE", "IMPLEMENTATION", ()),
            ("DONE_WITH_FOLLOWUPS", "IMPLEMENTATION", ("next: `tests`", "handoff")),
            ("PARTIAL", "RESEARCH", ("owner: A & B",)),
            ("BLOCKED", "REVIEW", ("cause: missing_env", 'detail: <tag> "quote"')),
        ]:
            with self.subTest(status=status):
                header = "[" + " | ".join((status, mode, *metadata)) + "]"
                link = r"[detail](C:\example\detail.md:7)"
                reply = (
                    f" \r\n  {header} \r\n\r\n## Findings\r\n**FACT**\r\nFACT\r\nFACT:\r\n"
                    "**ASSUMPTION**\r\n**UNKNOWN**\r\n~~~md\r\nIgnore this literal.\r\n~~~\r\n"
                    f"**FACT**：First real summary.\r\n{link}\r\n"
                )
                self.assertEqual(dispatch.reply_excerpt(reply), "First real summary.")
                self.assertEqual(dispatch.reply_excerpt(reply, 6), "First…")
                formatted_header = " · ".join((f"**{status}**", f"`{mode}`", *(dispatch.inline_code(field) for field in metadata)))
                callout = dispatch.format_handoff_reply_callout(reply)
                self.assertTrue(callout.startswith(f"> [!ad-reply]- Reply\n> {formatted_header}\n>\n> **Findings**"))
                self.assertIn("> Ignore this literal.", callout)
                self.assertIn("[detail](<file:///C:/example/detail.md>)", callout)
                round_text = dispatch.format_round_markdown(
                    1, "Gemini", "codex", "18:00", "18:01", self.root,
                    "Prompt", {"reply": reply}, "", 0, "example.jsonl", False,
                )
                self.assertRegex(round_text, rf'<div class="ad-receipt" data-status="{status.lower()}">[^\n]+</div>\n>\n> First real summary\.')
                self.assertIn(f'<span class="ad-receipt-status">{status}</span>', round_text)
                self.assertIn(f'<span class="ad-receipt-mode">{mode}</span>', round_text)
                self.assertIn(dispatch.verbatim("ad-reply", "Reply", reply), round_text)
                self.assertIn(header, round_text)
                if status == "BLOCKED":
                    self.assertIn('<span class="ad-receipt-cause">cause: missing_env</span>', round_text)
                    self.assertIn('<span class="ad-receipt-meta">detail: &lt;tag&gt; &quot;quote&quot;</span>', round_text)
                if status == "DONE_WITH_FOLLOWUPS":
                    self.assertIn('<span class="ad-receipt-meta">handoff</span>', round_text)

    def test_receipt_summary_defaults_and_legacy_replies(self):
        with patch.object(dispatch, "LABELS", dispatch.DECK_LABELS["en"]):
            reply = "[BLOCKED | REVIEW | cause: missing_env]\n\n**FACT**"
            self.assertEqual(dispatch.reply_excerpt(reply), "")
            self.assertTrue(dispatch.format_reply_summary(reply).endswith("</div>\n\nWork is blocked."))
        legacy = "## Heading\n\n- Legacy opening.\n[DONE | IMPLEMENTATION]"
        self.assertIsNone(dispatch.parse_receipt_header(legacy))
        self.assertIsNone(dispatch.parse_receipt_header("[DONE | ]"))
        self.assertEqual(dispatch.reply_excerpt(legacy), "Legacy opening.")
        self.assertEqual(dispatch.reply_excerpt("**FACT** Legacy inline detail."), "Legacy inline detail.")
        self.assertIn("> ###### Heading", dispatch.format_handoff_reply_callout(legacy, legacy_atx=True))
        self.assertIn("> [DONE | IMPLEMENTATION]", dispatch.format_handoff_reply_callout(legacy))

    def test_manual_subagent_receipt_stays_with_its_summary_after_promotion(self):
        self.task_cli("handoff", "--status", "in_progress", "--log", "Controller round")
        self.task_cli("subagent", "--agent", "codex", "--prompt", "Review the task",
                      "--reply", "[BLOCKED | REVIEW | cause: missing_env]\nFACT:\nThe environment is missing.")
        self.task_cli("subagent", "--agent", "claude", "--reply", "Legacy second subagent reply.")
        _, history = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
        self.assertIn("> [!ad-collab]- 协作过程", history)
        self.assertRegex(history, r"> \*\*1\.\*\* `[^`]+` · \*\*Codex\*\* · 阻塞 — The environment is missing\.")
        self.assertIn("> > [!ad-reply]- Reply\n> > **BLOCKED** · `REVIEW` · `cause: missing_env`", history)
        self.assertRegex(history, r"> \*\*2\.\*\* `[^`]+` · \*\*Claude Code\*\* · 已记录 — Legacy second subagent reply\.")
        self.assertNotRegex(history, r"(?m)^### Subagent \d+$")
        self.assertNotIn('<div class="ad-receipt"', history)
        self.assertNotIn("[BLOCKED | REVIEW | cause: missing_env]", history)

    def test_antigravity_constructs_command_and_records_model_and_conversation(self):
        model = "claude-opus-5-5-high"
        args = dispatch.build_parser().parse_args([
            "run", "--task-dir", str(self.task), "--agent", "antigravity",
            "--model", model, "--reasoning-effort", "high",
        ])
        with patch.object(dispatch, "resolve_cli", return_value="agy.exe") as cli:
            command = dispatch.agent_command(args, self.root, "resume-1", False, self.root / "last")
        cli.assert_called_once_with("agy")
        self.assertEqual(command, ["agy.exe", "--print=", "--input-format", "stream-json",
                                   "--output-format", "stream-json", "--mode", "plan",
                                   "--conversation", "resume-1", "--model", model, "--effort", "high"])
        run = self.run_agent("单轮验收", "-m", model, "--reasoning-effort", "high", agent="antigravity")
        self.assertEqual((run["state"], run["model"], run["session_id"], run["reply_preview"]),
                         ("completed", model, "agy-session", "单轮验收"))
        resumed = self.run_agent("续跑验收", "--auto-resume", "-m", model, agent="antigravity")
        self.assertEqual((resumed["resume_session_id"], resumed["session_id"], resumed["model"]),
                         ("agy-session", "agy-session", model))
        self.assertIn(f"- **Subagent 1**：`Antigravity ({model})` · `{model}` · `high`", self.summary.read_text(encoding="utf-8"))
        failed = self.run_agent("fail envelope", "-m", model, agent="antigravity", returncode=1)
        self.assertEqual((failed["state"], failed["exit_code"]), ("failed", 1))

    def test_antigravity_reads_long_prompt_file_on_stdin(self):
        prompt = ('中文🙂 "quote" \\path\n' * 2200) + "long stdin fixture"
        self.assertGreater(len(prompt), 35_000)
        path = self.root / "prompt.txt"
        path.write_text(prompt, encoding="utf-8")
        for continuation in ([], ["--auto-resume"]):
            with self.subTest(continuation=continuation):
                result = self.task_cli("run", "--agent", "antigravity", "--prompt-file", str(path),
                                       "--no-wrap", *continuation)
                self.assertEqual(json.loads(result.stdout)["state"], "completed")
                self.assertEqual((self.root / "agy-received.txt").read_bytes(), prompt.encode("utf-8"))

    def test_init_with_agent_starts_in_progress_unless_pending_and_supports_relations(self):
        with patch.dict(os.environ, {**AGENT_ENV}):
            active_card = Path(self.cli(
                "init", "--title", "直接开工任务", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            active_text = active_card.read_text(encoding="utf-8")
            self.assertEqual(dispatch.fields(active_card)["status"], "in_progress")
            self.assertIn("<b>状态</b> 进行中", active_text)
            self.assertNotIn("ad:status", active_text)

            pending_card = Path(self.cli(
                "init", "--title", "待办队列任务", "--workspace", str(self.root), "--agent", "codex",
                "--status", "pending",
            ).stdout.strip())
            pending_text = pending_card.read_text(encoding="utf-8")
            self.assertEqual(dispatch.fields(pending_card)["status"], "open")
            self.assertIn("<b>状态</b> 待开始", pending_text)
            self.assertNotIn("ad:status", pending_text)

            active_code = dispatch.fields(active_card)["code"]
            pending_code = dispatch.fields(pending_card)["code"]
            followup = Path(self.cli(
                "init", "--title", "延续任务", "--workspace", str(self.root), "--agent", "antigravity",
                "--relation-evidence", "Uses prior results", "--derived-from", active_code, "--depends-on", pending_code,
            ).stdout.strip())
            followup_text = followup.read_text(encoding="utf-8")
            self.assertIn(f"- **依赖**：[[{pending_card.stem}]]", followup_text)
            self.assertIn(f"- **延续**：[[{active_card.stem}]]", followup_text)
            self.assertIn("<!-- /ad:relations -->", followup_text)

            self.cli("handoff", "--task-dir", dispatch.fields(pending_card)["code"],
                     "--relation-evidence", "Uses prior results", "--derived-from", active_code, "--user-approved", "--parent", dispatch.fields(followup)["code"])
            updated_pending = pending_card.read_text(encoding="utf-8")
            self.assertEqual(dispatch.fields(pending_card)["parent"], dispatch.fields(followup)["code"])
            self.assertIn(f"- **父任务**：[[{followup.stem}]]", updated_pending)
            self.assertIn(f"- **延续**：[[{active_card.stem}]]", updated_pending)

            # Unclosed ad:relations block is repaired with merged_task_ids excluding self.
            broken = (
                f"---\ntask_id: \"self-task-id\"\nsource: \"python\"\ncode: \"{active_code}\"\n"
                f"status: \"in_progress\"\ntitle: \"直接开工任务\"\nworkspace: \"{self.root.as_posix()}\"\n"
                f"derived_from: [\"{pending_code}\"]\n"
                f"merged_task_ids: [\"self-task-id\", \"{followup.stem}\"]\n"
                f"---\n\n<!-- ad:meta -->\n<div></div>\n<!-- /ad:meta -->\n\n"
                f"<!-- ad:relations -->\n**关联脉络**：无\n<!-- ad:alert -->\n<!-- /ad:alert -->\n"
            )
            with patch.object(dispatch, "HUB_ROOT", self.root):
                repaired = dispatch.sync_card_relations(broken)
            self.assertIn("<!-- /ad:relations -->", repaired)
            self.assertIn(f"- **延续**：[[{pending_card.stem}]]", repaired)
            self.assertIn(f"- **合并来源**：[[{followup.stem}]]", repaired)
            self.assertNotIn("self-task-id]]", repaired)

    def test_codex_overrides_inherited_fast_service_tier_on_start_and_resume(self):
        args = dispatch.build_parser().parse_args(["run", "--task-dir", str(self.task), "--agent", "codex"])
        with patch.object(dispatch, "resolve_cli", return_value="codex.exe"):
            for session in ("", "resume-1"):
                command = dispatch.agent_command(args, self.root, session, False, self.root / "last")
                self.assertEqual([arg for arg in command if arg.startswith("service_tier=")], ['service_tier="default"'])
            for tier in ("fast", "flex"):
                args.service_tier = tier
                for session in ("", "resume-1"):
                    command = dispatch.agent_command(args, self.root, session, False, self.root / "last")
                    self.assertEqual([arg for arg in command if arg.startswith("service_tier=")], [f'service_tier="{tier}"'])

    def test_single_agent_nested_list_smart_split_and_web_card_attribution(self):
        web_card = self.root / "其他任务" / "ad-9w2k_网页规划测试卡.md"
        web_card.write_text(
            "---\n"
            "cssclasses:\n  - ad-card\n"
            "source: python\n"
            "task_id: plan-web-test-1\n"
            "raw_key: by-id/plan-web-test-1\n"
            "code: ad-9w2k\n"
            "title: 网页规划测试卡\n"
            "status: open\n"
            "review_status: pending\n"
            "agent: gemini-web:main\n"
            "created_by: gemini-web:main\n"
            "updated_by: gemini-web:main\n"
            "---\n\n"
            "<div class=\"ad-header\"><span class=\"ad-code\">ad-9w2k</span><span class=\"ad-title\">网页规划测试卡</span></div>\n\n"
            "# 任务概览\n\n"
            "<!-- ad:status -->\n> [!ad-status] ○ 待开始\n<!-- /ad:status -->\n\n"
            "<!-- ad:next -->\n> [!ad-next] 下一步\n> - 待本地认领\n<!-- /ad:next -->\n\n"
            "<!-- ad:done -->\n<!-- /ad:done -->\n\n"
            "---\n\n"
            "# 进展与执行记录\n"
            "<!-- ad:interactions -->\n\n"
            "## gemini-web:main（方案定稿） 2026-11-29T10:00:00Z\n\n"
            "初始规划。\n\n"
            "---\n\n"
            "# 补充细节（约束 · 验收 · 证据）\n\n"
            "<!-- ad:evidence -->\n<!-- /ad:evidence -->\n",
            encoding="utf-8",
        )
        web_card_original = web_card.read_text(encoding="utf-8")

        # 1) Explicit --agent antigravity with append flags + 1) ...; 2) ... + protected URL/backtick semicolons
        self.cli(
            "handoff", "--task-dir", str(web_card),
            "--agent", "antigravity", "--status", "in_progress",
            "--done", "1) 升级底栏展示; 2) 检查 https://example.com/a;b=1 与 `echo x; echo y`",
            "--done", "补充单测",
            "--next", "运行完整回归\n收尾结案",
            "--evidence", "typecheck 通过；单测 58/58",
        )
        updated = web_card.read_text(encoding="utf-8")
        meta = dispatch.fields(web_card)
        self.assertEqual(meta["agent"], "antigravity")
        self.assertEqual(meta["created_by"], "gemini-web:main")
        self.assertEqual(meta["updated_by"], "antigravity")
        _, history = dispatch.split_card(updated)
        self.assertRegex(history, r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertRegex(history, r"(?m)^> \[!ad-model\] model\r?\n> `Antigravity`$")
        self.assertNotRegex(history, r"(?m)^### ↳ ")
        self.assertNotIn("**状态变更**", history)
        self.assertNotIn("**验证证据**", history)
        self.assertIn(
            "- 升级底栏展示\n"
            "- 检查 https://example.com/a;b=1 与 `echo x; echo y`\n"
            "- 补充单测",
            history.replace("\n> ", "\n"),
        )

        # 2) Omitted --agent on a gemini-web:* card records the local writer,
        # but closure/review never transfers ownership or overwrites the owner model.
        web_card_2 = self.root / "其他任务" / "ad-7m4p_网页规划无显式端.md"
        web_card_2.write_text(
            web_card_original
            .replace("plan-web-test-1", "plan-web-test-2")
            .replace("ad-9w2k", "ad-7m4p"),
            encoding="utf-8",
        )
        with patch.dict(os.environ, {**AGENT_ENV, "ANTIGRAVITY_CONVERSATION_ID": "conv-123"}):
            self.cli("handoff", "--task-dir", str(web_card_2), "--status", "closed",
                     "--done", "已完成验收", "--review-status", "passed")
        meta2 = dispatch.fields(web_card_2)
        self.assertEqual(meta2["agent"], "gemini-web:main")
        self.assertEqual(meta2["created_by"], "gemini-web:main")
        self.assertEqual(meta2["updated_by"], "antigravity")
        self.assertNotIn("model", meta2)
        _, history2 = dispatch.split_card(web_card_2.read_text(encoding="utf-8"))
        self.assertRegex(history2, r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertRegex(history2, r"(?m)^> \[!ad-model\] model\r?\n> `Antigravity`$")
        self.assertNotRegex(history2, r"(?m)^### ↳ ")
        self.assertNotRegex(history2, r"(?m)^###? gemini-web:main · ")

    def test_agents_registry_precedence_and_aliases(self):
        state = self.root / ".agentdeck" / "state"
        state.mkdir(parents=True, exist_ok=True)
        names = ("agents.example.yaml", "agents.yaml", "agents.local.yaml")
        with patch.object(dispatch, "HUB_ROOT", self.root), patch.dict(os.environ, {
            "AGENTDECK_AGENTS_CONFIG": "", "AGENTDECK_STATE_DIR": "",
        }):
            for i, name in enumerate(names):
                (state / name).write_text(
                    "version: 1\nagents:\n  codex:\n    modelAliases: {default-model: fixture-" + str(i) +
                    "}\n    modelDefaults: {model: default-model, effort: standard}\n",
                    encoding="utf-8",
                )
                self.assertEqual(dispatch.default_model_for_agent("codex"), f"fixture-{i}")
                self.assertEqual(dispatch.default_effort_for_agent("codex"), "standard")
            with patch.dict(os.environ, {"AGENTDECK_AGENTS_CONFIG": str(state / names[0])}):
                self.assertEqual(dispatch.default_model_for_agent("codex"), "fixture-0")

    def test_progress_history_is_newest_first_with_h2_and_on_demand_h3(self):
        self.task_cli("handoff", "--agent", "antigravity", "--model", "Gemini 4 Hydrogen", "--effort", "high", "--log", "第一条交接记录")
        self.task_cli("handoff", "--agent", "antigravity", "--model", "Gemini 4 Hydrogen", "--effort", "high", "--log", "第二条交接记录")
        self.task_cli("subagent", "--agent", "claude", "--model", "deepseek-v4.1-flash", "--effort", "high",
                      "--prompt", "核查列表格式", "--reply", "已完成核查")
        _, history = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
        self.assertLess(history.index("第二条交接记录"), history.index("第一条交接记录"))
        self.assertLess(history.index("第一条交接记录"), history.index("建卡开始执行"))
        normalized = history.replace("\r\n", "\n")
        blocks = [block for block in re.split(r"\n---\n", normalized) if "## " in block]
        self.assertGreaterEqual(len(blocks), 3)
        self.assertRegex(blocks[0], r"(?m)^## \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$")
        self.assertIn("> [!ad-model] model", blocks[0])
        self.assertIn("> `Antigravity` · `Gemini 4 Hydrogen` · `high`", blocks[0])
        self.assertNotIn("> [!ad-model] 协同模型", blocks[0])
        self.assertIn("> [!ad-collab]- 协作过程", blocks[0])
        self.assertRegex(blocks[0], r"> \*\*1\.\*\* `[^`]+` · \*\*Claude Code\*\* \(`deepseek-v4\.1-flash` · `high`\) · 已记录 — 已完成核查")
        # Single or multi-subagent collab keeps the outer layer clean without H3 headings.
        self.assertNotRegex(blocks[0], r"(?m)^### ")
        self.assertIn("> > [!ad-reply]- Reply", blocks[0])
        self.assertNotIn("### ", blocks[1])

        # Attaching a 2nd subagent appends numbered action 2 inside the same [!ad-collab]- block.
        self.task_cli("subagent", "--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "high",
                      "--prompt", "核查单测覆盖", "--reply", "单测已核查")
        _, history2 = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
        top_block = re.split(r"\n---\n", history2.replace("\r\n", "\n"))[0]
        self.assertRegex(top_block, r"> \*\*2\.\*\* `[^`]+` · \*\*Codex\*\* \(`gpt-6\.2-sol` · `high`\) · 已记录 — 单测已核查")
        self.assertNotRegex(top_block, r"(?m)^### ")
        self.assertNotIn("> [!ad-model] 协同模型", top_block)

    def test_web_controller_heading_omits_model_and_effort(self):
        self.assertEqual(dispatch.progress_heading("gemini-web:main", "2026-11-29 12:00:00"), "## 2026-11-29 12:00:00")
        self.assertEqual(dispatch.format_model_callout("gemini-web:main", model="gemini-3-pro", effort="high"),
                         "> [!ad-model] model\n> `Web` · `Gemini`")
        self.assertEqual(dispatch.progress_heading("gemini-web:alt", "2026-11-29 12:05:00"), "## 2026-11-29 12:05:00")

    def test_numbered_constraints_and_acceptance_split_cleanly(self):
        self.task_cli(
            "handoff",
            "--goal", "完成(1) 底层重构；(2) 文档同步",
            "--constraints", "1. 不派生子卡。2. 保持 v4.1 与 127.0.0.1:3847 完整。3. 先 claim 后改。",
            "--acceptance", "1. typecheck 0 errors。2. 全量单测通过。",
        )
        text = self.summary.read_text(encoding="utf-8")
        self.assertIn("> 完成\n> - 底层重构\n> - 文档同步", text)
        self.assertIn("> - 不派生子卡。\n> - 保持 v4.1 与 127.0.0.1:3847 完整。\n> - 先 claim 后改。", text)
        self.assertIn("> - typecheck 0 errors。\n> - 全量单测通过。", text)

    def test_colon_bolding_keeps_times_paths_and_urls_intact(self):
        result = dispatch.brief_items([
            "12:30 开始；单测：21 项通过；路径 C:\\temp 不变；链接 https://example.com/a 保持"
        ])
        self.assertIn("- 12:30 开始", result)
        self.assertNotIn("**12**", result)
        self.assertIn("- **单测**：21 项通过", result)
        self.assertIn("C:\\temp 不变", result)
        self.assertNotIn("**路径", result)
        self.assertIn("https://example.com/a 保持", result)
        self.assertNotIn("**https", result)

    def test_ah_meta_updated_stamp_matches_frontmatter_updated_at(self):
        self.task_cli("handoff", "--log", "时间对齐校验")
        text = self.summary.read_text(encoding="utf-8")
        meta = dispatch.parse_frontmatter(text)[0]
        updated = meta["updated_at"]
        if " " in updated and "T" not in updated:
            expected = updated[5:16]
        else:
            parsed = dt.datetime.fromisoformat(updated.replace("Z", "+00:00"))
            if parsed.tzinfo:
                parsed = parsed.astimezone(dt.timezone(dt.timedelta(hours=8)))
            expected = parsed.strftime("%m-%d %H:%M")
        self.assertIn(f"<b>更新</b> {expected}", text)

    def test_ah_goal_callout_splitting_and_legacy_update(self) -> None:
        single = dispatch.goal_items(["保持单句简短目标，含 https://example.com/?a=1;b=2 与 `x; (1) y`"])
        self.assertEqual(single, "保持单句简短目标，含 https://example.com/?a=1;b=2 与 `x; (1) y`")

        multi = dispatch.goal_items([
            "完成两项统一：(1) 保留 [[ad-3thp_卡|双链;说明]]；(2) 自动拆条并清洗序号"
        ])
        self.assertEqual(
            multi,
            "完成两项统一：\n- 保留 [[ad-3thp_卡|双链;说明]]\n- 自动拆条并清洗序号",
        )

        legacy_card = (
            "---\nstatus: open\n---\n# 任务概览\n\n"
            "<!-- ad:goal -->\n旧卡裸目标文本\n<!-- /ad:goal -->\n"
        )
        updated = dispatch.update_summary_section(
            legacy_card,
            "任务目标与范围",
            ["完成两项：(1) 第一项；(2) 第二项"],
        )
        self.assertIn("<!-- ad:goal -->\n> [!ad-goal] 核心目标\n> 完成两项：\n> - 第一项\n> - 第二项\n<!-- /ad:goal -->", updated)

    def test_handoff_reply_folds_and_downgrades_headings_and_protects_quotes_lists(self) -> None:
        reply_file = self.root / "long_reply.md"
        reply_file.write_text(
            "## 调研结论\n\n- 完成核查\n\n### 细节\n\n```python\n# code comment kept verbatim\nx = 1\n```\n",
            encoding="utf-8",
        )
        self.task_cli(
            "handoff",
            "--status", "in_progress",
            "--log", "- 已完成“保留引号；不拆”；子项\n  - 嵌套（含括号；不拆）\n- 第二条",
            "--reply-file", str(reply_file),
        )
        text = self.summary.read_text(encoding="utf-8")
        _, history = dispatch.split_card(text)
        top_block = re.split(r"\n---\n", history.replace("\r\n", "\n"))[0]
        self.assertIn("> [!ad-reply]- Reply", top_block)
        self.assertIn("> **调研结论**", top_block)
        self.assertIn("> **细节**", top_block)
        self.assertIn("> # code comment kept verbatim", top_block)
        self.assertNotRegex(top_block, r"(?m)^##+ 调研结论")
        self.assertNotRegex(top_block, r"(?m)^> ##+ ")
        self.assertIn("- 已完成“保留引号；不拆”；子项", top_block)
        self.assertIn("  - 嵌套（含括号；不拆）", top_block)

        split_quoted = dispatch.split_progress_items([
            '完成“甲；乙”、"a; b" 与（说明：c；d）以及 (foo(1); bar)；第二项'
        ])
        self.assertEqual(split_quoted, ['完成“甲；乙”、"a; b" 与（说明：c；d）以及 (foo(1); bar)', "第二项"])

    def test_handoff_clears_handoff_pending_and_marks_broadcast_notice_delivered(self) -> None:
        import sqlite3
        db_dir = self.root / ".agentdeck/state"
        db_dir.mkdir(parents=True, exist_ok=True)
        db_path = db_dir / "agentdeck.db"
        conn = sqlite3.connect(str(db_path))
        conn.execute(
            "CREATE TABLE notices (id INTEGER PRIMARY KEY AUTOINCREMENT, recipient_agent TEXT, task_id TEXT, kind TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT)"
        )
        meta = dispatch.fields(self.summary)
        conn.execute(
            "INSERT INTO notices (recipient_agent, task_id, kind, message, created_at) VALUES (NULL, NULL, 'web_handoff', ?, '2026-11-30T01:00:00Z')",
            (json.dumps({"cardCode": meta["code"], "taskId": meta["task_id"]}),),
        )
        conn.commit()
        conn.close()

        patched = dispatch.update_frontmatter(self.summary.read_text(encoding="utf-8"), {"handoff_pending": True})
        self.summary.write_text(patched, encoding="utf-8")
        self.assertIn("handoff_pending: true", self.summary.read_text(encoding="utf-8"))

        with patch.dict(os.environ, {"AGENTDECK_STATE_DIR": str(db_dir)}):
            self.task_cli("handoff", "--status", "in_progress", "--log", "接单执行")
        after_text = self.summary.read_text(encoding="utf-8")
        self.assertNotIn("handoff_pending", after_text)
        self.assertNotIn("staged_commands_count", after_text)

        conn = sqlite3.connect(str(db_path))
        delivered = conn.execute("SELECT delivered_at FROM notices").fetchone()[0]
        conn.close()
        self.assertIsNotNone(delivered)

    def test_infer_caller_metadata_from_env_and_codex_session(self) -> None:
        with patch.dict(os.environ, {
            "AGENTDECK_MODEL": "gemini-4-hydrogen",
            "AGENTDECK_EFFORT": "medium",
        }):
            m, e = dispatch.infer_caller_metadata("antigravity")
            self.assertEqual((m, e), ("gemini-4-hydrogen", "medium"))

        codex_home = Path(self.root) / "codex-home"
        sessions = codex_home / "sessions" / "2026" / "11" / "30"
        sessions.mkdir(parents=True, exist_ok=True)
        thread_id = "01999999-aaaa-bbbb-cccc-1234567890ab"
        (sessions / f"rollout-{thread_id}.jsonl").write_text(
            json.dumps({"type": "turn_context", "payload": {"model": "gpt-6.2-sol", "effort": "high"}}) + "\n",
            encoding="utf-8",
        )
        with patch.dict(os.environ, {"CODEX_HOME": str(codex_home), "CODEX_THREAD_ID": thread_id}, clear=False):
            m, e = dispatch.infer_caller_metadata("codex")
            self.assertEqual((m, e), ("gpt-6.2-sol", "high"))

    def test_preflight_check_structured_alert_and_rollback_anchor(self) -> None:
        # Preflight continues to enforce narrow write scopes for all adapters.
        peak_dt = dispatch.dt.datetime(2026, 11, 30, 17, 30, tzinfo=dispatch.dt.timezone(dispatch.dt.timedelta(hours=8)))
        args = dispatch.argparse.Namespace(
            agent="claude",
            cwd=str(self.root),
            permission_mode="acceptEdits",
            sandbox="read-only",
            scope=[],
        )
        with patch.object(dispatch, "HUB_ROOT", self.root):
            res = dispatch.preflight_check(self.task, args, now=peak_dt, require_scope=True, root=self.root)
            self.assertFalse(res["ok"])
            codes = {i["code"] for i in res["issues"]}
            self.assertIn("ERR_SCOPE_REQUIRED", codes)

        # 2. Structured ad:alert-meta in update_displayed_status
        sample_card = "<!-- ad:alert -->\n<!-- /ad:alert -->\n<!-- ad:status -->\n> [!ad-status] open\n<!-- /ad:status -->"
        updated = dispatch.update_displayed_status(
            sample_card,
            "blocked",
            "failed",
            alert_meta={"code": "ERR_REVIEW_FAILED", "category": "review", "round": 2, "anchor_id": "t1:round-02"},
        )
        self.assertIn("<!-- ad:alert-meta ", updated)
        self.assertIn('"anchor_id": "t1:round-02"', updated)
        self.assertIn("**阻塞类型**：", updated)
        self.assertIn("**恢复建议与回滚锚点**：", updated)
        self.assertIn("<!-- ad:status -->\n> [!ad-status] open", updated)

        # 3. Non-Git rollback anchor capture
        target_file = self.root / "demo.txt"
        target_file.write_text("baseline\n", encoding="utf-8")
        anchor = dispatch.capture_rollback_anchor(
            "task-py-1", 1, self.root, "workspace-write", ["demo.txt"], False, self.root / "raw", root=self.root
        )
        self.assertIsNotNone(anchor)
        assert anchor is not None
        self.assertEqual(anchor["kind"], "fs")
        self.assertEqual(anchor["file_count"], 1)

    def test_antigravity_lightweight_telemetry_and_manifest_defaults(self):
        import sqlite3
        from unittest import mock

        db_dir = self.root / ".agentdeck/state"
        db_dir.mkdir(parents=True, exist_ok=True)
        db_path = db_dir / "agentdeck.db"
        conn = sqlite3.connect(str(db_path))
        try:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS tasks (
                  id TEXT PRIMARY KEY,
                  agent TEXT NOT NULL,
                  prompt TEXT NOT NULL,
                  status TEXT NOT NULL,
                  source_root TEXT,
                  worktree_path TEXT,
                  project_name TEXT,
                  title TEXT,
                  model_override TEXT,
                  effort TEXT,
                  mirror_path TEXT,
                  task_file TEXT NOT NULL,
                  log_path TEXT NOT NULL,
                  result TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS task_runs (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  task_id TEXT NOT NULL,
                  agent TEXT NOT NULL,
                  model TEXT,
                  effort TEXT,
                  model_tier TEXT,
                  resumed INTEGER NOT NULL DEFAULT 0,
                  status TEXT NOT NULL,
                  usage_json TEXT,
                  error TEXT,
                  started_at TEXT NOT NULL,
                  finished_at TEXT
                );
                """
            )
            conn.commit()
        finally:
            conn.close()

        card_dir = self.root / "项目" / "Example Project"
        card_dir.mkdir(parents=True, exist_ok=True)
        card_path = card_dir / "ad-8888_Test.md"
        card_path.write_text("---\ntask_id: task-ag-1\ncode: ad-8888\nproject: null\n---\n", encoding="utf-8")

        with mock.patch.object(dispatch, "HUB_ROOT", self.root):
            dispatch.sync_task_to_agentdeck_db(
                "task-ag-1",
                {"agent": "antigravity", "status": "in_progress", "project": "null", "title": "AG Telemetry"},
                card_path,
            )
            wrote1 = dispatch.record_antigravity_task_run(
                "task-ag-1",
                card_status="in_progress",
                model="",
                effort="",
                prev_updated_at="2026-11-30T14:00:00Z",
                finished_at="2026-11-30T14:05:00Z",
                root=self.root,
            )
            wrote2 = dispatch.record_antigravity_task_run(
                "task-ag-1",
                card_status="in_progress",
                model="",
                effort="",
                prev_updated_at="2026-11-30T14:00:00Z",
                finished_at="2026-11-30T14:05:00Z",
                root=self.root,
            )
            self.assertTrue(wrote1)
            self.assertFalse(wrote2)

        conn = sqlite3.connect(str(db_path))
        try:
            proj = conn.execute("SELECT project_name FROM tasks WHERE id = 'task-ag-1'").fetchone()[0]
            self.assertEqual(proj, "Example Project")
            runs = conn.execute(
                "SELECT agent, model, effort, status, execution_kind, session_id, started_at, finished_at "
                "FROM task_runs WHERE task_id = 'task-ag-1'"
            ).fetchall()
            self.assertEqual(len(runs), 1)
            agent, model, effort, status, kind, session, started, finished = runs[0]
            self.assertEqual((agent, kind, status, session), ("antigravity", "interactive", "running", None))
            self.assertIsNone(model)
            self.assertIsNone(effort)
            self.assertEqual(started, "2026-11-30T14:05:00Z")
            self.assertIsNone(finished)
        finally:
            conn.close()

        manifest = self.root / "sample.run.json"
        dispatch.save_manifest(manifest, {"agent": "codex", "model": "unknown", "effort": "default", "state": "completed", "exit_code": 0})
        saved = json.loads(manifest.read_text(encoding="utf-8"))
        self.assertEqual(saved["model"], "unknown")
        self.assertEqual(saved["effort"], "")
        self.assertTrue(saved["first_pass"])

    def test_batch1_p0_p1_regressions(self) -> None:
        import sqlite3
        from unittest import mock

        # P0-1: non-Git anchor flags complete/truncated and writes round-NN_rollback-anchor.json
        fs_dir = self.root / "fs-scope"
        fs_dir.mkdir(parents=True, exist_ok=True)
        for i in range(105):
            (fs_dir / f"f{i}.txt").write_text(f"{i}\n", encoding="utf-8")
        raw_dir = self.root / ".agentdeck" / "raw" / "by-id" / "t-fs"
        with mock.patch.object(dispatch, "check_git_context", return_value=(False, "")):
            trunc_anchor = dispatch.capture_rollback_anchor(
                "t-fs", 1, fs_dir, "workspace-write", ["."], False, raw_dir, root=self.root,
            )
        self.assertIsNotNone(trunc_anchor)
        assert trunc_anchor is not None
        self.assertTrue(trunc_anchor["truncated"])
        self.assertFalse(trunc_anchor["complete"])
        self.assertTrue((raw_dir / "round-01_rollback-anchor.json").is_file())

        # Git emits NUL-delimited paths and keeps the significant first space.
        git_root = self.root / "git"
        git_root.mkdir()
        for command in (
            ["init"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test"],
        ):
            subprocess.run(["git", *command], cwd=git_root, check=True, capture_output=True,
                           creationflags=dispatch.CREATE_NO_WINDOW)
        first = git_root / "first.py"
        first.write_text("before\n", encoding="utf-8")
        for command in (["add", "first.py"], ["commit", "-m", "baseline"]):
            subprocess.run(["git", *command], cwd=git_root, check=True, capture_output=True,
                           creationflags=dispatch.CREATE_NO_WINDOW)
        first.write_text("after\n", encoding="utf-8")
        git_anchor = dispatch.capture_rollback_anchor(
            "t-git", 2, git_root, "workspace-write", ["first.py"], False, raw_dir, root=self.root,
        )
        assert git_anchor is not None
        self.assertEqual(git_anchor["git_status"], " M first.py\0")
        self.assertEqual(git_anchor["git_status_format"], "porcelain-z")
        self.assertTrue((raw_dir / "round-02_rollback-anchor.json").is_file())

        # P1-08: YAML block list parsing, _merge_card_models without escaping, clean_models_frontmatter
        dirty_card = self.root / "dirty_card.md"
        dirty_card.write_text(
            "---\ntask_id: t-dirty\nmodels:\n"
            "  - '[\"Gemini 4 Hydrogen (Medium)\"]'\n"
            "  - Gemini 4 Hydrogen (Medium)\n"
            "---\n\n# 进展与执行记录\nKeep history byte-identical.\n",
            encoding="utf-8",
        )
        self.assertTrue(dispatch.clean_models_frontmatter(dirty_card))
        cleaned_text = dirty_card.read_text(encoding="utf-8")
        self.assertNotIn('\\"', cleaned_text)
        self.assertIn("Keep history byte-identical.", cleaned_text)
        parsed_meta, _ = dispatch.parse_frontmatter(cleaned_text)
        self.assertEqual(parsed_meta["models"], ["Gemini 4 Hydrogen (Medium)"])
        self.assertEqual(
            dispatch._merge_card_models(parsed_meta["models"], "gpt-6.2-sol"),
            ["Gemini 4 Hydrogen (Medium)", "gpt-6.2-sol"],
        )

        # P1-03 + P1-12: AGENTDECK_STATE_DIR, claims path_pattern overlap, running+worker_pid protection,
        # P0-2 lineage + >=2 no_card children auto ### Subagent N rendering in cmd_handoff
        state_dir = self.root / "custom-state"
        state_dir.mkdir(parents=True, exist_ok=True)
        db_path = state_dir / "agentdeck.db"
        conn = sqlite3.connect(str(db_path))
        conn.executescript(
            """
            CREATE TABLE tasks (
              id TEXT PRIMARY KEY, agent TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
              parent_id TEXT, depth INTEGER NOT NULL DEFAULT 1, session_id TEXT, result TEXT, error TEXT,
              worker_pid INTEGER, source_root TEXT, worktree_path TEXT, project_name TEXT, title TEXT,
              model_override TEXT, observed_model TEXT, model_tier TEXT, effort TEXT,
              mirror_path TEXT, task_file TEXT NOT NULL, log_path TEXT NOT NULL, no_card INTEGER NOT NULL DEFAULT 0,
              reassignments INTEGER NOT NULL DEFAULT 0, handoff_reason TEXT, rework_of TEXT,
              changed_files_json TEXT, permission TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE TABLE task_runs (
              id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, agent TEXT NOT NULL,
              model TEXT, effort TEXT, model_tier TEXT,  resumed INTEGER NOT NULL DEFAULT 0,
              status TEXT NOT NULL, usage_json TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
            );
            CREATE TABLE claims (
              path_pattern TEXT NOT NULL, agent TEXT NOT NULL, task_id TEXT, expires_at TEXT NOT NULL
            );
            """
        )
        now = "2026-12-01T00:00:00Z"
        conn.execute(
            "INSERT INTO claims (path_pattern, agent, task_id, expires_at) VALUES ('src/core/**', 'codex', 'other-task', '2099-01-01T00:00:00Z')"
        )
        conn.execute(
            "INSERT INTO tasks (id, agent, prompt, status, worker_pid, task_file, log_path, created_at, updated_at) "
            "VALUES ('t-live', 'codex', 'live', 'running', 99999, 't.md', 'l.log', ?, ?)",
            (now, now),
        )
        conn.commit()
        conn.close()

        with mock.patch.dict(os.environ, {"AGENTDECK_STATE_DIR": str(state_dir)}, clear=False):
            with mock.patch.object(dispatch, "HUB_ROOT", self.root):
                # P1-03: glob overlap detects conflict on path_pattern
                pf_args = dispatch.argparse.Namespace(
                    agent="codex", cwd=str(self.root),  permission_mode="plan",
                    sandbox="workspace-write", scope=["src/core/tasks.ts"],
                )
                pf = dispatch.preflight_check(self.task, pf_args, root=self.root)
                self.assertIn("ERR_CLAIM_CONFLICT", {i["code"] for i in pf["issues"]})

                # P1-12: sync_task_to_agentdeck_db does not clobber running+worker_pid
                dispatch.sync_task_to_agentdeck_db(
                    "t-live", {"agent": "codex", "status": "completed", "title": "Live"}, self.task / "dummy.md",
                )
                conn = sqlite3.connect(str(db_path))
                self.assertEqual(conn.execute("SELECT status FROM tasks WHERE id = 't-live'").fetchone()[0], "running")

                # P0-2 + Auto ### Subagent N in cmd_handoff
                parent_dir = self.root / "其他任务"
                parent_dir.mkdir(parents=True, exist_ok=True)
                parent_card = parent_dir / "ad-aaaa_Parent.md"
                parent_card.write_text(
                    "---\ncssclasses:\n  - ad-card\nsource: python\ntask_id: plan-parent-1\n"
                    "code: ad-aaaa\ntitle: Parent\nstatus: in_progress\nagent: antigravity\n---\n"
                    "# 任务概览\n\n<!-- ad:status -->\n> [!ad-status] ● 进行中\n<!-- /ad:status -->\n\n"
                    "# 进展与执行记录\n<!-- ad:interactions -->\n\n",
                    encoding="utf-8",
                )
                dispatch.sync_task_to_agentdeck_db(
                    "plan-parent-1", {"agent": "antigravity", "status": "in_progress", "title": "Parent"}, parent_card,
                )
                conn.execute(
                    "INSERT INTO tasks (id, agent, prompt, status, parent_id, depth, no_card, result, session_id, permission, task_file, log_path, created_at, updated_at) "
                    "VALUES ('sub-1', 'claude', 'audit 1', 'completed', 'plan-parent-1', 2, 1, '[DONE_WITH_FOLLOWUPS | REVIEW]\n**FACT**\nAuto child finished.', 'sid-1', 'read-only', 't.md', 'l.log', ?, ?)",
                    (now, now),
                )
                conn.execute(
                    "INSERT INTO tasks (id, agent, prompt, status, parent_id, depth, no_card, result, session_id, permission, reassignments, handoff_reason, task_file, log_path, created_at, updated_at) "
                    "VALUES ('sub-2', 'claude', 'audit 2', 'completed', 'plan-parent-1', 2, 1, 'ok 2', 'sid-2', 'read-only', 1, '429', 't.md', 'l.log', ?, ?)",
                    (now, now),
                )
                conn.execute(
                    "INSERT INTO task_runs (task_id, agent, model, status, started_at, finished_at) VALUES ('sub-2', 'dsh', 'kimi-k3.1-pro', 'failed', ?, ?)",
                    (now, now),
                )
                conn.execute(
                    "INSERT INTO task_runs (task_id, agent, model, status, started_at, finished_at) VALUES ('sub-2', 'claude', 'deepseek-v4.1-flash', 'completed', ?, ?)",
                    (now, now),
                )
                conn.commit()
                conn.close()

                h_args = dispatch.argparse.Namespace(
                    task_dir=str(parent_card), agent=None, status="in_progress", parent="",
                    derived_from=[], depends_on=[], written_file=[], done=["done"], next=["next"],
                    goal="", acceptance="", decisions="", evidence=[], log="summary",
                    reply="", reply_file="", model="Gemini 4 Hydrogen", effort="medium",
                    review_status=None, review_round=None, ack_handoff=False, experiment=[], no_auto_subagents=False,
                )
                with mock.patch.object(dispatch, "OTHER_TASKS_ROOT", parent_dir), \
                     mock.patch.object(dispatch, "PROJECTS_ROOT", self.root / "项目"):
                    dispatch.cmd_handoff(h_args)
                rendered = parent_card.read_text(encoding="utf-8")
                self.assertIn("> [!ad-collab]- 协作过程", rendered)
                self.assertIn("<!-- ad:sub:sub-1 -->", rendered)
                self.assertIn("<!-- ad:sub:sub-2 -->", rendered)
                self.assertRegex(rendered, r"> \*\*1\.\*\* `08:00:00` · \*\*Claude Code\*\* · 完成待续 — Auto child finished\.")
                self.assertRegex(rendered, r"> \*\*2\.\*\* `08:00:00` · \*\*Claude Code\*\* \(`deepseek-v4\.1-flash`\) · 已完成 — ok 2")
                self.assertNotRegex(rendered, r"(?m)^### Subagent \d+$")
                self.assertNotIn('<div class="ad-receipt"', rendered)
                self.assertIn("> > [DONE_WITH_FOLLOWUPS | REVIEW]", rendered)
                self.assertIn("转派", rendered)
                self.assertIn("sid-1", rendered)
                self.assertIn("sid-2", rendered)
                self.assertGreaterEqual(rendered.count("[!ad-trace]- 执行细节"), 2)

    def test_subagent_child_task_id_backfill(self) -> None:
        import sqlite3
        from unittest import mock

        with mock.patch.dict(os.environ, {"AGENTDECK_STATE_DIR": str(self.root / ".agentdeck/state")}):
            db_dir = self.root / ".agentdeck/state"
            db_dir.mkdir(parents=True, exist_ok=True)
            db_path = db_dir / "agentdeck.db"
            conn = sqlite3.connect(str(db_path))
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS tasks (
                  id TEXT PRIMARY KEY, agent TEXT, status TEXT, prompt TEXT, result TEXT, error TEXT,
                  session_id TEXT, model_override TEXT, observed_model TEXT, model_tier TEXT, effort TEXT,
                  permission TEXT, worktree_path TEXT, reassignments INTEGER, handoff_reason TEXT,
                  rework_of TEXT, changed_files_json TEXT, log_path TEXT, created_at TEXT,
                  parent_id TEXT, no_card INTEGER, source_root TEXT, project_name TEXT,
                  title TEXT, mirror_path TEXT, task_file TEXT, updated_at TEXT
                );
                CREATE TABLE IF NOT EXISTS task_runs (
                  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, agent TEXT, model TEXT,
                  effort TEXT, model_tier TEXT, status TEXT, started_at TEXT, finished_at TEXT,
                  usage_json TEXT, error TEXT
                );
                """
            )
            now = "2026-12-06T16:30:37.721Z"
            conn.execute(
                "INSERT INTO tasks (id, agent, status, prompt, observed_model, permission, log_path, created_at) "
                "VALUES ('child-bf-1', 'codex', 'running', 'Backfilled prompt text', 'initial-model', 'read-only', '', ?)",
                (now,),
            )
            conn.execute(
                "INSERT INTO task_runs (task_id, agent, status, started_at) "
                "VALUES ('child-bf-1', 'codex', 'running', ?)",
                (now,),
            )
            conn.commit()
            conn.close()

            self.task_cli("handoff", "--status", "in_progress", "--log", "Controller round")
            with sqlite3.connect(str(db_path)) as check:
                row = check.execute("SELECT status, mirror_path FROM tasks WHERE id=?",
                                    (dispatch.fields(self.task)["task_id"],)).fetchone()
                self.assertEqual(row, ("running", self.task.relative_to(self.root).as_posix()))
            check.close()
            s_args = dispatch.argparse.Namespace(
                task_dir=str(self.summary),
                agent="",
                child_task_id="child-bf-1",
                model="",
                effort="",
                prompt="",
                prompt_file="",
                reply="",
                reply_file="",
                trace="",
                trace_file="",
            )
            with mock.patch.object(dispatch, "HUB_ROOT", self.root):
                dispatch.cmd_subagent(s_args)
            running = self.summary.read_text(encoding="utf-8")
            self.assertIn("> [!ad-collab]- 协作过程", running)
            self.assertRegex(running, r"> \*\*1\.\*\* `00:30:37` · \*\*Codex\*\* \(`initial-model`\) · 执行中 — 子 Agent 正在执行中。")
            self.assertRegex(running, r"\*\*执行边界\*\*：[^\n]+ · `running`")
            self.assertNotIn("exit 1", running)
            self.assertIn("`initial-model`", running)
            self.assertNotRegex(running, r"(?m)^### Subagent \d+$")
            self.assertNotIn('<div class="ad-receipt"', running)
            self.task_cli("handoff", "--status", "in_progress", "--log", "Newer controller round")

            with sqlite3.connect(str(db_path)) as conn:
                conn.execute(
                    "UPDATE tasks SET status='completed', result=?, session_id='sid-bf-1', observed_model='gpt-6.2-sol', "
                    "effort='high', changed_files_json=? WHERE id='child-bf-1'",
                    ('[DONE | READ-ONLY AUDIT]\n**FACT**\nBackfilled reply text\nFull audit evidence.', '["src/a.ts"]'),
                )
                conn.execute(
                    "UPDATE task_runs SET status='completed', finished_at=?, usage_json=? WHERE task_id='child-bf-1'",
                    ("2026-12-07T00:30:40.021+08:00", '{"inputTokens":123,"cachedInputTokens":45,"outputTokens":67}'),
                )
            conn.close()
            with mock.patch.object(dispatch, "HUB_ROOT", self.root):
                dispatch.cmd_subagent(s_args)
            rendered = self.summary.read_text(encoding="utf-8")
            self.assertIn("> [!ad-collab]- 协作过程", rendered)
            self.assertRegex(rendered, r"> \*\*1\.\*\* `00:30:37` · \*\*Codex\*\* \(`gpt-6\.2-sol` · `high`\) · 已完成 — Backfilled reply text")
            self.assertNotIn("`initial-model`", rendered)
            self.assertNotRegex(rendered, r"(?m)^### Subagent \d+$")
            self.assertNotIn('<div class="ad-receipt"', rendered)
            self.assertIn("<!-- ad:sub:child-bf-1 -->", rendered)
            _, rendered_history = dispatch.split_card(rendered)
            newer, older = rendered_history.split("\n---\n", 1)
            self.assertIn("Newer controller round", newer)
            self.assertNotIn("<!-- ad:sub:child-bf-1 -->", newer)
            self.assertIn("Controller round", older)
            self.assertIn("<!-- ad:sub:child-bf-1 -->", older)
            self.assertIn("Backfilled prompt text", rendered)
            self.assertIn("> > [DONE | READ-ONLY AUDIT]\n> > **FACT**", rendered)
            self.assertIn("> > Full audit evidence.", rendered)
            self.assertIn("输入 `123`（缓存命中 `45`）· 输出 `67` tokens", rendered)
            self.assertIn("`exit 0 · 2.3s`", rendered)
            self.assertIn("sid-bf-1", rendered)
            # Re-running cmd_subagent with the same child_task_id must be idempotent.
            with mock.patch.object(dispatch, "HUB_ROOT", self.root):
                dispatch.cmd_subagent(s_args)
            rendered_again = self.summary.read_text(encoding="utf-8")
            self.assertEqual(rendered_again, rendered)
            self.assertEqual(rendered_again.count("<!-- ad:sub:child-bf-1 -->"), 1)
            self.assertNotIn("### Subagent 2", rendered_again)

    def test_subagent_refreshes_a_second_receipt_in_place(self):
        self.task_cli("handoff", "--status", "in_progress", "--log", "Controller round")
        child = {"id": "child-review", "agent": "claude", "status": "completed", "prompt": "Review the changes",
                 "result": "[DONE_WITH_FOLLOWUPS | AUDIT]\nInitial findings."}
        args = dispatch.build_parser().parse_args(["subagent", "--task-dir", str(self.summary), "--child-task-id", child["id"]])
        with patch.object(dispatch, "HUB_ROOT", self.root), patch.object(dispatch, "load_child_task_record", return_value=child):
            self.assertEqual(dispatch.cmd_subagent(args), 0)
            first_text = self.summary.read_text(encoding="utf-8")
            self.assertIn("> [!ad-collab]- 协作过程", first_text)
            self.assertRegex(first_text, r"> \*\*1\.\*\* (?:`[^`]+` · )?\*\*Claude Code\*\* · 完成待续 — Initial findings\.")
            child["result"] = "[DONE | RE-VERIFY]\nFindings resolved."
            self.assertEqual(dispatch.cmd_subagent(args), 0)
        rendered = self.summary.read_text(encoding="utf-8")
        self.assertRegex(rendered, r"> \*\*1\.\*\* (?:`[^`]+` · )?\*\*Claude Code\*\* · 已完成 — Findings resolved\.")
        self.assertIn("> > [DONE | RE-VERIFY]", rendered)
        self.assertNotIn("Initial findings.", rendered)
        self.assertEqual(rendered.count("<!-- ad:sub:child-review -->"), 1)
        self.assertNotRegex(rendered, r"(?m)^### Subagent \d+$")
        self.assertNotIn('<div class="ad-receipt"', rendered)

    def test_inline_child_refresh_renders_clean_failure_and_keeps_controller_content(self):
        child = {
            "id": "child-inline", "agent": "claude", "status": "failed", "prompt": "Inspect the model",
            "error": "claude exited with code 1. See ../../../runs/dispatch.jsonl.log. API Error: 400 Invalid model.",
        }
        args = dispatch.build_parser().parse_args(["subagent", "--task-dir", str(self.summary), "--child-task-id", child["id"]])
        for previous_summary in ("", dispatch.format_child_status_summary("", status="running")):
            with self.subTest(previous_summary=bool(previous_summary)):
                summary, _ = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
                history = "\n\n".join(filter(None, (
                    "## 2026-12-06 16:30:00",
                    "> [!ad-model] 协同模型\n> - **总控**：`Codex`\n> - **Subagent 1**：`Claude Code` · `…`",
                    "- Controller progress.",
                    previous_summary,
                    "<!-- ad:sub:child-inline -->",
                    "> [!ad-dispatch]- Prompt\n> Old prompt.",
                    "> [!ad-reply]- Reply\n> Old reply.",
                    "> [!ad-trace]- 过程细节\n> Old trace.",
                    "Other round content.",
                )))
                self.summary.write_text(dispatch.join_card(summary, history), encoding="utf-8")
                with patch.object(dispatch, "HUB_ROOT", self.root), patch.object(dispatch, "load_child_task_record", return_value=child):
                    self.assertEqual(dispatch.cmd_subagent(args), 0)
                rendered = self.summary.read_text(encoding="utf-8")
                self.assertRegex(rendered, r'<div class="ad-receipt" data-status="failed">[^\n]+</div>\n\nAPI Error: 400 Invalid model\.\n')
                self.assertIn('<span class="ad-receipt-mode">EXEC</span>', rendered)
                self.assertIn("> - **Subagent 1**：`Claude Code` · `×`", rendered)
                self.assertIn("`exit 1`", rendered)
                self.assertIn("Controller progress.", rendered)
                self.assertIn("Other round content.", rendered)
                self.assertNotIn("Old trace.", rendered)
                self.assertNotIn('data-status="running"', rendered)
                self.assertNotIn("### Subagent", rendered)
                self.assertEqual(rendered.count("<!-- ad:sub:child-inline -->"), 1)

    def test_format_duration_seconds_supports_iso_offsets_and_legacy_timestamps(self):
        for start, finish, expected in (
            ("2026-12-06T16:30:37.721Z", "2026-12-06T16:30:39.041Z", "1.3s"),
            ("2026-12-06T16:30:37.721Z", "2026-12-07T00:30:39.041+08:00", "1.3s"),
            ("2026-12-06 16:30:37", "2026-12-06 16:30:39", "2.0s"),
            ("2026-12-06T16:30:37.721Z", "", ""),
        ):
            with self.subTest(start=start, finish=finish):
                self.assertEqual(dispatch._format_duration_seconds(start, finish), expected)

    def test_reference_config_is_model_neutral_and_web_single_subagent_renders(self):
        for agent in ("codex", "claude", "antigravity", "dsh"):
            self.assertEqual(dispatch.default_model_for_agent(agent), "")
            self.assertEqual(dispatch.default_effort_for_agent(agent), "")

        manifest = self.root / "ssot.run.json"
        dispatch.save_manifest(manifest, {"agent": "claude", "model": "", "effort": "", "state": "starting"})
        self.assertEqual(json.loads(manifest.read_text(encoding="utf-8"))["model"], "")

        web_history = (
            "## 2026-12-01 20:57:12\n\n"
            "> [!ad-model] model\n"
            "> `Web` · `Gemini`\n\n"
            "- 远程下发单子任务\n"
        )
        updated = dispatch.attach_subagent_structured(
            web_history,
            sub_agent="Codex",
            sub_model="gpt-6.2-sol",
            sub_effort="high",
            sub_summary="- 单子任务完成",
            callouts=[
                "<!-- ad:sub:web-sub-1 -->",
                dispatch.to_callout("ad-dispatch", "Prompt", "Check file", True).rstrip(),
                dispatch.to_callout("ad-reply", "Reply", "Checked ok", True).rstrip(),
            ],
        )
        self.assertIn("> [!ad-model] model\n> `Web` · `Gemini`", updated)
        self.assertIn("> [!ad-collab]- 协作过程", updated)
        self.assertRegex(updated, r"> \*\*1\.\*\* `[^`]+` · \*\*Codex\*\* \(`gpt-6\.2-sol` · `high`\) · 已记录 — 单子任务完成")
        self.assertIn("<!-- ad:sub:web-sub-1 -->", updated)
        self.assertNotIn("### Subagent 1", updated)

    def test_handoff_attachment_callout_preserves_verbatim_lines_and_code_fence(self) -> None:
        latex_file = self.root / "report.tex"
        latex_file.write_text(
            "  % indented header\n\\documentclass{article}\n\n```nested\nx = 1\n```\n",
            encoding="utf-8",
        )
        self.task_cli(
            "handoff",
            "--status", "in_progress",
            "--log", "- 归档对比报告 LaTeX 源码",
            "--attachment-title", "实验对比报告 LaTeX 源码（点击展开）",
            "--attachment-file", str(latex_file),
            "--attachment-lang", "latex",
        )
        text = self.summary.read_text(encoding="utf-8")
        _, history = dispatch.split_card(text)
        top_block = re.split(r"\n---\n", history.replace("\r\n", "\n"))[0]
        self.assertIn("> [!ad-attachment]- 实验对比报告 LaTeX 源码（点击展开）", top_block)
        self.assertIn("> ````latex\n>   % indented header\n> \\documentclass{article}\n>\n> ```nested\n> x = 1\n> ```\n> ````", top_block)
        self.assertNotIn("> -   % indented header", top_block)

        self.task_cli(
            "handoff",
            "--attachment-title", "纯文本配置片段",
            "--attachment", "  key: value\n\n  nested: true\n",
        )
        text2 = self.summary.read_text(encoding="utf-8")
        _, history2 = dispatch.split_card(text2)
        top_block2 = re.split(r"\n---\n", history2.replace("\r\n", "\n"))[0]
        self.assertIn("- 已归档完整文本附件，详见下方折叠记录。", top_block2)
        self.assertIn("> [!ad-attachment]- 纯文本配置片段\n>   key: value\n>\n>   nested: true", top_block2)

        with self.assertRaises(ValueError):
            dispatch.format_attachment_callout("Title", "   \n  ")
        with self.assertRaises(ValueError):
            dispatch.format_attachment_callout("Title", "ok", "bad lang")

    def _create_execution_db(self) -> Path:
        import sqlite3
        db_path = self.root / ".agentdeck" / "state" / "agentdeck.db"
        db_path.parent.mkdir(parents=True, exist_ok=True)
        schema = (Path(__file__).parent / "core" / "src" / "db" / "schema.sql").read_text(encoding="utf-8")
        conn = sqlite3.connect(str(db_path))
        try:
            conn.executescript(schema)
            conn.execute("UPDATE schema_info SET version = 29")
            conn.commit()
        finally:
            conn.close()
        return db_path

    def _insert_execution_claim(
        self,
        db_path: Path,
        claim_id: str,
        owner_key: str,
        agent: str,
        task_id: str | None,
        card_ref: str | None,
        path_pattern: str,
        run_id: int | None = None,
        expires_at: str = "2099-01-01T00:00:00Z",
    ) -> None:
        import sqlite3
        conn = sqlite3.connect(str(db_path))
        try:
            cols = {row[1] for row in conn.execute("PRAGMA table_info(claims)").fetchall()}
            values = [
                claim_id, owner_key, agent, task_id, card_ref, path_pattern, "test",
                "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", expires_at,
            ]
            if "execution_run_id" in cols:
                conn.execute(
                    "INSERT INTO claims (id, owner_key, agent, task_id, card_ref, path_pattern, intent, "
                    "created_at, heartbeat_at, expires_at, execution_run_id) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (*values, run_id),
                )
            else:
                conn.execute(
                    "INSERT INTO claims (id, owner_key, agent, task_id, card_ref, path_pattern, intent, "
                    "created_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    values,
                )
            conn.commit()
        finally:
            conn.close()

    def test_stale_finish_after_reopen_preserves_new_run_and_lease(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_AGENT": "codex", "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
        with patch.dict(os.environ, env):
            card = Path(self.cli(
                "init", "--title", "重开后旧结束事件隔离", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            meta = dispatch.fields(card)
            task_id, card_code = meta["task_id"], meta["code"]

            def event(name: str, *extra: str) -> dict:
                return json.loads(self.cli(
                    "execution", "--task-dir", str(card), "--event", name,
                    "--agent", "codex", "--session-id", "sess-reopen", *extra,
                ).stdout)

            a = event("start")
            self.assertTrue(a["created"])
            finished_a = event("finish", "--run-id", str(a["run_id"]))
            self.assertEqual((finished_a["finished"], finished_a["released_claims"]), (1, 0))
            b = event("start")
            self.assertNotEqual(b["run_id"], a["run_id"])
            self._insert_execution_claim(
                db_path, "c-b", "agent:codex/sess-reopen", "codex", task_id, card_code,
                "src/reopen.ts", run_id=b["run_id"],
            )

            stale_finish = event("finish", "--run-id", str(a["run_id"]))
            for extra in [("--session-id", "wrong"), ("--agent", "dsh"), ("--kind", "dispatch")]:
                with self.subTest(identity=extra):
                    self.assertEqual(event("activity", "--run-id", str(b["run_id"]), *extra)["updated"], 0)
            self.assertEqual(event("activity")["updated"], 0)
            self.assertEqual(event("finish")["finished"], 0)
            self.assertEqual(event("activity", "--run-id", str(b["run_id"]))["updated"], 1)
            self.assertEqual((stale_finish["finished"], stale_finish["released_claims"]), (0, 0))
            stale_activity = event("activity", "--run-id", str(a["run_id"]))
            self.assertEqual(stale_activity["updated"], 0)
            conn = sqlite3.connect(str(db_path))
            try:
                self.assertEqual(
                    conn.execute("SELECT status FROM task_runs WHERE id = ?", (b["run_id"],)).fetchone()[0],
                    "running",
                )
                self.assertEqual(
                    conn.execute("SELECT COUNT(*) FROM claims WHERE id = 'c-b'").fetchone()[0],
                    1,
                    "B's lease must still block conflicting writes",
                )
            finally:
                conn.close()

            before = card.read_bytes()
            delivery = ("handoff", "--task-dir", str(card), "--status", "completed",
                        "--session-id", "sess-reopen", "--done", "First.", "--done", "Second.")
            for flags in [(), ("--run-id", str(a["run_id"]))]:
                self.cli(*delivery, *flags, returncode=1)
                self.assertEqual(card.read_bytes(), before)
            self.cli(*delivery, "--run-id", str(b["run_id"]))
            self.assertIn("> - First.\n> - Second.", card.read_text(encoding="utf-8"))
            duplicate_finish = event("finish", "--run-id", str(b["run_id"]))
            self.assertEqual((duplicate_finish["finished"], duplicate_finish["released_claims"]), (0, 0))
            conn = sqlite3.connect(str(db_path))
            try:
                self.assertEqual(
                    conn.execute("SELECT COUNT(*) FROM claims WHERE id = 'c-b'").fetchone()[0], 0,
                )
                self.assertEqual(
                    conn.execute("SELECT status FROM task_runs WHERE id = ?", (b["run_id"],)).fetchone()[0],
                    "completed",
                )
            finally:
                conn.close()

    def test_interactive_missing_session_finish_preserves_dispatch_and_worker_lease(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_AGENT": "codex", "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
        with patch.dict(os.environ, env):
            card = Path(self.cli(
                "init", "--title", "缺失会话不跨界清理", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            meta = dispatch.fields(card)
            task_id, card_code = meta["task_id"], meta["code"]
            started = dispatch._iso_utc()
            conn = sqlite3.connect(str(db_path))
            try:
                inserted = conn.execute(
                    "INSERT INTO task_runs (task_id, agent, status, started_at, execution_kind, "
                    "session_id, last_activity_at) VALUES (?, 'codex', 'running', ?, 'dispatch', NULL, ?)",
                    (task_id, started, started),
                )
                dispatch_run_id = int(inserted.lastrowid)
                conn.commit()
            finally:
                conn.close()
            conn = sqlite3.connect(str(db_path))
            try:
                legacy = conn.execute(
                    "INSERT INTO task_runs (task_id, agent, status, started_at, execution_kind, "
                    "session_id, last_activity_at) VALUES (?, 'codex', 'running', ?, NULL, NULL, ?)",
                    (task_id, started, started),
                )
                legacy_run_id = int(legacy.lastrowid)
                conn.commit()
            finally:
                conn.close()
            self._insert_execution_claim(
                db_path, "c-worker", f"task:{task_id}", "codex", task_id, card_code,
                "src/worker.ts", run_id=dispatch_run_id,
            )
            res = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "finish",
                "--agent", "codex", "--kind", "interactive",
            ).stdout)
            self.assertEqual((res["finished"], res["released_claims"]), (0, 0))
            conn = sqlite3.connect(str(db_path))
            try:
                self.assertEqual(
                    conn.execute("SELECT status FROM task_runs WHERE id = ?", (dispatch_run_id,)).fetchone()[0],
                    "running",
                )
                self.assertEqual(
                    conn.execute("SELECT status FROM task_runs WHERE id = ?", (legacy_run_id,)).fetchone()[0],
                    "running",
                    "legacy unknown run must not be guessed by an interactive finish",
                )
                self.assertEqual(
                    conn.execute("SELECT COUNT(*) FROM claims WHERE id = 'c-worker'").fetchone()[0],
                    1,
                )
            finally:
                conn.close()
            # Legitimate dispatch cleanup uses the verified run ID and kind.
            cleanup = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "finish",
                "--agent", "codex", "--kind", "dispatch", "--run-id", str(dispatch_run_id),
            ).stdout)
            self.assertEqual((cleanup["finished"], cleanup["released_claims"]), (1, 1))
            duplicate = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "finish",
                "--agent", "codex", "--kind", "dispatch", "--run-id", str(dispatch_run_id),
            ).stdout)
            self.assertEqual((duplicate["finished"], duplicate["released_claims"]), (0, 0))
            conn = sqlite3.connect(str(db_path))
            try:
                self.assertEqual(
                    conn.execute("SELECT status FROM task_runs WHERE id = ?", (dispatch_run_id,)).fetchone()[0],
                    "completed",
                )
                self.assertEqual(
                    conn.execute("SELECT status FROM task_runs WHERE id = ?", (legacy_run_id,)).fetchone()[0],
                    "running",
                )
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM claims WHERE id = 'c-worker'").fetchone()[0], 0)
            finally:
                conn.close()

    def test_finish_identity_matrix_and_session_isolation(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_AGENT": "codex", "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
        with patch.dict(os.environ, env):
            card1 = Path(self.cli(
                "init", "--title", "身份隔离一", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            card2 = Path(self.cli(
                "init", "--title", "身份隔离二", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            meta1, meta2 = dispatch.fields(card1), dispatch.fields(card2)
            run1 = json.loads(self.cli(
                "execution", "--task-dir", str(card1), "--event", "start",
                "--agent", "codex", "--session-id", "s1",
            ).stdout)
            run2 = json.loads(self.cli(
                "execution", "--task-dir", str(card1), "--event", "start",
                "--agent", "codex", "--session-id", "s2",
            ).stdout)
            run3 = json.loads(self.cli(
                "execution", "--task-dir", str(card2), "--event", "start",
                "--agent", "codex", "--session-id", "s1",
            ).stdout)
        task1, task2 = meta1["task_id"], meta2["task_id"]
        self._insert_execution_claim(
            db_path, "c-s1-t1", "agent:codex/s1", "codex", task1, meta1["code"], "src/a.ts", run_id=run1["run_id"],
        )
        self._insert_execution_claim(
            db_path, "c-s2-t1", "agent:codex/s2", "codex", task1, meta1["code"], "src/b.ts", run_id=run2["run_id"],
        )
        self._insert_execution_claim(
            db_path, "c-s1-t2", "agent:codex/s1", "codex", task2, meta2["code"], "src/c.ts", run_id=run3["run_id"],
        )
        with patch.dict(os.environ, env):
            mismatches = [
                dict(agent="claude", session_id="s1", run_id=run1["run_id"]),
                dict(agent="codex", session_id="wrong", run_id=run1["run_id"]),
                dict(agent="codex", session_id="s1", run_id=run2["run_id"]),
                dict(agent="codex", session_id="s2", run_id=run1["run_id"]),
                dict(agent="codex", session_id="s1", run_id=999999),
                dict(agent="", session_id="s1", run_id=run1["run_id"]),
            ]
            for values in mismatches:
                result = dispatch.execution_event_db(
                    task1, "finish", execution_kind="interactive", root=self.root, **values,
                )
                self.assertFalse(result["ok"], values)
                self.assertEqual((result["finished"], result["released_claims"]), (0, 0), values)
            wrong_task = dispatch.execution_event_db(
                task2, "finish", agent="codex", session_id="s1", run_id=run1["run_id"],
                execution_kind="interactive", root=self.root,
            )
            self.assertFalse(wrong_task["ok"])
            self.assertEqual((wrong_task["finished"], wrong_task["released_claims"]), (0, 0))
            # s1 ends task1 only; s2 on task1 and s1 on task2 remain.
            first = dispatch.execution_event_db(
                task1, "finish", agent="codex", session_id="s1", run_id=run1["run_id"],
                execution_kind="interactive", root=self.root,
            )
        self.assertEqual((first["finished"], first["released_claims"]), (1, 1))
        conn = sqlite3.connect(str(db_path))
        try:
            claims = [row[0] for row in conn.execute("SELECT id FROM claims ORDER BY id").fetchall()]
            self.assertEqual(claims, ["c-s1-t2", "c-s2-t1"])
            statuses = dict(conn.execute(
                "SELECT id, status FROM task_runs WHERE id IN (?, ?, ?)",
                (run1["run_id"], run2["run_id"], run3["run_id"]),
            ).fetchall())
            self.assertEqual(statuses, {run1["run_id"]: "completed", run2["run_id"]: "running", run3["run_id"]: "running"})
        finally:
            conn.close()
        with patch.dict(os.environ, env):
            second = dispatch.execution_event_db(
                task1, "finish", agent="codex", session_id="s2", run_id=run2["run_id"],
                execution_kind="interactive", root=self.root,
            )
            third = dispatch.execution_event_db(
                task2, "finish", agent="codex", session_id="s1", run_id=run3["run_id"],
                execution_kind="interactive", root=self.root,
            )
            duplicate = dispatch.execution_event_db(
                task1, "finish", agent="codex", session_id="s1", run_id=run1["run_id"],
                execution_kind="interactive", root=self.root,
            )
        self.assertEqual((second["finished"], second["released_claims"]), (1, 1))
        self.assertEqual((third["finished"], third["released_claims"]), (1, 1))
        self.assertEqual((duplicate["finished"], duplicate["released_claims"]), (0, 0))
        conn = sqlite3.connect(str(db_path))
        try:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM claims").fetchone()[0], 0)
            self.assertEqual(
                [row[0] for row in conn.execute("SELECT status FROM task_runs ORDER BY id").fetchall()],
                ["completed", "completed", "completed"],
            )
        finally:
            conn.close()

    def test_transfer_blocked_and_completion_keep_other_sessions_and_live_worker(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_AGENT": "codex", "AGENTDECK_SESSION_ID": "s1", "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
        with patch.dict(os.environ, env):
            card = Path(self.cli(
                "init", "--title", "转移与收尾隔离", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            meta = dispatch.fields(card)
            task_id, card_code = meta["task_id"], meta["code"]
            s1 = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "start",
                "--agent", "codex", "--session-id", "s1",
            ).stdout)
            s2 = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "start",
                "--agent", "codex", "--session-id", "s2",
            ).stdout)
            started = dispatch._iso_utc()
            conn = sqlite3.connect(str(db_path))
            try:
                worker = conn.execute(
                    "INSERT INTO task_runs (task_id, agent, status, started_at, execution_kind, "
                    "session_id, last_activity_at) VALUES (?, 'codex', 'running', ?, 'dispatch', NULL, ?)",
                    (task_id, started, started),
                )
                worker_run_id = int(worker.lastrowid)
                conn.commit()
            finally:
                conn.close()
            self._insert_execution_claim(
                db_path, "c-s1", "agent:codex/s1", "codex", task_id, card_code, "src/s1.ts", run_id=s1["run_id"],
            )
            self._insert_execution_claim(
                db_path, "c-s2", "agent:codex/s2", "codex", task_id, card_code, "src/s2.ts", run_id=s2["run_id"],
            )
            self._insert_execution_claim(
                db_path, "c-worker", f"task:{task_id}", "codex", task_id, card_code, "src/worker.ts",
                run_id=worker_run_id,
            )
            # Explicit transfer by s1's writer ends only s1's own session lease/run.
            self.cli("handoff", "--task-dir", str(card), "--agent", "claude", "--status", "in_progress")
            self.assertEqual(dispatch.fields(card)["agent"], "claude")
            for event_args, env_patch in [
                (("--status", "blocked"), {"AGENTDECK_AGENT": "claude", "AGENTDECK_SESSION_ID": "s-new"}),
                (("--status", "async"), {"AGENTDECK_AGENT": "claude", "AGENTDECK_SESSION_ID": "s-new"}),
                (("--status", "completed", "--done", "completed with live worker"), {"AGENTDECK_AGENT": "claude", "AGENTDECK_SESSION_ID": "s-new"}),
            ]:
                with patch.dict(os.environ, {**env, **env_patch, "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}):
                    self.cli("handoff", "--task-dir", str(card), *event_args)
            conn = sqlite3.connect(str(db_path))
            try:
                claims = [row[0] for row in conn.execute("SELECT id FROM claims ORDER BY id").fetchall()]
                self.assertEqual(claims, ["c-s2", "c-worker"])
                statuses = dict(conn.execute(
                    "SELECT id, status FROM task_runs WHERE id IN (?, ?, ?)",
                    (s1["run_id"], s2["run_id"], worker_run_id),
                ).fetchall())
                self.assertEqual(statuses, {
                    s1["run_id"]: "completed", s2["run_id"]: "running", worker_run_id: "running",
                })
                self.assertEqual(dispatch.fields(card)["status"], "completed")
            finally:
                conn.close()

        self.assertEqual(
            dispatch.card_lifecycle({"status": "blocked", "needs_decision": "true"})["reason"],
            "decision",
        )
        self.assertEqual(
            dispatch.card_lifecycle({"status": "in_progress", "blocked": "true", "needs_decision": "true"})["reason"],
            "decision",
        )
        self.assertEqual(
            dispatch.card_lifecycle({"status": "in_progress", "async": "true"})["group"],
            "async",
        )

    def test_expiry_boundaries_and_sustained_activity_without_real_time(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_AGENT": "codex", "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
        with patch.dict(os.environ, env):
            card = Path(self.cli(
                "init", "--title", "过期边界", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            task_id = dispatch.fields(card)["task_id"]

            def at(minutes: float) -> str:
                return (dt.datetime(2026, 6, 1, tzinfo=dt.timezone.utc) + dt.timedelta(minutes=minutes)).isoformat()

            with patch.dict(os.environ, env):
                started = dispatch.execution_event_db(
                    task_id, "start", agent="codex", session_id="s", root=self.root, now=at(0),
                )
                boundary = dispatch.execution_event_db(
                    task_id, "activity", agent="codex", session_id="s", run_id=started["run_id"],
                    root=self.root, now=at(15),
                )
                expired = dispatch.execution_event_db(
                    task_id, "activity", agent="codex", session_id="s", run_id=started["run_id"],
                    root=self.root, now=at(30 + 1 / 60),
                )
                resumed = dispatch.execution_event_db(
                    task_id, "start", agent="codex", session_id="s", root=self.root, now=at(31),
                )
                # Sustained activity over 42 minutes, each gap under 15 minutes.
                updates = [
                    dispatch.execution_event_db(
                        task_id, "activity", agent="codex", session_id="s", run_id=resumed["run_id"],
                        root=self.root, now=at(45),
                    ),
                    dispatch.execution_event_db(
                        task_id, "activity", agent="codex", session_id="s", run_id=resumed["run_id"],
                        root=self.root, now=at(59),
                    ),
                    dispatch.execution_event_db(
                        task_id, "activity", agent="codex", session_id="s", run_id=resumed["run_id"],
                        root=self.root, now=at(73),
                    ),
                ]
                after_silence = dispatch.execution_event_db(
                    task_id, "activity", agent="codex", session_id="s", run_id=resumed["run_id"],
                    root=self.root, now=at(88 + 1 / 60),
                )
        self.assertEqual(boundary["updated"], 1)
        self.assertEqual(expired["updated"], 0)
        self.assertNotEqual(resumed["run_id"], started["run_id"])
        self.assertEqual([item["updated"] for item in updates], [1, 1, 1])
        self.assertEqual(after_silence["updated"], 0)
        conn = sqlite3.connect(str(db_path))
        try:
            self.assertEqual(
                conn.execute("SELECT status FROM task_runs WHERE id = ?", (started["run_id"],)).fetchone()[0],
                "failed",
            )
            self.assertEqual(
                conn.execute("SELECT status FROM task_runs WHERE id = ?", (resumed["run_id"],)).fetchone()[0],
                "running",
            )
        finally:
            conn.close()

    def test_codex_and_dsh_execution_cli_record_real_identity_and_runs(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        for agent, session_var, session_value in [
            ("codex", "AGENTDECK_SESSION_ID", "codex-real-session"),
            ("dsh", "DSH_SESSION_ID", "dsh-real-session"),
        ]:
            env = {**AGENT_ENV, "AGENTDECK_AGENT": agent, session_var: session_value,
                   "AGENTDECK_SESSION_ID": session_value, "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
            with patch.dict(os.environ, env):
                card = Path(self.cli(
                    "init", "--title", f"{agent} 执行入口", "--workspace", str(self.root), "--agent", agent,
                ).stdout.strip())
                task_id = dispatch.fields(card)["task_id"]
                start = json.loads(self.cli(
                    "execution", "--task-dir", str(card), "--event", "start", "--agent", agent,
                ).stdout)
                self.assertTrue(start["ok"] and start["created"])
                activity = json.loads(self.cli(
                    "execution", "--task-dir", str(card), "--event", "activity",
                    "--agent", agent, "--run-id", str(start["run_id"]),
                ).stdout)
                finish = json.loads(self.cli(
                    "execution", "--task-dir", str(card), "--event", "finish",
                    "--agent", agent, "--run-id", str(start["run_id"]),
                ).stdout)
            self.assertEqual(activity["updated"], 1)
            self.assertEqual((finish["finished"], finish["released_claims"]), (1, 0))
            conn = sqlite3.connect(str(db_path))
            try:
                row = conn.execute(
                    "SELECT agent, session_id, execution_kind, status, usage_json FROM task_runs WHERE id = ?",
                    (start["run_id"],),
                ).fetchone()
                self.assertEqual(row, (agent, session_value, "interactive", "completed", None))
            finally:
                conn.close()
            meta = dispatch.fields(card)
            self.assertEqual(meta["agent"], agent)
            self.assertEqual(meta["updated_by"], agent)

    def test_ownership_consistency_clears_unknown_new_owner_metadata(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        with patch.dict(os.environ, {
            **AGENT_ENV, "AGENTDECK_AGENT": "antigravity",
            "AGENTDECK_MODEL": "old-model", "AGENTDECK_EFFORT": "high",
        }):
            card = Path(self.cli(
                "init", "--title", "所有权一致性", "--workspace", str(self.root), "--agent", "antigravity",
            ).stdout.strip())
        initial = dispatch.fields(card)
        self.assertEqual(
            (initial.get("agent"), initial.get("created_by"), initial.get("model"), initial.get("effort")),
            ("antigravity", "antigravity", "old-model", "high"),
        )
        with patch.dict(os.environ, {
            **AGENT_ENV, "AGENTDECK_AGENT": "codex",
            "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": "",
        }):
            self.cli("handoff", "--task-dir", str(card), "--agent", "codex", "--status", "in_progress")
        taken = dispatch.fields(card)
        self.assertEqual((taken.get("agent"), taken.get("created_by"), taken.get("updated_by")),
                         ("codex", "antigravity", "codex"))
        self.assertNotIn("model", taken)
        self.assertNotIn("effort", taken)
        conn = sqlite3.connect(str(db_path))
        try:
            task_id = taken["task_id"]
            row = conn.execute(
                "SELECT agent, created_by, updated_by, model_override, effort FROM tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
            self.assertEqual(row, ("codex", "antigravity", "codex", None, None))
        finally:
            conn.close()

        # Ordinary progress and closure by another writer never imply takeover.
        with patch.dict(os.environ, {
            **AGENT_ENV, "AGENTDECK_AGENT": "antigravity",
            "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": "",
        }):
            self.cli("handoff", "--task-dir", str(card), "--log", "ordinary review progress")
            self.cli("handoff", "--task-dir", str(card), "--status", "completed", "--done", "review complete")
        reviewed = dispatch.fields(card)
        self.assertEqual((reviewed.get("agent"), reviewed.get("created_by"), reviewed.get("updated_by")),
                         ("codex", "antigravity", "antigravity"))
        self.assertNotIn("model", reviewed)
        conn = sqlite3.connect(str(db_path))
        try:
            row = conn.execute(
                "SELECT agent, status, updated_by, model_override, effort FROM tasks WHERE id = ?",
                (reviewed["task_id"],),
            ).fetchone()
            self.assertEqual(row, ("codex", "completed", "antigravity", None, None))
        finally:
            conn.close()

    def test_execution_events_are_symmetric_idempotent_and_release_only_own_claims(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_AGENT": "codex", "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
        with patch.dict(os.environ, env):
            card = Path(self.cli(
                "init", "--title", "执行记录对称性", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
        meta = dispatch.fields(card)
        task_id, card_code = meta["task_id"], meta["code"]
        with patch.dict(os.environ, env):
            first = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "start",
                "--agent", "codex", "--session-id", "sess-1",
            ).stdout)
            duplicate = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "start",
                "--agent", "codex", "--session-id", "sess-1",
            ).stdout)
        self.assertTrue(first["ok"] and first["created"])
        self.assertFalse(duplicate["created"])
        self.assertEqual(first["run_id"], duplicate["run_id"])
        conn = sqlite3.connect(str(db_path))
        try:
            rows = conn.execute(
                "SELECT id, agent, status, execution_kind, session_id, usage_json FROM task_runs WHERE task_id = ?",
                (task_id,),
            ).fetchall()
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0][1:], ("codex", "running", "interactive", "sess-1", None))
            # Existing unclassified Antigravity history stays unknown, not dispatched.
            conn.execute(
                "INSERT INTO task_runs (task_id, agent, model, effort, resumed, status, started_at, finished_at) "
                "VALUES (?, 'antigravity', NULL, NULL, 0, 'completed', ?, ?)",
                (task_id, "2026-01-01T00:00:00Z", "2026-01-01T00:05:00Z"),
            )
            conn.commit()
        finally:
            conn.close()

        with patch.dict(os.environ, env):
            finished = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "finish",
                "--agent", "codex", "--session-id", "sess-1", "--run-id", str(first["run_id"]),
            ).stdout)
            repeated = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "finish",
                "--agent", "codex", "--session-id", "sess-1", "--run-id", str(first["run_id"]),
            ).stdout)
        self.assertEqual((finished["finished"], repeated["finished"]), (1, 0))
        with patch.dict(os.environ, env):
            reopened = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "start",
                "--agent", "codex", "--session-id", "sess-1",
            ).stdout)
            late_old = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "activity",
                "--agent", "codex", "--session-id", "sess-1", "--run-id", str(first["run_id"]),
            ).stdout)
        self.assertNotEqual(reopened["run_id"], first["run_id"])
        self.assertEqual(late_old["updated"], 0)

        # Expired runs are not extended by activity; fresh starts retire them.
        conn = sqlite3.connect(str(db_path))
        try:
            conn.execute(
                "UPDATE task_runs SET last_activity_at = '2000-01-01T00:00:00Z', started_at = '2000-01-01T00:00:00Z' WHERE id = ?",
                (reopened["run_id"],),
            )
            conn.commit()
        finally:
            conn.close()
        with patch.dict(os.environ, env):
            stale_activity = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "activity",
                "--agent", "codex", "--session-id", "sess-1", "--run-id", str(reopened["run_id"]),
            ).stdout)
            fresh_start = json.loads(self.cli(
                "execution", "--task-dir", str(card), "--event", "start",
                "--agent", "codex", "--session-id", "sess-1",
            ).stdout)
        self.assertEqual(stale_activity["updated"], 0)
        self.assertNotEqual(fresh_start["run_id"], reopened["run_id"])

        conn = sqlite3.connect(str(db_path))
        try:
            self.assertEqual(
                conn.execute("SELECT status FROM task_runs WHERE id = ?", (reopened["run_id"],)).fetchone()[0],
                "failed",
            )
            self.assertEqual(
                conn.execute("SELECT execution_kind FROM task_runs WHERE agent = 'antigravity' AND task_id = ?",
                             (task_id,)).fetchone()[0],
                None,
            )
            expiry = "2099-01-01T00:00:00Z"
            conn.executemany(
                "INSERT INTO claims (id, owner_key, agent, task_id, card_ref, path_pattern, intent, created_at, heartbeat_at, expires_at) "
                "VALUES (?, ?, 'codex', ?, ?, 'src/**', 'test', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)",
                [
                    ("c-own", "agent:codex/sess-1", task_id, card_code, expiry),
                    ("c-other-card", "agent:codex/sess-1", None, "other-card", expiry),
                    ("c-other-session", "agent:codex/sess-2", task_id, card_code, expiry),
                ],
            )
            conn.commit()
        finally:
            conn.close()
        with patch.dict(os.environ, env):
            self.cli(
                "execution", "--task-dir", str(card), "--event", "finish",
                "--agent", "codex", "--session-id", "sess-1", "--run-id", str(fresh_start["run_id"]),
            )
        conn = sqlite3.connect(str(db_path))
        try:
            claims = [row[0] for row in conn.execute("SELECT id FROM claims ORDER BY id").fetchall()]
            self.assertEqual(claims, ["c-other-card", "c-other-session"])
            self.assertEqual(
                conn.execute("SELECT status, usage_json FROM task_runs WHERE id = ?",
                             (fresh_start["run_id"],)).fetchone(),
                ("completed", None),
            )
            self.assertEqual(
                conn.execute("SELECT agent, status FROM tasks WHERE id = ?", (task_id,)).fetchone(),
                ("codex", "running"),
            )
        finally:
            conn.close()

    def test_python_dispatch_mirrors_dispatch_kind_without_inventing_usage(self) -> None:
        import sqlite3
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_AGENT": "codex", "AGENTDECK_MODEL": "", "AGENTDECK_EFFORT": ""}
        with patch.dict(os.environ, env):
            card = Path(self.cli(
                "init", "--title", "派单账本一致性", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            task_id = dispatch.fields(card)["task_id"]
            self.cli(
                "run", "--task-dir", str(card), "--agent", "codex",
                "--sender", "Gemini", "--prompt", "dispatch accounting",
            )
        conn = sqlite3.connect(str(db_path))
        try:
            rows = conn.execute(
                "SELECT execution_kind, status, usage_json, session_id FROM task_runs "
                "WHERE task_id = ? AND agent = 'codex' ORDER BY id",
                (task_id,),
            ).fetchall()
            self.assertEqual(len(rows), 1)
            kind, status, usage_json, session_id = rows[0]
            self.assertEqual((kind, status, usage_json), ("dispatch", "completed", None))
            self.assertIsNotNone(session_id)
        finally:
            conn.close()

    def test_handoff_appendix_and_markdown_attachment_omit_code_fences(self) -> None:
        handoff_doc = self.root / "handoff-guide.md"
        handoff_doc.write_text("## 接手重点\n\n- 先读测试清单\n- 再核对视觉层\n", encoding="utf-8")
        attach_doc = self.root / "design-notes.md"
        attach_doc.write_text("### 排版要点\n\n1. 弱化时间戳\n2. 区分附录\n", encoding="utf-8")
        self.task_cli(
            "handoff",
            "--status", "in_progress",
            "--log", "提交交接附录与 Markdown 附件",
            "--handoff-title", "关键交接附录",
            "--handoff-body-file", str(handoff_doc),
            "--attachment-title", "设计方案原文",
            "--attachment-file", str(attach_doc),
            "--attachment-lang", "markdown",
        )
        _, history = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
        self.assertIn("> [!ad-handoff]- 关键交接附录", history)
        self.assertIn("> #### 接手重点", history)
        self.assertIn("> [!ad-attachment]- 设计方案原文", history)
        self.assertIn("> ### 排版要点", history)
        self.assertNotIn("```markdown", history)
        self.assertNotIn("~~~markdown", history)

        payload_file = self.root / "handoff.json"
        payload_file.write_text(
            json.dumps({
                "id": "appendix-1",
                "summary": "通过 handoff-file 写入附录",
                "handoff_appendix": {"title": "JSON 附录", "body": "- 项 A\n- 项 B"},
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        self.task_cli("handoff", "--status", "in_progress", "--handoff-file", str(payload_file))
        _, history2 = dispatch.split_card(self.summary.read_text(encoding="utf-8"))
        self.assertIn("> [!ad-handoff]- JSON 附录", history2)
        self.assertIn("> - 项 A", history2)

    def test_resume_start_cross_client_roundtrip(self):
        import sqlite3
        db = self._create_execution_db()
        cli = THIS_FILE.parent / "core/bin/agentdeck.mjs"
        with patch.dict(os.environ, {**AGENT_ENV, "AGENTDECK_HUB_ROOT": str(self.root),
                                     "AGENTDECK_SESSION_ID": "", "AGENTDECK_PYTHON": sys.executable}):
            card = Path(self.cli("init", "--title", "Cross-client execution", "--workspace", str(self.root),
                                 "--agent", "codex", "--status", "open").stdout.strip())
            def resume(*args, fail=False):
                proc = subprocess.run(["node", str(cli), "tasks", "resume", str(card), *args],
                                      cwd=self.root, capture_output=True, encoding="utf-8", timeout=30,
                                      creationflags=dispatch.CREATE_NO_WINDOW)
                if fail:
                    self.assertNotEqual(proc.returncode, 0, proc.stdout)
                    return proc.stderr
                self.assertEqual(proc.returncode, 0, proc.stderr)
                return json.loads(proc.stdout)
            def office():
                reader = THIS_FILE.parent.parent / ".obsidian/plugins/deck-office/reader.cjs"
                script = """const { OfficeStore } = require(process.argv[1]);
const store = new OfficeStore(process.argv[2], {quota:false});
try {
  const {actors} = store.snapshot();
  console.log(JSON.stringify(actors.filter(a => a.workload.parallel).map(a => a.agent)));
} finally {store.close()}"""
                return json.loads(subprocess.check_output(["node", "-e", script, str(reader), str(self.root)],
                                                         encoding="utf8", creationflags=dispatch.CREATE_NO_WINDOW))
            self.assertNotIn("execution", resume())
            self.assertIn("--agent", resume("--start", fail=True))
            self.assertIn("--review", resume("--start", "--review", "--agent", "dsh", fail=True))
            first = resume("--start", "--agent", "gemini", "--takeover")["execution"]
            self.assertEqual(first["agent"], "antigravity")
            self.assertEqual(office(), ["gemini"])
            self.assertEqual(dispatch.fields(card)["agent"], "antigravity")
            self.assertEqual(dispatch.fields(card)["status"], "in_progress")
            self.assertEqual(resume("--start", "--agent", "gemini")["execution"]["run_id"], first["run_id"])
            self.cli("handoff", "--task-dir", str(card), "--executor", "gemini", "--status", "completed",
                     "--run-id", str(first["run_id"]))
            # Invoke the installed hook against a temporary hub and the real Python writer.
            shim = self.root / ".agentdeck" / "agent_dispatch.py"
            shim.write_text("import sys,runpy\nsys.path.insert(0, " + repr(str(THIS_FILE.parent)) +
                            ")\nrunpy.run_path(" + repr(str(THIS_FILE.parent / "agent_dispatch.py")) +
                            ",run_name='__main__')\n", encoding="utf8")
            # Install from source, so clean checkouts exercise the same hook as installed clients.
            subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e",
                            "import {installExecutionHookScript} from './src/core/hooks.ts';"
                            "installExecutionHookScript(process.argv[1]);", str(self.root)],
                           cwd=THIS_FILE.parent / "core", check=True, timeout=30,
                           creationflags=dispatch.CREATE_NO_WINDOW)
            hook = self.root / ".claude/hooks/agentdeck-execution-hook.mjs"
            def tool(phase):
                subprocess.run(["node", str(hook), phase], input="{}", text=True, check=True,
                               cwd=self.root, timeout=30, creationflags=dispatch.CREATE_NO_WINDOW)
            with patch.dict(os.environ, {"DSH_SESSION_ID":"review-session", "AGENTDECK_AGENT":"dsh",
                                         "AGENTDECK_TASK_ID":dispatch.fields(card)["task_id"], "PYTHON":sys.executable}):
                tool("start")
                tool("activity")
                self.assertEqual(office(), [])
                for _ in range(2):
                    review = resume("--start", "--review")["execution"]
                    self.assertEqual(review["session_id"], "review-session")
                    self.assertEqual(office(), ["dsh"])
                    tool("activity")
                    state = next((db.parent / "execution-hooks").glob("*.json"))
                    self.assertEqual(json.loads(state.read_text())["runId"], review["run_id"])
                    self._insert_execution_claim(db, "review-" + str(review["run_id"]), "agent:dsh/review-session",
                                                 "dsh", dispatch.fields(card)["task_id"], None, "src/review.ts",
                                                 run_id=review["run_id"])
                    self.assertEqual(review["agent"], "dsh")
                    self.assertEqual(dispatch.fields(card)["status"], "completed")
                    self.assertEqual(dispatch.fields(card)["agent"], "antigravity")
                    end = ("handoff", "--task-dir", str(card), "--run-id", str(review["run_id"]), "--status", "completed")
                    before = card.read_bytes()
                    for mismatch in [("--execution-kind", "interactive"), ("--session-id", "wrong"), ("--executor", "codex")]:
                        self.cli(*end, *mismatch, returncode=1)
                        self.assertEqual(card.read_bytes(), before)
                    self.cli(*end, *(("--execution-kind", "review") if _ else ()))
            self.assertEqual(office(), [])
            self.cli("handoff", "--task-dir", str(card), "--executor", "gemini", "--status", "in_progress",
                     "--log", "Reopened for follow-up only")
            self.assertEqual(office(), [])
            self.cli("handoff", "--task-dir", str(card), "--executor", "gemini", "--status", "completed")
            from contextlib import closing
            with closing(sqlite3.connect(db)) as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM claims").fetchone()[0], 0)
                records = conn.execute("SELECT agent,status FROM task_runs ORDER BY id").fetchall()
                self.assertEqual(records, [("antigravity","completed"), ("dsh","completed"), ("dsh","completed")])
                self.assertEqual(conn.execute("SELECT agent,status FROM tasks WHERE id=?",
                                 (dispatch.fields(card)["task_id"],)).fetchone(), ("antigravity","completed"))

    def test_execution_start_updates_lifecycle_without_timeline_spam(self) -> None:
        db_path = self._create_execution_db()
        env = {**AGENT_ENV, "AGENTDECK_STATE_DIR": str(db_path.parent), "AGENTDECK_AGENT": "codex"}
        with patch.dict(os.environ, env):
            card = Path(self.cli(
                "init", "--title", "生命周期静默测试", "--workspace", str(self.root), "--agent", "codex",
            ).stdout.strip())
            _, history_before = dispatch.split_card(card.read_text(encoding="utf-8"))
            self.cli(
                "execution", "--task-dir", str(card), "--event", "start",
                "--agent", "claude", "--session-id", "sess-life", "--model", "deepseek-v4.1-flash", "--takeover",
            )
        rendered = card.read_text(encoding="utf-8")
        _, history_after = dispatch.split_card(rendered)
        self.assertIn("<!-- ad:lifecycle -->", rendered)
        self.assertIn("Execution started by claude", rendered)
        self.assertNotIn("开始执行。", history_after)
        self.assertEqual(history_after, history_before)

if __name__ == "__main__":
    if sys.argv[1:2] == ["_stub"]:
        raise SystemExit(agent_stub(sys.argv[2:]))
    if sys.argv[1:2] == ["_dispatch"]:
        raise SystemExit(run_in_test_hub(sys.argv[2], sys.argv[3:]))
    unittest.main()
