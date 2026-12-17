# 可选远程访问

先验证[本地客户端](03-advanced.md)。远程 MCP 让获授权的客户端通过 HTTP 访问任务数据。仅在隔离测试库演练。示例使用回环地址，公网服务和跨设备认证需要单独验收。

1. 复制 `.agentdeck/state/remote-mcp.example.json` 为同目录的 `remote-mcp.local.json`。核对主机、端口、公开地址和允许访问的目录，先用 `readonly`。禁止将本地配置和凭据提交到仓库。
2. 下面首条命令生成管理口令，妥善保存输出。第二条为测试客户端登记回调，实际使用时替换为客户端要求的完整地址。第三条启动服务。只在授权的测试环境执行。

~~~sh
node .agentdeck/core/bin/agentdeck.mjs remote-oauth init-admin --generate --write
node .agentdeck/core/bin/agentdeck.mjs remote-oauth add-client --client-id atlas --agent-id remote-web --scopes readonly --redirect-uri http://127.0.0.1:8765/callback
node .agentdeck/core/bin/agentdeck.mjs remote-mcp --host 127.0.0.1 --port 3847
~~~

优先在受控网络中使用，例如单独配置 Tailscale Serve，并确认访问控制、HTTPS 地址和 OAuth 回调一致。核验未授权请求被拒绝，验证只读工具清单，再考虑扩大范围。结束时停止服务并移除测试凭据。
