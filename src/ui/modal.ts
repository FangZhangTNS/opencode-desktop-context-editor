// Modal dialog framework, text editors, single-message editor, and insert modal.

import type { Block, Loaded } from "../message"
import { type Label, bind, countLabel, label, languageButton, resolve, t, text } from "./i18n"
import {
  ACTIONS,
  CLOSE,
  LOCK,
  TEXT,
  THOUGHT,
  TOOL,
  LAUNCHER,
  MODAL,
  PREVIEW_LIMIT,
  STYLE_ID,
  element,
  ensureStyle,
  humanize,
  icon,
  iconButton,
  makeArmed,
} from "./styles"

export type BrowserApi = {
  load: (id: string) => Promise<string>
  save: (id: string, text: string, blocks: Block[], allowProtected?: boolean) => Promise<string>
  remove: (id: string) => Promise<boolean>
  batchDelete: (
    sessionId: string,
    items: Array<{ id: string; ats: number[] }>,
    allowProtected?: boolean,
  ) => Promise<string>
  insert: (after: string, text: string, kind: "user" | "assistant") => Promise<string>
  session: (id: string, limit: number, before: number) => Promise<string>
  toolInTurn: (id: string, name: string, ordinal: number) => Promise<string>
  toolByCallId?: (sessionId: string, callId: string) => Promise<string>
  toolByCallIds: (sessionId: string, callIds: readonly string[]) => Promise<string>
  undo: (sessionId: string) => Promise<string>
  listUndo: (sessionId: string) => Promise<string>
}

export type Api = BrowserApi & {
  currentSession: () => string
  openBrowser: (sessionID: string) => void
}

/**
 * Key handlers registered by open modals. A hot reload tears the plugin down
 * without closing its panels, so teardown drops these listeners explicitly.
 */
const activeKeys = new Set<(event: KeyboardEvent) => void>()
const modalStack: HTMLElement[] = []

/** Removes every tracked element of this plugin; used by teardown. */
export function clearTracked(keepModals = false): void {
  for (const selector of [`[${ACTIONS}]`, `[${LAUNCHER}]`]) {
    for (const node of Array.from(document.querySelectorAll(selector))) node.remove()
  }
  if (!keepModals) {
    for (const node of Array.from(document.querySelectorAll(`[${MODAL}]`))) node.remove()
    modalStack.length = 0
  }
  for (const onKey of activeKeys) document.removeEventListener("keydown", onKey, true)
  activeKeys.clear()
  document.getElementById(STYLE_ID)?.remove()
}

/**
 * Leaves open panels readable after a hot reload instead of deleting work in
 * progress: inputs are frozen and a note explains how to recover.
 */
export function freezePanels(): void {
  for (const overlay of Array.from(document.querySelectorAll(`[${MODAL}]`))) {
    const panel = overlay.querySelector(".oce-panel")
    if (!panel) continue
    const note = document.createElement("div")
    note.className = "oce-error"
    note.textContent = t("The plugin has reloaded. Copy any unsaved changes, then press Ctrl+R to reload the window.")
    panel.insertBefore(note, panel.firstChild)
    for (const button of Array.from(panel.querySelectorAll("button"))) {
      button.setAttribute("disabled", "1")
    }
    for (const area of Array.from(panel.querySelectorAll("textarea"))) {
      ;(area as HTMLTextAreaElement).readOnly = true
    }
  }
}

