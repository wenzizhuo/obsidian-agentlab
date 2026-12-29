import type { App, Modal } from "obsidian"
import { searchHistory, type Card, type SearchHistoryInput, type SearchHistoryResult } from "../core/api.js"
import { ancestors } from "../core/store.js"
import { button, element, labels, timeLabel } from "./workbench.js"

type Remote = (input: SearchHistoryInput) => Promise<SearchHistoryResult>
export function scopeRefs(cards: Card[], id?: string) {
  const card = cards.find(c => c.id === id)
  return card ? { project: (ancestors(cards, card)[0] ?? card).id, ancestor: card.id } : undefined
}

export function modeLabel(result: SearchHistoryResult, manual: boolean) {
  const mode = { hybrid_rerank: "GPU 混合精排", hybrid_rrf: "混合召回",
    bm25_only: manual || !result.degraded_reason ? "仅关键词 (BM25)" : "关键词回退 (BM25)" }[result.mode]
  return [mode, result.degraded_reason].filter(Boolean).join(" · ")
}

export async function modalSearch(dir: string, input: SearchHistoryInput, remote: Remote) {
  try {
    const result = await remote(input)
    if (!Array.isArray(result.hits) || !result.mode) throw new Error("响应无效")
    return result
  } catch (err) {
    const local = await searchHistory(dir, { ...input, bm25_only: true })
    return { ...local, degraded_reason: "本地 MCP 不可用 · " + String(err) }
  }
}

export function openLibrarian(Base: typeof Modal, app: App, dir: string, refs: ReturnType<typeof scopeRefs>,
  remote: Remote, open: (id: string) => void, notify: (text: string) => void) {
  class LibrarianModal extends Base {
    onOpen() {
      this.setTitle("图书管理员：检索历史证据")
      const form = element(this.contentEl, "form", "ad-lib-form")
      const query = element(form, "input", "ad-lib-query")
      query.placeholder = "搜索决策、失败尝试或错误码…"
      query.required = true
      const scope = element(form, "select", "")
      for (const [value, text] of [["all", "全部项目"], ["project", "当前项目"], ["ancestor", "当前分支"]]) {
        const option = element(scope, "option", "", text)
        option.value = value
        option.disabled = !refs && value !== "all"
      }
      const label = element(form, "label", "ad-lib-form")
      const manual = element(label, "input", "")
      manual.type = "checkbox"
      label.append("仅关键词 (BM25)")
      const submit = element(form, "button", "mod-cta", "检索")
      submit.type = "submit"
      const mode = element(this.contentEl, "div", "ad-lib-mode")
      mode.setAttribute("aria-live", "polite")
      const list = element(this.contentEl, "div", "ad-lib-list")
      form.onsubmit = async event => {
        event.preventDefault()
        if (!query.value.trim() || submit.disabled) return
        list.replaceChildren()
        mode.textContent = "检索中…"
        submit.disabled = true
        const bm25_only = manual.checked
        try {
          const result = await modalSearch(dir, { query: query.value, bm25_only,
            project: scope.value === "project" ? refs?.project : undefined,
            ancestor: scope.value === "ancestor" ? refs?.ancestor : undefined }, remote)
          mode.textContent = modeLabel(result, bm25_only) + (result.hits.length ? "" : " · 未找到证据")
          for (const hit of result.hits) {
            const row = element(list, "article", "ad-lib-hit")
            const head = element(row, "div", "ad-lib-form")
            if (hit.status) {
              head.dataset.status = hit.status
              element(head, "span", "ad-status-dot").title = labels[hit.status]
            }
            const title = hit.code ? "[" + hit.code + "] " + hit.title : [hit.title, hit.heading].filter(Boolean).join(" · ")
            const show = () => {
              if (hit.card_id) { this.close(); open(hit.card_id) }
              else notify(".desk/context/" + hit.context_file)
            }
            button(head, "ad-lib-link", title, show)
            element(head, "small", "ad-lib-mode", hit.staleness_label)
            if (hit.timestamp) timeLabel(head, "", hit.timestamp)
            if (hit.card_id) button(head, "", "复制 read_card", () => {
              void navigator.clipboard.writeText("read_card " + JSON.stringify(hit.backlink.args))
                .then(() => notify("已复制"), () => notify("复制失败"))
            })
            element(row, "div", "ad-lib-snippet", hit.snippet).onclick = show
          }
        } catch (error) { mode.textContent = "检索失败 · " + String(error) }
        finally { submit.disabled = false }
      }
      query.focus()
    }
  }
  new LibrarianModal(app).open()
}
