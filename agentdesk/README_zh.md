# AgentDesk v2

[English](README.md) · [通用 Skill](templates/SKILL.md) · [AgentLab](../README_zh.md)

一个任务可能跨越多个会话。AgentDesk 用任务卡保存目标、当前结论、进展记录和下一步，接手的 Agent 可以按需追溯原始记录。CLI、MCP 和 Obsidian 桌面插件共用同一套 TypeScript 核心。

![虚构的城市漫步地图与周末电台项目](assets/workbench.jpg)

## 快速开始

需要 Node.js 24 或更高版本。请在仓库外新建数据目录。只使用 CLI 时，无需启动服务或安装 Obsidian。

```sh
git clone https://github.com/wenzizhuo/obsidian-agentlab.git
cd obsidian-agentlab/agentdesk
npm ci
npm run build
node bin/desk.mjs init --home ../../agentdesk-data
node bin/desk.mjs overview --home ../../agentdesk-data
```

下面模拟一次交接。新建任务后，如果返回的编号与示例不同，请使用实际编号。

```sh
node bin/desk.mjs upsert --home ../../agentdesk-data --parent ad-misc --kind task --title "Check riverside route"
node bin/desk.mjs append ad-misc.1 --home ../../agentdesk-data --status review --summary "Checked three routes" --conclusion "Confirm weekend hours"
node bin/desk.mjs read ad-misc.1 --home ../../agentdesk-data
```

初始化会创建「日常」项目 `ad-misc`。配置环境变量 `AGENTDESK_HOME`，或参照[配置示例](templates/machine.example.json)将绝对路径合并到 `~/.agentdesk.json`，即可省略日常命令的 `--home`。命令行路径优先。初始化时请显式给出目录，避免把数据写进当前工作目录。

## 在 Obsidian 中查看

1. 用桌面版 Obsidian 打开生成的 `agentdesk-data/vault` 文件夹，保留同级的 `.desk`。
2. 将 `dist/plugin/` 或对应版本插件 ZIP 里的 `main.js`、`manifest.json` 和 `styles.css` 放进 `vault/.obsidian/plugins/agentdesk/`。ZIP 只包含插件，仍需先初始化数据目录。
3. 在第三方插件中启用 AgentDesk，用阅读视图打开 `工作台.md`。无需额外 CSS 片段。

![任务卡中的当前结论、目标与交接记录](assets/card.jpg)

卡片原始数据保存在 `.desk/cards/<id>.json`。Markdown 视图会重新生成，请通过插件、CLI 或 MCP 修改卡片，并单独备份数据目录。

## 让自己的 Agent 适配

> 请阅读 README_zh.md 和 templates/SKILL.md，检查我的操作系统、客户端和本地路径。使用独立数据目录完成初始化，通过一张示例卡验证读写，并将通用规范适配到我的 Agent。保留已有配置，启用外部服务或远程访问前先征得我的同意。

Hub 用来组织项目和任务。任务有 7 种状态，分别为待办、进行中、后台运行、待验收、暂缓、已完成和已取消。可参考[工作流片段](templates/AGENTS.md)和[协作规范](templates/dispatch-policy.md)。

### 可选扩展

- **MCP**。配置数据目录后，在服务环境中设置私密的 `AGENTDESK_MCP_TOKEN`，再运行 `node bin/desk.mjs mcp`。客户端通过 Bearer 令牌访问 `http://127.0.0.1:3848/mcp`。6 个工具分别为 `overview`, `read_card`, `upsert_card`, `append_record`, `context_io`, `search_history`。请妥善保管本机控制文件。
- **历史检索**。默认使用本地 BM25。在本机配置中指定 `pythonPath` 和 `toolHubScript` 可启用兼容的 ToolHub 服务。[适配器](src/core/librarian-provider.ts)使用 512 维向量与重排，插件通过本地 MCP 请求混合检索。服务会接收查询和任务片段，请仅使用可信实现。
- **额度监控**。默认隐藏。`quotaCommand` 是由可执行文件和参数组成的数组，MCP 直接运行它。标准输出应为含 `checked_at`、`pools`、`summary` 的 JSON，详见[接口定义](src/mcp/quota.ts)。`quotaHiddenPools` 可指定隐藏的池 ID。修改后请重启 MCP 并重新加载插件。扩展程序需自行提供。

## 验证

依次运行 `npm run typecheck`、`npm run build` 和 `npm test`。本次在 Windows、Node 24 和 Obsidian 桌面版上使用虚构数据验证。

[MIT](../LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
