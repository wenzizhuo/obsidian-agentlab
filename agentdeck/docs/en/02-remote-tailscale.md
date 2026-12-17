# Optional remote access

Verify a [local client](03-advanced.md) first. Remote MCP gives authorized HTTP clients access to task data. Rehearse in an isolated test vault. These examples use loopback. Validate public hosting and cross-device sign-in separately.

1. Copy `.agentdeck/state/remote-mcp.example.json` to `remote-mcp.local.json` beside it. Check host, port, public URL and allowed roots. Start with `readonly`. Keep local settings and credentials out of Git.
2. The first command generates an admin password. Store the output privately. The second registers a test callback. Replace it with the exact URI required by your client. The third starts the service. Run only in an authorized test environment.

~~~sh
node .agentdeck/core/bin/agentdeck.mjs remote-oauth init-admin --generate --write
node .agentdeck/core/bin/agentdeck.mjs remote-oauth add-client --client-id atlas --agent-id remote-web --scopes readonly --redirect-uri http://127.0.0.1:8765/callback
node .agentdeck/core/bin/agentdeck.mjs remote-mcp --host 127.0.0.1 --port 3847
~~~

Prefer a controlled network such as a separately configured Tailscale Serve endpoint. Verify access controls, HTTPS URL and OAuth callback. Check that unauthenticated requests fail and inspect the read-only tool list before expanding scope. Stop the service and retire test credentials afterwards.
