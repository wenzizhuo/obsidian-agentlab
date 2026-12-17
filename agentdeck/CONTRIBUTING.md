# Contributing · 参与开发

Use a clean, disposable Git checkout and a separate OS profile. Use synthetic cards and stub clients. Keep credentials, production services and paid agents disconnected. Run these commands at the repository root with Node 24+, npm, Git and Python 3.10+ with PyYAML. On Windows use a short path and allow local symlinks for the filesystem tests.

请在干净的 Git 工作副本和独立的用户环境中使用合成任务、模拟客户端。不要接入真实凭据、生产服务或付费助手。准备 Node 24+、npm、Git 和带 PyYAML 的 Python 3.10+。Windows 建议用短路径，文件系统测试需要创建符号链接的权限。

~~~sh
npm --prefix .agentdeck/core ci
npm --prefix .agentdeck/core run typecheck
npm --prefix .agentdeck/core test
python -B -X utf8 -m unittest discover -s .agentdeck -p "test*.py"
node --test .agentdeck/test_graph_layout.cjs .agentdeck/test_workbench_reader.cjs .agentdeck/test_office_reader.cjs
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope git
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope release
~~~

Core runs TypeScript through tsx. Deck Office ships JavaScript, CSS and assets directly. Keep the shared status contract consistent across Node, Python and the plugin. Update both guides, include a failing example and a regression test, and report platform gaps. A clean scan cannot establish absence of private data. Inspect new files, binaries, fixtures and links manually.

Core 通过 tsx 运行 TypeScript。Deck Office 直接加载 JavaScript、CSS 与资源。保持三端状态定义一致，提交审查时附复现示例、回归用例、双语文档和平台限制。扫描有盲区，新增文件、二进制资源、夹具与链接仍要人工检查。
