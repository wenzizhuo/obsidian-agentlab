# From your first card to a handoff

Create Atlas using the [home page](../../README.md) first. Run all commands from the same root. A vault stores task records. A workspace holds deliverables. Here they share a folder. Bind a separate project with `--workspace "path to project"`.

## Find the card

In Obsidian desktop, open the folder containing `.agentdeck` as a vault. At the first trust prompt, review the source and plugins. Only for a trusted copy, allow plugins and confirm Deck Office has loaded. Enable `agentdeck-visual` in Appearance and open `Dashboard.md`. In Files, open the project hub under `Projects/Atlas` and select `ad-at.1`. Search the command palette for Deck Office and graph. History filters may hide closed cards. Markdown stays readable without the plugin.

## Pick up work

Have the assistant read `.agentdeck/SKILL.md` and run the last home page command to check the goal. These commands simulate an assistant reporting progress. `--agent codex` labels the session.

~~~sh
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status in_progress --agent codex --log "Checked home page" --next "Review links"
node .agentdeck/core/bin/agentdeck.mjs tasks resume ad-at.1
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status completed --done "Links checked"
~~~

Inspect the progress and execution records in the card. Collaboration appears when communication exists. `completed` awaits review. After verifying the example, use the first line to close. The second reopens for a correction and resets review.

~~~sh
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status closed --review-status passed --evidence "Atlas link review"
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status in_progress --review-status pending --log "Check footer" --next "Verify footer links"
~~~

## Optional exercise · Group related work

Create a coordinator only with explicit approval. It organizes execution cards. Only use --user-approved when you approve this numbering and hierarchy. Create a group and a child, then archive and restore the group.

~~~sh
node .agentdeck/core/bin/agentdeck.mjs project sub-hub --project Atlas --title "Guide" --code ad-at.2
python -B -X utf8 .agentdeck/agent_dispatch.py init --workspace . --project Atlas --title "Index" --goal "Check index entries" --code ad-at.2.1 --parent ad-at.2 --user-approved --status open
node .agentdeck/core/bin/agentdeck.mjs project sub-hub --ref ad-at.2 --status archived
node .agentdeck/core/bin/agentdeck.mjs project sub-hub --ref ad-at.2 --status active
node .agentdeck/core/bin/agentdeck.mjs workbench refresh
~~~

Use `async` while an external job runs. Return to `in_progress` to verify its result. Use `blocked` for missing prerequisites and `deferred` for an intentional pause. Check the job before resubmitting.

[Clients and maintenance](03-advanced.md)
