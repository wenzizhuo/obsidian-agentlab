# 进阶接入：Tailscale + OAuth 2.1 云端网页控制端

> [English Guide](../en/02-remote-tailscale.md) · [上一篇：快速上手](./01-quick-start.md) · [下一篇：进阶运维与安全](./03-advanced.md)

AgentDeck 推崇清晰的 **Web = Brain（云端大脑），Local = Hand（本地执行手）** 协同架构：

- **云端网页 AI（Web）** 通过 HTTPS 连接本机的 **Deck Relay**（`deck remote-mcp`），读取全局任务态势、翻阅受控日志与证据片段、起草方案卡，并下发 `handoff_to_local`（交由本地人工或交互会话接手）或 `delegate_task`（在白名单工作区启动无头执行）。
- **本地工作站（Local）** 在文件租约（File Lease）与前置门禁（Preflight）保护下执行代码修改与测试，并把结构化回执自动回写到你的 Obsidian 卡片中。

为了让云端网页 AI 安全连接家里或办公室的工作站，同时**不需要公网 IP、不需要租用云服务器、也不需要路由器端口映射**，AgentDeck 采用 **Tailscale + 内置 OAuth 2.1 (PKCE)** 方案。

---

## 1. 为什么选择 Tailscale？

- **零公网暴露面**：`remote-mcp` 服务端默认只监听本机回环地址 `127.0.0.1:3847`。
- **自动 HTTPS 证书**：Tailscale 自动为你的 `*.ts.net` 域名签发并续期 TLS 证书。
- **按需选择暴露范围**：
  - **Tailscale Serve**：仅限你自己的 Tailnet 内部设备访问（适合手机或个人设备）。
  - **Tailscale Funnel**：将 `https://<your-node>.ts.net` 安全代理到 `127.0.0.1:3847`（云端网页 AI 的 MCP 连接器从云端发起请求时使用此模式，所有调用均受 OAuth 2.1 + `scrypt` 校验保护）。

---

## 2. 第 1 步：生成 OAuth 2.1 管理员密码与客户端凭证

Deck Relay 内置完整的 OAuth 2.1 授权服务（支持 PKCE、Refresh Token、`scrypt` 哈希存储、CSRF 防护与登录限流）。

在 Hub 根目录执行以下两条命令：

### 2.1 初始化管理员密码（用于网页端 OAuth 授权确认页登录）
```bash
node .agentdeck/core/bin/agentdeck.mjs remote-oauth init-admin --generate --write
```
命令会在终端一次性打印生成的强密码，并将其 `scrypt` 哈希写入 `.agentdeck/state/remote-mcp.local.json`（已被 `.gitignore` 忽略）。请把该密码保存到密码管理器中。

### 2.2 注册 OAuth 2.1 客户端
按最小权限原则为你的网页端连接器分配权限范围（`readonly`、`review` 或 `orchestrate`）：

```bash
node .agentdeck/core/bin/agentdeck.mjs remote-oauth add-client \
  --client-id web-connector-main \
  --agent-id remote-web:main \
  --scopes readonly,review \
  --redirect-uri https://oauth-redirect.example.com/callback
```

| 权限等级（Scope） | 允许的远端 MCP 操作 |
|---|---|
| `readonly` | 读取工作态势快照、任务卡摘要/片段、受控日志证据、只读虚拟文档库 `AgentDeck-Docs` 以及 SSH 只读探针。 |
| `review` | 包含 `readonly` 全部能力 + `upsert_plan_card`、`handoff_to_local` 与 `append_review_note`。 |
| `orchestrate` | 包含 `review` 全部能力 + 在白名单 `allowedRoots` 内发起无头 `delegate_task`。 |

> **安全建议**：日常远程规划与审阅建议先使用 `readonly,review`，让高风险修改回到本地由你确认后执行；仅当明确需要云端直接触发本地无头 Worker 时，再为专用客户端授予 `orchestrate`。

---

## 3. 第 2 步：配置 `.agentdeck/state/remote-mcp.local.json`

复制 `.agentdeck/core/src/core/scaffold/remote-mcp.example.json` 为 `.agentdeck/state/remote-mcp.local.json`，填入你的 Tailscale 域名和允许远端调度的工作区白名单 `allowedRoots`：