export function openModal(
  title: Label,
  subtitle: Label,
  beforeClose?: () => boolean,
): {
  panel: HTMLElement
  topBar: HTMLElement
  actions: HTMLElement
  subtitleNode: HTMLElement
  close: (force?: boolean) => void
  error: (title: Label, detail?: string[]) => void
  clearError: () => void
} {
  ensureStyle()
  const overlay = element("div", "oce-modal")
  overlay.setAttribute(MODAL, "panel")
  const panel = element("div", "oce-panel")
  panel.setAttribute("role", "dialog")
  panel.setAttribute("aria-modal", "true")
  bind(panel, "title", () => panel.setAttribute("aria-label", resolve(title)))
  panel.tabIndex = -1
  const topBar = element("div", "oce-topbar")
  const titleCol = element("div", "oce-titlecol")
  const subtitleNode = element("div", "oce-sub", subtitle)
  bind(subtitleNode, "title", () => { subtitleNode.title = resolve(subtitle) })
  titleCol.append(element("h2", "oce-title", title), subtitleNode)
  const actions = element("div", "oce-tools")
  const dismiss = iconButton(CLOSE, label("Close (Esc)"))
  actions.append(languageButton(panel), dismiss)
  topBar.append(titleCol, actions)
  panel.append(topBar)
  const errorBox = element("div", "oce-error")
  errorBox.setAttribute("role", "alert")
  errorBox.hidden = true
  panel.appendChild(errorBox)
  overlay.appendChild(panel)

  const previous = document.activeElement as HTMLElement | null
  modalStack.push(overlay)
  const close = (force = false) => {
    if (!force && panel.inert) return
    if (!force && beforeClose && !beforeClose()) return
    document.removeEventListener("keydown", onKey, true)
    activeKeys.delete(onKey)
    const idx = modalStack.lastIndexOf(overlay)
    if (idx >= 0) modalStack.splice(idx, 1)
    overlay.remove()
    previous?.focus?.()
  }
  dismiss.addEventListener("click", () => close())
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close()
  })
  const onKey = (event: KeyboardEvent) => {
    // Only the topmost open modal handles Escape/Tab trapping.
    if (modalStack[modalStack.length - 1] !== overlay) return
    if (event.isComposing) return
    if (event.key === "Escape") {
      event.stopPropagation()
      event.preventDefault()
      const search = panel.querySelector<HTMLInputElement>(".oce-search input")
      if (search && search === document.activeElement && search.value) {
        search.value = ""
        search.dispatchEvent(new Event("input"))
        return
      }
      close()
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      const search = panel.querySelector<HTMLInputElement>(".oce-search input")
      if (!search) return
      event.preventDefault()
      event.stopPropagation()
      search.focus()
      search.select()
      return
    }
    if (event.key !== "Tab") return
    const focusable = Array.from(
      panel.querySelectorAll<HTMLElement>(
        'button,textarea,input,[href],[tabindex]:not([tabindex="-1"])',
      ),
    ).filter((node) => !node.hasAttribute("disabled") && node.getClientRects().length > 0)
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (document.activeElement === panel || !panel.contains(document.activeElement)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }
  document.addEventListener("keydown", onKey, true)
  activeKeys.add(onKey)
  document.body.appendChild(overlay)
  panel.focus()

  return {
    panel,
    topBar,
    actions,
    subtitleNode,
    close,
    error(message, detail) {
      errorBox.hidden = false
      text(errorBox, () => [resolve(message), ...(detail ?? [])].join("\n"))
      panel.scrollTop = 0
    },
    clearError() {
      errorBox.hidden = true
      text(errorBox, "")
    },
  }
}

export function mountTextarea(block: Block, onEdit?: () => void): HTMLTextAreaElement {
  const area = element("textarea", "oce-area") as HTMLTextAreaElement
  bind(area, "label", () => area.setAttribute("aria-label", `${t(block.kind === "reasoning" ? "Reasoning" : "Text")} #${block.at}`))
  area.spellcheck = false
  area.value = block.text
  area.rows = Math.min(12, Math.max(2, Math.ceil(block.text.length / 90)))
  area.addEventListener("input", () => {
    block.text = area.value
    onEdit?.()
  })
  return area
}

/** Keeps long content behind a preview toggle until the user asks to edit it. */
export function mountEditor(block: Block, onEdit?: () => void): HTMLElement {
  const holder = element("div")
  const long = block.text.length > PREVIEW_LIMIT
  if (!long) {
    holder.appendChild(mountTextarea(block, onEdit))
    return holder
  }
  const preview = element("div", "oce-preview", block.text.slice(0, PREVIEW_LIMIT))
  const more = element("button", "oce-btn", label("Show all ({0} characters)", block.text.length))
  more.setAttribute("data-small", "1")
  more.addEventListener("click", () => {
    const area = mountTextarea(block, onEdit)
    holder.replaceChildren(area)
    area.focus()
  })
  const bar = element("div", "oce-row")
  bar.style.marginTop = "6px"
  bar.appendChild(more)
  holder.append(preview, bar)
  return holder
}

