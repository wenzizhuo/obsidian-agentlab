# Deck Office character art

This directory holds the pixel-office character atlas used by the Deck Office plugin. Everything here is original AgentDeck artwork.

## Files

| File | Purpose |
|---|---|
| `actors.png` | The sprite atlas. One packed sheet for the `codex`, `gpt_nerfed`, `dsh`, `claude`, and `gemini` characters, with stand / idle / walk / sit / talk frames for three facings plus a portrait tile. |
| `actors.json` | Atlas metadata consumed by `office-canvas.js`: logical cell size (`48x56`), anchor (`24,48`), render scale (`4x`), and the rectangle for every frame and avatar. |
| `export_actors.py` | The offline generator that builds `actors.png` and `actors.json` from the source reference sheets with Pillow, NumPy, and SciPy. |

## Provenance and copyright

- The three-view character sheets used as input were **created originally for AgentDeck** in a Q-style (chibi) three-view format.
- `actors.png`, `actors.json`, and `export_actors.py` are **locally generated AgentDeck assets**. They are not copied from, traced from, or derived from any third-party game, anime, or commercial character IP.
- The assets are distributed with AgentDeck under the repository's MIT License (see the root `LICENSE`). No separate third-party copyright notice applies to them.
- The sprites are stylized original characters; any resemblance to an existing franchise character is coincidental.

## Regenerating the atlas

The generator expects the source reference sheets to be present locally. They are intentionally **not** committed to the repository, so a clean checkout ships the finished atlas only.

```bash
cd .obsidian/plugins/deck-office/assets
python -m pip install pillow numpy scipy
python export_actors.py --downloads <folder-with-reference-sheets> --target .
```

Keep the output cell geometry (`48x56`, anchor `24,48`, `4x` scale) unchanged: `office-canvas.js` and the plugin's hit-testing depend on it.

## Related notices

The root [`THIRD_PARTY_NOTICES.md`](../../../../THIRD_PARTY_NOTICES.md) summarizes this provenance alongside the vendored ShareLane engine and runtime dependencies.