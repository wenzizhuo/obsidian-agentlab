# Third-Party Notices

AgentDeck is distributed under the MIT License (see [LICENSE](./LICENSE)). It includes or derives from the following third-party work.

---

## ShareLane

- **Project**: ShareLane — a shared project memory and delegation hub for coding agents
- **Upstream**: Two19Labs/Sharelane-by-Two19-Labs — <https://github.com/Two19Labs/Sharelane-by-Two19-Labs>
- **Version vendored**: `v0.1.3`
- **License**: MIT
- **Location in this repository**: `.agentdeck/core/` (Deck Core), plus the Deck Office presentation layer in `.obsidian/plugins/deck-office/`
- **Upstream copyright notice** (as shipped in `.agentdeck/core/LICENSE`):

```
MIT License

Copyright (c) 2026 Manthan Kabra

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Modifications

AgentDeck vendors the upstream engine under `.agentdeck/core/` and layers its own documentation, card contracts, workflow specs, and Obsidian integration on top. Renamed entry points (`deck` CLI, `agentdeck` MCP, `.agentdeck/` state root, `ad-` card prefix, `Deck Core` / `Deck Office` component names) are AgentDeck changes, not upstream behavior. The upstream MIT notice above is preserved as required.

### Deck Office derived presentation files

The following Deck Office files are derived from the upstream ShareLane pixel-office and log-presentation sources and remain under the upstream MIT license shown above:

- **Upstream project**: Two19Labs/Sharelane-by-Two19-Labs — <https://github.com/Two19Labs/Sharelane-by-Two19-Labs>
- **Upstream source commit** (local checkout vendored here): `0a43590fde574bf25788111793ea3d1c786518e2`
- **Derived upstream sources**: `src/dashboard/public/office.js`, `src/dashboard/public/render.js`, `src/dashboard/public/office.css` (SHA-256 digests in `.obsidian/plugins/deck-office/THIRD_PARTY_NOTICES.txt`)
- **Derived files in this repository**:
  - `.obsidian/plugins/deck-office/office-canvas.js`
  - `.obsidian/plugins/deck-office/reader.cjs`
  - `.obsidian/plugins/deck-office/main.js`
  - `.obsidian/plugins/deck-office/styles.css`

Generated character art is **not** derived from the upstream sources. `.obsidian/plugins/deck-office/assets/actors.png`, `assets/actors.json`, and `assets/export_actors.py` were generated locally from original Q-style three-view character sheets created for AgentDeck. They contain no third-party copyrighted character IP and are distributed with AgentDeck under the MIT License; see [`assets/README.md`](./.obsidian/plugins/deck-office/assets/README.md) for the full provenance and regeneration notes.

---

## Runtime dependencies

Deck Core depends on the following packages, each under its own license as declared in `.agentdeck/core/package.json` and its lockfile:

| Package | License |
|---|---|
| `@modelcontextprotocol/sdk` | MIT |
| `tsx` | MIT |
| `yaml` | ISC |
| `zod` | MIT |
| `typescript` (dev) | Apache-2.0 |
| `@types/node` (dev) | MIT |

Refer to each package's published license text for the full terms.