```json
{
  "auth": "oauth2",
  "mode": "review",
  "host": "127.0.0.1",
  "port": 3847,
  "publicUrl": "https://my-host.example.ts.net",
  "adminPasswordHash": "scrypt:<由 init-admin 自动写入>",
  "oauthClientsPath": ".agentdeck/state/remote-oauth-clients.local.json",
  "agent": "remote-web",
  "allowedRoots": [
    "/path/to/your/workspace"
  ]
}
```

- `"host"` 务必保持 `"127.0.0.1"`。
- 将 `https://my-host.example.ts.net` 替换为你本机的 Tailscale MagicDNS 域名（运行 `tailscale status` 可查看）。

---

## 4. 第 3 步：启动 Deck Relay（`remote-mcp`）

在 Hub 根目录启动：

```bash
node .agentdeck/core/bin/agentdeck.mjs remote-mcp \
  --log-file .agentdeck/state/remote-mcp.log \
  --pid-file .agentdeck/state/remote-mcp.pid
```

### 设置开机后台静默运行

- **Windows（任务计划程序，无黑框闪烁）**：
  在任务计划程序中创建一个登录触发任务，通过隐藏窗口的 PowerShell/VBS 或 `pythonw` 启动 `node.exe`，传入 `--project-root <hub>` 与 `--obsidian-dir <vault>`。
- **Linux（`systemd --user`）**：
  ```ini
  [Unit]
  Description=AgentDeck Remote MCP Relay
  After=network-online.target

  [Service]
  WorkingDirectory=/home/dev/AgentDeck
  ExecStart=/usr/bin/node .agentdeck/core/bin/agentdeck.mjs remote-mcp
  Restart=always
  RestartSec=3

  [Install]
  WantedBy=default.target
  ```
- **macOS（`launchd`）**：
  在 `~/Library/LaunchAgents/dev.agentdeck.remote-mcp.plist` 中配置 `KeepAlive = true` 并将 `WorkingDirectory` 指向 Hub 根目录。

---

## 5. 第 4 步：通过 Tailscale 暴露 `127.0.0.1:3847`

### 方式 A：仅限个人 Tailnet 内网访问（`tailscale serve`）
```bash
tailscale serve --bg 3847
```

### 方式 B：接入云端网页 AI（`tailscale funnel`）
在 Tailscale 管理后台的 ACL 中启用 Funnel 权限后，将公网 HTTPS 443 端口安全转发至本机 `127.0.0.1:3847`：

```bash
tailscale funnel --bg 3847
```

查看隧道状态：
```bash
tailscale funnel status
```

此时你的远端 MCP 接入地址即为：
`https://my-host.example.ts.net/mcp`

---

## 6. 第 5 步：在云端网页 AI 中连接并跑通闭环

1. 在支持自定义 MCP 连接器的网页端 AI 设置中，填写服务器地址 `https://my-host.example.ts.net/mcp` 与第 1 步生成的 OAuth 2.1 `clientId` / `clientSecret`。
2. 在弹出的 OAuth 授权页面中输入第 1.1 步生成的管理员密码完成授权。
3. 在网页对话中可以让 AI 按如下顺序工作：
   - 调用 `read_workstate_snapshot`：快速掌握当前进行中、待验收、阻塞卡片态势；
   - 调用 `read_task_card` / `read_evidence`：按需查阅指定任务卡与受限长度的执行日志；
   - 调用 `upsert_plan_card` + `handoff_to_local`：更新计划并给本地工作站留言交接（或使用 `delegate_task`）；
4. 回到电脑前，打开 Obsidian `Deck Board` 查看交接内容，由本地 CLI 执行修改、跑通测试并将回执回填至任务卡。

---

## 安全自检清单

- 切勿在无 TLS 和 OAuth 2.1 保护的情况下把 `remote-mcp` 绑定到 `0.0.0.0`。
- 切勿把 `remote-mcp.local.json`、`remote-oauth-clients.local.json` 或 `remote-audit.jsonl` 提交到 Git（默认已被 `.gitignore` 忽略，且会受 `deck audit-privacy` 检查）。
- 默认建议保持 `"mode": "review"`，按需再开放 `"orchestrate"`。