export function blockTag(block: Block, label: Label): HTMLElement {
  const tag = element("span", "oce-tag")
  const glyph = block.kind === "tool" ? TOOL : block.kind === "reasoning" ? THOUGHT : TEXT
  const name = element("span", "oce-clip", label)
  bind(name, "title", () => { name.title = resolve(label) })
  tag.append(icon(glyph, 15), name, element("span", "oce-index", `#${block.at}`))
  return tag
}

export function protectedBadge(block: Block): HTMLElement {
  const badge = element("span", "oce-badge-protected")
  badge.append(icon(LOCK, 14), element("span", "", label("Encrypted (read-only)")))
  bind(badge, "title", () => {
    const reason = block.protectedReason?.replace(/^Protected reasoning /, "")
    badge.title = [t("Encrypted reasoning can't be edited or deleted."), reason].filter(Boolean).join(" ")
  })
  return badge
}

/** Single-message block editor modal. Protected encrypted reasoning blocks are read-only. */
export function openEditor(
  loaded: Loaded,
  api: BrowserApi,
  notify: (m: string) => void,
  focusAt: number,
): void {
  const title = label(loaded.kind === "user" ? "Edit your message" : "Edit assistant reply")
  let changed = false
  const { panel, close, error, subtitleNode: subtitle } = openModal(title, "", () =>
    !changed || window.confirm(t("Discard unsaved changes?")),
  )
  const blocks: Block[] = loaded.blocks.map((block) => ({ ...block }))
  const body = element("div", "oce-body")
  const saveBtn = element("button", "oce-btn")
  saveBtn.disabled = true
  const updateSubtitle = () => text(subtitle, () =>
    `${countLabel(blocks.length, "block")} | ${t(changed ? "Unsaved" : "Undo saved edits in Session context")}`,
  )
  const markChanged = () => {
    if (saveBtn.hasAttribute("data-armed")) saveGuard.reset()
    if (changed) return
    changed = true
    saveBtn.disabled = false
    updateSubtitle()
  }

  const rebuild = () => {
    updateSubtitle()
    body.innerHTML = ""
    let reasoningSeen = 0
    let textSeen = 0
    blocks.forEach((block, index) => {
      const card = element("div", "oce-card")
      card.setAttribute("data-kind", block.kind)
      if (block.protected) card.setAttribute("data-protected", "1")
      const head = element("div", "oce-head")

      const number = block.kind === "reasoning" ? ++reasoningSeen : block.kind === "text" ? ++textSeen : undefined
      const kind = { reasoning: "Reasoning", text: "Text", tool: "Tool", raw: "Other" } as const
      head.appendChild(blockTag(block, () => `${t(kind[block.kind])} ${number ?? block.name ?? ""}`.trim()))
      if (block.protected) head.appendChild(protectedBadge(block))

      if (block.kind !== "raw" && !block.protected) {
        const drop = element("button", "oce-btn")
        drop.setAttribute("data-small", "1")
        drop.setAttribute("data-danger", "1")
        const guard = makeArmed(drop, label("Delete block"), label("Delete block?"))
        drop.addEventListener("click", () => {
          if (!guard.consume()) return
          if (blocks.length <= 1) {
            notify(t("This is the last block. Use Delete on the message itself to remove it."))
            return
          }
          blocks.splice(index, 1)
          markChanged()
          rebuild()
        })
        head.appendChild(drop)
      }
      card.appendChild(head)

      if (block.protected) {
        if (block.text) {
          const preview = element("div", "oce-preview", block.text.slice(0, PREVIEW_LIMIT))
          preview.style.marginTop = "6px"
          card.appendChild(preview)
        }
      } else if (block.kind === "tool") {
        const meta = element(
          "div",
          "oce-meta",
          () => [block.summary, block.size ? t("Output: {0}", countLabel(block.size, "character")) : ""].filter(Boolean).join("\n"),
        )
        card.appendChild(meta)
      } else if (block.kind === "raw") {
        card.appendChild(element("div", "oce-meta", label("This raw part is hidden and will be saved unchanged.")))
      } else {
        card.appendChild(mountEditor(block, markChanged))
      }
      body.appendChild(card)
    })
  }
  rebuild()

  const initial = new Set(loaded.blocks.map((block) => block.at))
  const row = element("div", "oce-foot")
  const cancel = element("button", "oce-btn", label("Cancel"))
  cancel.addEventListener("click", () => close())
  saveBtn.setAttribute("data-primary", "1")
  const saveGuard = makeArmed(saveBtn, label("Save"), label("Save changes?"))
  saveBtn.addEventListener("click", async () => {
    if (!saveGuard.consume()) return
    panel.inert = true
    try {
      const current = JSON.parse(await api.load(loaded.id)) as Loaded
      const edited = new Map(blocks.map((block) => [block.at, block]))
      const merged: Block[] = []
      for (const block of current.blocks) {
        if (block.protected) {
          merged.push(block)
          continue
        }
        const mine = edited.get(block.at)
        if (mine) {
          merged.push(mine.kind === block.kind ? { ...block, text: mine.text } : block)
          continue
        }
        if (!initial.has(block.at)) merged.push(block)
      }
      const saved = JSON.parse(await api.save(loaded.id, merged[0]?.text ?? "", merged)) as Loaded
      close(true)
      notify(t("Saved {0}. Reloading...", saved.id))
      setTimeout(() => location.reload(), 1200)
    } catch (cause) {
      panel.inert = false
      error(() => t("Couldn't save the message: {0}", humanize(cause)))
    }
  })
  row.append(cancel, saveBtn)
  panel.append(body, row)

  const cards = panel.querySelectorAll(".oce-card")
  const cardIndex = blocks.findIndex((block) => block.at === focusAt)
  const card = cards[cardIndex >= 0 ? cardIndex : focusAt] as HTMLElement | undefined
  const target = card?.querySelector("textarea") as HTMLTextAreaElement | null
  card?.scrollIntoView({ block: "nearest" })
  if (target) {
    target.focus()
    target.scrollIntoView({ block: "nearest" })
  }
}

