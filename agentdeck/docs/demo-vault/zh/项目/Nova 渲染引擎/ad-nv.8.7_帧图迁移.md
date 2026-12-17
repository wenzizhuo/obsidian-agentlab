---
cssclasses:
- ad-card
source: python
task_id: demo-nv-8-7
code: ad-nv.8.7
title: 帧图迁移
project: Nova 渲染引擎
status: in_progress
agent: codex
created_at: '2026-09-19T08:15:00Z'
updated_at: '2026-12-11T00:32:00Z'
parent: '[[项目/Nova 渲染引擎/ad-nv.8_平台后端|ad-nv.8 平台后端]]'
depends_on:
- '[[项目/Nova 渲染引擎/ad-nv.2.3_通道裁剪|ad-nv.2.3 通道裁剪]]'
has_pending_commands: true
staged_commands_count: 1
---

<div class="ad-header"><span class="ad-code">ad-nv.8.7</span><span class="ad-title">帧图迁移</span></div>

<!-- ad:meta -->
<div class="ad-meta" data-status="in_progress" data-focus="next"><span><b>项目</b> Nova 渲染引擎</span><span><b>状态</b> 进行中</span><span><b>更新</b> 12-11 08:32</span></div>
<!-- /ad:meta -->

<!-- ad:relations -->
**父卡** · [[项目/Nova 渲染引擎/ad-nv.8_平台后端|ad-nv.8 平台后端]]
**子卡** · [[项目/Nova 渲染引擎/ad-nv.8.7.1_迁移检查清单|ad-nv.8.7.1 迁移检查清单]] · [[项目/Nova 渲染引擎/ad-nv.8.7.2_通道一致性审计|ad-nv.8.7.2 通道一致性审计]]
**前置依赖** · [[项目/Nova 渲染引擎/ad-nv.2.3_通道裁剪|ad-nv.2.3 通道裁剪]]
<!-- /ad:relations -->

# 任务概览

<!-- ad:goal -->
> [!ad-goal] 核心目标
> 将帧图迁移到显式渲染通道调度，并保持三个夹具场景的渲染输出一致。
<!-- /ad:goal -->

<!-- ad:status -->
> [!ad-status] 进行中
> 首个后端已通过回放。第二个后端复核完成后，负责人再审查受保护的切换。
<!-- /ad:status -->

<!-- ad:next -->
> [!ad-next] 下一步
> - 查看后端报告并核准暂存回放命令。
> - 更改默认配置前，将结果和留存的基线比较。
<!-- /ad:next -->

<!-- ad:done -->
> [!ad-evidence] 已完成
> - 为渲染通道调度加入版本，回放三个场景，记录已验收预览的回滚锚点。
<!-- /ad:done -->

---

# 进展与执行记录
<!-- ad:interactions -->

## 2026-12-11 08:32:00

> [!ad-model] model
> `Codex` · `gpt-6.2-sol`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">IMPLEMENTATION</span></div>

功能开关默认保持关闭，回放命令已暂存等待负责人审核。回滚锚点位于此次开关修改之前。

> [!ad-reply]- Reply
> **DONE** · `IMPLEMENTATION`
>
> 功能开关默认保持关闭，回放命令已暂存等待负责人审核。回滚锚点位于此次开关修改之前。

> [!ad-attachment]- 暂存命令与回滚锚点
> 待负责人核准：`node --test test/frame-graph/replay.test.mjs`
>
> 回滚锚点：`demo-anchor-atlas-r4`。使用 `deck rollback ad-nv.8.7 --dry-run` 预览。

## 2026-12-11 08:05:00

> [!ad-model] model
> `Claude` · `claude-sonnet`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">AUDIT</span></div>

核对基线的渲染顺序和图像哈希。三个夹具场景的输出一致。

> [!ad-reply]- Reply
> **DONE** · `AUDIT`
>
> 核对基线的渲染顺序和图像哈希。三个夹具场景的输出一致。

> [!ad-attachment]- 复核范围
> 渲染通道顺序、图像哈希与回滚预演。

## 2026-12-11 07:28:00

> [!ad-model] model
> `Antigravity` · `gemini`

<div class="ad-receipt" data-status="blocked"><span class="ad-receipt-status">BLOCKED</span><span class="ad-receipt-mode">VALIDATION</span><span class="ad-receipt-cause">cause: fixture unavailable</span></div>

移动端回放需要兼容夹具。夹具备齐前先保持移动端开关关闭。

> [!ad-reply]- Reply
> **BLOCKED** · `VALIDATION` · `cause: fixture unavailable`
>
> 移动端回放需要兼容夹具。夹具备齐前先保持移动端开关关闭。

> [!ad-attachment]- 复核记录
> 可在回放夹具索引中查看桌面端结果。

## 2026-12-10 17:36:00

> [!ad-model] model
> `DSH` · `deepseek-v4.1-flash`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">INVENTORY</span></div>

为写入临时目标的渲染通道建立索引，并关联一致性审计。

> [!ad-reply]- Reply
> **DONE** · `INVENTORY`
>
> 为写入临时目标的渲染通道建立索引，并关联一致性审计。

> [!ad-attachment]- 派单范围
> 只读检查 `fixtures/frame-graph/`。

## 2026-12-10 15:20:00

> [!ad-model] model
> `Web` · `Gemini`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">PLAN</span></div>

同意先并排回放再提升默认版本，将实现与一致性检查拆分。

> [!ad-reply]- Reply
> **DONE** · `PLAN`
>
> 同意先并排回放再提升默认版本，将实现与一致性检查拆分。

> [!ad-attachment]- 已确认方案
> 暂存命令由负责人最终批准。

---

# 补充细节（约束 · 验收 · 证据）

<!-- ad:constraints -->
> [!ad-constraint] 约束
> 仅在演示夹具内执行。两种后端通过复核，并经负责人确认后才开启功能开关。
<!-- /ad:constraints -->

<!-- ad:acceptance -->
> [!ad-acceptance] 验收
> - [x] 桌面夹具与基线一致。
> - [ ] 移动端回放通过。
> - [ ] 负责人批准暂存命令。
<!-- /ad:acceptance -->
