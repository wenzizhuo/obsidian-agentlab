/**
 * Clear Deck Core environment variables inherited from a host agent session
 * (such as AGENTDECK_OBSIDIAN_DIR, AGENTDECK_STATE_DIR, AGENTDECK_PARENT,
 * AGENTDECK_TASK_ID) so unit and integration tests run in isolation and never
 * write test cards or state into the real workspace.
 */
for (const key of Object.keys(process.env)) {
  if (key.toUpperCase().startsWith("AGENTDECK_")) {
    delete process.env[key];
  }
}