export function openInsert(afterId: string, api: BrowserApi, notify: (m: string) => void): void {
  const area = element("textarea", "oce-area")
  const { panel, close, error } = openModal(label("Insert message"), label("After {0}", afterId), () =>
    !area.value.trim() || window.confirm(t("Discard this draft?")),
  )
  panel.classList.add("oce-insert")
  const body = element("div", "oce-body")
  let kind: "user" | "assistant" = "user"

  const picker = element("div", "oce-row oce-picker")
  picker.append(element("span", "oce-tag", label("Sender")))
  const chips: HTMLButtonElement[] = []
  const makeChip = (value: "user" | "assistant", caption: Label) => {
    const chip = element("button", "oce-btn", caption) as HTMLButtonElement
    chip.setAttribute("aria-pressed", String(kind === value))
    chip.setAttribute("data-small", "1")
    chip.addEventListener("click", () => {
      kind = value
      for (const each of chips) {
        each.setAttribute("aria-pressed", String(each === chip))
        if (each === chip) each.setAttribute("data-primary", "1")
        else each.removeAttribute("data-primary")
      }
    })
    chips.push(chip)
    return chip
  }
  const asUser = makeChip("user", label("You"))
  asUser.setAttribute("data-primary", "1")
  picker.append(asUser, makeChip("assistant", label("Assistant")))

  area.rows = 6
  bind(area, "input", () => {
    area.placeholder = t("Type a message...")
    area.setAttribute("aria-label", t("Message text"))
  })

  const row = element("div", "oce-foot")
  const cancel = element("button", "oce-btn", label("Cancel"))
  cancel.addEventListener("click", () => close())
  const add = element("button", "oce-btn")
  add.setAttribute("data-primary", "1")
  add.disabled = true
  const addGuard = makeArmed(add, label("Insert"), label("Insert message?"))
  area.addEventListener("input", () => {
    add.disabled = !area.value.trim()
    addGuard.reset()
  })
  add.addEventListener("click", async () => {
    const text = area.value.trim()
    if (!text) {
      area.focus()
      return
    }
    if (!addGuard.consume()) return
    panel.inert = true
    try {
      const created = JSON.parse(await api.insert(afterId, text, kind)) as Loaded
      close(true)
      notify(t("Inserted {0}. Reloading...", created.id))
      setTimeout(() => location.reload(), 1200)
    } catch (cause) {
      panel.inert = false
      error(() => t("Couldn't insert the message: {0}", humanize(cause)))
    }
  })
  row.append(cancel, add)
  body.append(picker, area)
  panel.append(body, row)
  area.focus()
}
