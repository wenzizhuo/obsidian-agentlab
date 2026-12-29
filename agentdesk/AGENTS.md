# AgentDesk development

- Keep program and data roots separate. Exclude local paths, credentials, OAuth stores,
  backups, .desk/ and vault/ from Git. Keep templates portable. Leave legacy archives untouched.
- src/core/ owns storage, validation, locking and rendering. CLI, MCP and the in-process
  Obsidian plugin share overview, read_card, upsert_card, append_record, search_history and context_io.
  Keep the plugin thin. Change UI or CSS only under explicit scope.
- Preserve immutable eight-character lowercase alphanumeric IDs and .desk/cards/<id>.json.
  Renumber codes through Core. Preserve records. Use short write locks and atomic replacement.
- Fully render affected views synchronously from source data. Never parse vault Markdown back
  into cards. Keep Remote MCP stateless on loopback port 3848 with OAuth2 and PKCE.
- Reuse Core. Avoid extra services, databases and dependencies. Test behavior changes across
  affected clients. Leave source and tests unchanged for guidance-only work.
- Node >=24, TypeScript ESM, esbuild. Install with npm ci. Verify with
  `npm run typecheck && npm run build && npm test`.


See templates/SKILL.md for the portable handoff workflow.
