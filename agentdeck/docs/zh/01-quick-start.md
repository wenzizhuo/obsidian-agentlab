# 从第一张卡到交接

先按[首页](../../README_zh.md)建好 Atlas，后续命令都在同一根目录执行。库负责存放任务记录，工作区存放交付文件。示例把两者放在一起。正式项目用 `--workspace "实际项目路径"` 绑定独立目录。

## 查看任务

在 Obsidian 桌面端选择“打开本地仓库”，选包含 `.agentdeck` 的根目录。首次出现信任窗口时，先检查来源和插件内容。仅对可信副本选择“信任仓库作者并启用插件”，再确认社区插件 Deck Office 已加载。在设置的外观页启用 `agentdeck-visual`，打开 `工作台.md`。从文件列表的 `项目/Atlas` 打开项目中心，再打开 `ad-at.1`。在命令面板搜索 Deck Office 和图谱。已结案任务可能被历史筛选隐藏。关闭插件仍可读 Markdown。

## 接手与更新

先请助手读 `.agentdeck/SKILL.md`，再运行首页最后一条命令核对目标。下面用本地命令模拟助手记录进展。`--agent codex` 只记录执行端。

~~~sh
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status in_progress --agent codex --log "已检查首页" --next "复核链接"
node .agentdeck/core/bin/agentdeck.mjs tasks resume ad-at.1
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status completed --done "链接检查完成"
~~~

打开卡片的进展与执行记录，核对本次交接。多端通信只在有相关记录时出现。`completed` 表示等待验收。确认示例结果后，再用第一行结案。第二行演示发现遗漏后重开并重置复核。

~~~sh
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status closed --review-status passed --evidence "Atlas link review"
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir ad-at.1 --status in_progress --review-status pending --log "Check footer" --next "复核页脚链接"
~~~

## 可选练习 · 多项任务

只有明确决定分组时才建统筹卡。它组织下属任务，执行卡负责交付。--user-approved 仅在你同意此编号与层级后使用。下面建组、建子卡，演示归档与恢复统筹。

~~~sh
node .agentdeck/core/bin/agentdeck.mjs project sub-hub --project Atlas --title "Guide" --code ad-at.2
python -B -X utf8 .agentdeck/agent_dispatch.py init --workspace . --project Atlas --title "Index" --goal "Check index entries" --code ad-at.2.1 --parent ad-at.2 --user-approved --status open
node .agentdeck/core/bin/agentdeck.mjs project sub-hub --ref ad-at.2 --status archived
node .agentdeck/core/bin/agentdeck.mjs project sub-hub --ref ad-at.2 --status active
node .agentdeck/core/bin/agentdeck.mjs workbench refresh
~~~

外部作业等待用 `async`，收到结果后回到 `in_progress` 核验。缺少前提用 `blocked`，主动搁置用 `deferred`。接手先核实实际作业状态，避免重复提交。

[客户端与维护](03-advanced.md)
