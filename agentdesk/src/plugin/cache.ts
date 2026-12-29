import { statSync } from "node:fs"
import { join } from "node:path"
import { getHubHeaderInfo, getCardHeaderMeta, getDirectoryData, getWorkbenchData,
  type Card, type CardHeaderMeta, type DirectoryData, type WorkbenchData } from "../core/api.js"
import { loadCards } from "../core/store.js"

export class CardCache {
  private cards: Card[] | null = null
  private byId: Map<string, Card> | null = null
  private dirMtimeMs = -1
  private loadedAt = 0

  constructor(private dir: string, private maxAgeMs = 10_000) {}

  // In-place edits can leave the directory timestamp unchanged on NTFS.
  invalidate() {
    this.cards = null
    this.byId = null
    this.dirMtimeMs = -1
    this.loadedAt = 0
  }

  getCards(): Card[] {
    const { mtimeMs } = statSync(join(this.dir, ".desk", "cards"))
    const now = Date.now()
    if (this.cards !== null && mtimeMs === this.dirMtimeMs && now - this.loadedAt < this.maxAgeMs) {
      return this.cards
    }

    const cards = loadCards(this.dir)
    const byId = new Map<string, Card>()
    for (const card of cards) {
      byId.set(card.id, card)
      byId.set(card.code, card)
    }
    this.cards = cards
    this.byId = byId
    this.dirMtimeMs = mtimeMs
    this.loadedAt = now
    return cards
  }

  getCard(ref: string): Card | undefined {
    this.getCards()
    return this.byId?.get(ref)
  }

  getHeaderMeta(ref: string): CardHeaderMeta {
    return getCardHeaderMeta(this.dir, ref, this.getCards())
  }

  getHubHeaderInfo(ref: string) {
    return getHubHeaderInfo(this.dir, ref, this.getCards())
  }

  getWorkbenchData(): WorkbenchData {
    return getWorkbenchData(this.dir, this.getCards())
  }

  getDirectoryData(ref: string): DirectoryData {
    return getDirectoryData(this.dir, ref, this.getCards())
  }
}
