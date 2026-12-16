// Full-session context browser with atomic batch deletion, encrypted reasoning
// protection, and prominent Undo support.

import type {
  BatchDeleteResult,
  Block,
  Loaded,
  SessionMessage,
  UndoListResult,
  UndoResult,
} from "../message"
import { type Label, bind, countLabel, label, localSummary, resolve, t, text } from "./i18n"
import { type BrowserApi, blockTag, mountEditor, openModal, protectedBadge } from "./modal"
import {
  ASSISTANT, DOWN, PREVIEW_LIMIT, REFRESH, SEARCH, TEXT, THOUGHT, TOOL, UNDO, UP, USER,
  element, humanize, icon, iconButton, makeArmed,
} from "./styles"

/**
 * Opens the full-session context browser for `sessionId`.
 *
 * - The header tracks available undo snapshots and navigates loaded blocks.
 * - Bulk deletion runs in a single SQLite transaction via `api.batchDelete(...)`,
 *   producing a single Undo snapshot for the entire batch.
 * - Protected encrypted reasoning blocks are clearly labeled and cannot be
 *   checked, edited, or deleted.
 */
export function openSessionBrowser(
  sessionId: string,
  api: BrowserApi,
  notify?: (message: string) => void,
): void {
  let messages: SessionMessage[] = []
  let dirty = false
  const dirtyMessages = new Set<string>()
  let cursor = Number.MAX_SAFE_INTEGER
  let hasMore = false
  let revision = 0
  const PAGE_SIZE = 30

  const { panel, close, topBar, actions, subtitleNode, error, clearError } = openModal(
    label("Session context"),
    sessionId,
    () => {
      if (dirtyMessages.size > 0) {
        if (!window.confirm(t("Discard changes to {0} and close?", countLabel(dirtyMessages.size, "message")))) return false
      } else if (dirty && !window.confirm(t("Session history has changed. Close and reload the page?"))) {
        return false
      }
      if (dirty) location.reload()
      return true
    },
  )
  panel.classList.add("oce-browser")

  const undoBtn = element("button", "oce-btn") as HTMLButtonElement
  undoBtn.setAttribute("data-undo", "1")
  undoBtn.setAttribute("disabled", "1")
  bind(undoBtn, "title", () => { undoBtn.title = t("Undo the last saved change") })

  const undoCaption = document.createTextNode("")
  undoBtn.append(icon(UNDO), undoCaption)
  const undoGuard = makeArmed(undoBtn, label("Undo ({0})", 0), label("Undo change?"), 5000, (caption) => {
    undoCaption.data = caption
  })

  const refresh = iconButton(REFRESH, label("Reload session"))
  actions.prepend(undoBtn, refresh)
  const searchBar = element("div", "oce-search")
  const search = element("input")
  search.type = "search"
  bind(search, "search", () => {
    search.placeholder = t("Find in loaded messages")
    search.setAttribute("aria-label", t("Search loaded messages, tool names, and summaries"))
    search.title = t("Ctrl+F: Find. Enter: Next match. Shift+Enter: Previous match.")
  })
  const counter = element("span", "oce-match", "Ctrl+F")
  counter.setAttribute("role", "status")
  const prev = iconButton(UP, label("Previous match (Shift+Enter)"))
  const next = iconButton(DOWN, label("Next match (Enter)"))
  prev.disabled = next.disabled = true
  searchBar.append(icon(SEARCH), search, counter, prev, next)
  topBar.insertBefore(searchBar, actions)

  const noticeBox = element("div", "oce-notice")
  noticeBox.setAttribute("role", "status")
  noticeBox.hidden = true
  const errorBox = panel.querySelector(".oce-error")
  if (errorBox && errorBox.nextSibling) {
    panel.insertBefore(noticeBox, errorBox.nextSibling)
  } else {
    panel.appendChild(noticeBox)
  }

  let noticeTimer = 0
  const showNotice = (message: Label) => {
    noticeBox.hidden = false
    text(noticeBox, message)
    clearTimeout(noticeTimer)
    noticeTimer = window.setTimeout(() => {
      noticeBox.hidden = true
      text(noticeBox, "")
    }, 5000)
    notify?.(resolve(message))
  }

  async function refreshUndoState(): Promise<void> {
    try {
      const info = JSON.parse(await api.listUndo(sessionId)) as UndoListResult
      const count = Number(info?.count ?? 0)
      const latest = info?.entries?.[0]
      undoGuard.setLabel(label("Undo ({0})", count))
      if (count <= 0) {
        undoGuard.reset()
        undoBtn.setAttribute("disabled", "1")
        bind(undoBtn, "title", () => { undoBtn.title = t("Nothing to undo in this session") })
      } else {
        undoBtn.removeAttribute("disabled")
        bind(undoBtn, "title", () => {
          undoBtn.title = latest ? t("Last change: {0}", localSummary(latest.op, latest.summary)) : t("Undo the last saved change")
        })
      }
    } catch {
      undoBtn.setAttribute("disabled", "1")
    }
  }

  undoBtn.addEventListener("click", async () => {
    if (undoBtn.hasAttribute("disabled")) return
    if (!canReload()) return
    if (!undoGuard.consume()) return
    undoBtn.setAttribute("disabled", "1")
    panel.inert = true
    try {
      const res = JSON.parse(await api.undo(sessionId)) as UndoResult
      if (!res.ok) {
        const conflict = "Undo conflict: message content or position changed. Current data and the snapshot were preserved."
        if (res.message === conflict) error(label(conflict))
        else if (!res.message || res.message === "Nothing to undo" || res.message === "Nothing to undo.") error(label("Nothing to undo."))
        else error(res.message)
        await refreshUndoState()
        return
      }
      dirty = true
      dirtyMessages.clear()
      selected.clear()
      clearError()
      showNotice(() => {
        const notice = t("Last change undone. Undo steps left: {0}.", res.remaining)
        return res.summary ? `${localSummary(res.op, res.summary)} · ${notice}` : notice
      })
      await render(true)
    } catch (cause) {
      error(() => t("Couldn't undo the last change: {0}", humanize(cause)))
      await refreshUndoState()
    } finally {
      panel.inert = false
    }
  })

  const selected = new Set<string>()
  const keyOf = (messageId: string, at: number) => `${messageId}#${at}`

  const workspace = element("div", "oce-workspace")
  const rail = element("div", "oce-rail")
  const chipBar = element("div", "oce-chips")
  rail.append(element("span", "oce-rail-label", label("Select by type")), chipBar)
  const list = element("div", "oce-list")
  list.setAttribute("role", "region")
  bind(list, "aria-label", () => list.setAttribute("aria-label", t("Session messages")))
  list.tabIndex = 0
  workspace.append(rail, list)
  const footer = element("div", "oce-foot")
  const state = element("div", "oce-state")
  const selection = element("span", "", label("{0} selected", 0))
  selection.setAttribute("role", "status")
  const drafts = element("button", "oce-btn oce-draft")
  drafts.hidden = true
  bind(drafts, "title", () => { drafts.title = t("Go to the first unsaved message") })
  drafts.addEventListener("click", () => list.querySelector("[data-draft]")?.scrollIntoView({ block: "start" }))
  state.append(selection, drafts)
  const clear = element("button", "oce-btn", label("Clear"))
  clear.setAttribute("data-quiet", "")
  const locate = element("button", "oce-btn", label("Locate"))
  bind(locate, "title", () => { locate.title = t("Go to the first selected block") })
  locate.setAttribute("data-quiet", "")
  const removeSelected = element("button", "oce-btn")
  removeSelected.setAttribute("data-danger", "1")
  const done = element("button", "oce-btn", label("Close"))
  done.setAttribute("data-primary", "1")
  footer.append(state, clear, locate, removeSelected, done)
  panel.append(workspace, footer)

  function canReload() {
    if (!dirtyMessages.size) return true
    error(label("Save or revert your drafts before reloading."))
    drafts.click()
    return false
  }

  function paintDrafts() {
    drafts.hidden = !dirtyMessages.size
    text(drafts, label("{0} unsaved", dirtyMessages.size))
    if (!dirtyMessages.size) clearError()
  }

  const searchable = new WeakMap<HTMLElement, Block>()
  const context = element("div", "oce-context")
  let hits: HTMLElement[] = []
  let active = -1
  function jump(index: number, scroll = true) {
    context.remove()
    hits[active]?.removeAttribute("data-match")
    active = hits.length ? (index + hits.length) % hits.length : -1
    const query = search.value.trim().toLowerCase()
    text(counter, !query ? "Ctrl+F" : hits.length ? `${active + 1}/${hits.length}` : label("No matches"))
    prev.disabled = next.disabled = hits.length < 2
    const row = hits[active]
    if (!row) return
    row.setAttribute("data-match", "")
    const content = searchable.get(row)?.text ?? ""
    const at = content.toLowerCase().indexOf(query)
    if (at >= 0 && content.length > 180) {
      const start = Math.max(0, at - 48)
      const end = at + query.length
      context.replaceChildren(
        (start ? "..." : "") + content.slice(start, at), element("mark", "", content.slice(at, end)),
        content.slice(end, end + 64) + (content.length > end + 64 ? "..." : ""),
      )
      row.querySelector(".oce-head")?.after(context)
    }
    if (scroll) row.scrollIntoView({ block: "center" })
  }
  function find(scroll = false) {
    const current = hits[active]
    current?.removeAttribute("data-match")
    const query = search.value.trim().toLowerCase()
    hits = []
    if (query) {
      for (const row of list.querySelectorAll<HTMLElement>("[data-key]")) {
        const block = searchable.get(row)
        if (block && [block.text, block.name, block.summary].some((s) => s?.toLowerCase().includes(query))) hits.push(row)
      }
    }
    jump(scroll ? 0 : Math.max(0, hits.indexOf(current)), scroll)
  }
  search.addEventListener("input", () => find(true))
  search.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return
    event.preventDefault()
    jump(active + (event.shiftKey ? -1 : 1))
  })
  prev.addEventListener("click", () => jump(active - 1))
  next.addEventListener("click", () => jump(active + 1))

  const scrollToFirstSelected = () => {
    const first = list.querySelector("[data-selected]") as HTMLElement | null
    if (first) first.scrollIntoView({ block: "nearest" })
  }

  const paintSelection = (changed?: HTMLElement) => {
    const rows = changed ? [changed] : list.querySelectorAll<HTMLElement>("[data-key]")
    for (const row of rows) {
      const key = row.getAttribute("data-key") ?? ""
      const isProtected = row.getAttribute("data-protected") === "1"
      const on = !isProtected && selected.has(key)
      row.toggleAttribute("data-selected", on)
      const box = row.querySelector("input[type=checkbox]") as HTMLInputElement | null
      if (box) box.checked = on
    }
    if (changed) {
      const key = changed.getAttribute("data-key")!
      for (const group of chipGroups) {
        if (!group.keys.has(key)) continue
        group.count += selected.has(key) ? 1 : -1
        paintChip(group)
      }
    } else {
      for (const group of chipGroups) {
        group.count = 0
        for (const key of group.keys) if (selected.has(key)) group.count++
        paintChip(group)
      }
    }
    paintRemove()
  }

  type Chip = { button: HTMLButtonElement; total: HTMLElement; keys: Set<string>; count: number }
  const chipGroups: Chip[] = []
  const removeGuard = makeArmed(removeSelected, label("Delete selected"), label("Delete selected?"), 6000)

  function paintRemove() {
    const count = selected.size
    text(selection, label("{0} selected", count))
    removeGuard.reset()
    removeGuard.setArmedLabel(() => t("Delete {0}?", countLabel(count, "block")))
    clear.disabled = locate.disabled = removeSelected.disabled = !count
  }

  function paintChip({ button, total, keys, count }: Chip) {
    text(total, count ? `${count}/${keys.size}` : String(keys.size))
    button.setAttribute("aria-pressed", count === 0 ? "false" : count === keys.size ? "true" : "mixed")
    button.toggleAttribute("data-primary", count > 0)
  }

  function buildChips() {
    chipGroups.length = 0
    const kinds = { reasoning: new Set<string>(), text: new Set<string>(), tool: new Set<string>() }
    const tools = new Map<string, Set<string>>()
    for (const row of list.querySelectorAll<HTMLElement>("[data-key]:not([data-protected])")) {
      const { key, kind, tool } = row.dataset
      if (!key || (kind !== "reasoning" && kind !== "text" && kind !== "tool")) continue
      kinds[kind].add(key)
      if (tool) {
        const keys = tools.get(tool) ?? new Set<string>()
        keys.add(key)
        tools.set(tool, keys)
      }
    }
    for (const key of selected) {
      if (!kinds.reasoning.has(key) && !kinds.text.has(key) && !kinds.tool.has(key)) selected.delete(key)
    }
    const add = (caption: Label, keys: Set<string>, glyph?: string) => {
      if (!keys.size) return
      const button = element("button", "oce-btn")
      button.setAttribute("data-small", "1")
      if (!glyph) button.setAttribute("data-tool-group", "")
      const total = element("span", "oce-count")
      const name = element("span", glyph ? "oce-kind" : "oce-clip")
      if (glyph) name.append(icon(glyph), element("span", "", caption))
      else name.append(resolve(caption))
      button.append(name, total)
      bind(button, "title", () => { button.title = t("Select or deselect all blocks: {0}", resolve(caption)) })
      const group = { button, total, keys, count: 0 }
      for (const key of keys) if (selected.has(key)) group.count++
      button.addEventListener("click", () => toggleGroup(group))
      chipGroups.push(group)
      paintChip(group)
    }
    add(label("Reasoning"), kinds.reasoning, THOUGHT)
    add(label("Text"), kinds.text, TEXT)
    add(label("Tools"), kinds.tool, TOOL)
    const kindCount = chipGroups.length
    for (const name of Array.from(tools.keys()).sort()) add(name, tools.get(name)!)
    chipBar.replaceChildren(...chipGroups.map((group) => group.button))
    if (tools.size) chipGroups[kindCount].button.before(element("span", "oce-rail-label", label("Select by tool")))
    const messageCount = messages.length
    const blockCount = list.querySelectorAll("[data-key]").length
    text(subtitleNode, () => t("Loaded: {0}, {1}", countLabel(messageCount, "message"), countLabel(blockCount, "block")))
    find()
    paintRemove()
  }

  const toggleGroup = ({ keys, count }: Chip) => {
    const all = count === keys.size
    for (const key of keys) {
      if (all) selected.delete(key)
      else selected.add(key)
    }
    paintSelection()
    if (selected.size > 0) scrollToFirstSelected()
  }

  async function render(force = false) {
    if (dirtyMessages.size > 0 && !force) {
      if (!window.confirm(t("Discard changes to {0} and reload?", countLabel(dirtyMessages.size, "message")))) return
    }
    dirtyMessages.clear()
    paintDrafts()
    const current = ++revision
    list.replaceChildren(element("div", "oce-empty", label("Loading...")))
    messages = []
    text(subtitleNode, label("Loading session..."))
    find()
    chipGroups.length = 0
    chipBar.replaceChildren()
    clear.disabled = locate.disabled = removeSelected.disabled = true
    let windowData: { messages: SessionMessage[]; hasMore: boolean; nextCursor?: number | null }
    try {
      windowData = JSON.parse(
        await api.session(sessionId, PAGE_SIZE, Number.MAX_SAFE_INTEGER),
      ) as { messages: SessionMessage[]; hasMore: boolean; nextCursor?: number | null }
      if (current !== revision || !panel.isConnected) return
      clearError()
    } catch (cause) {
      if (current !== revision || !panel.isConnected) return
      list.replaceChildren()
      selected.clear()
      buildChips()
      error(() => t("Couldn't load the session: {0}", humanize(cause)))
      await refreshUndoState()
      return
    }
    messages = windowData.messages
    cursor = windowData.nextCursor ?? messages[0]?.seq ?? Number.MAX_SAFE_INTEGER
    hasMore = windowData.hasMore
    list.replaceChildren(...messages.map(renderMessage))
    if (!messages.length && !hasMore) list.append(element("div", "oce-empty", label("No editable messages in this session.")))
    ensureMoreButton()
    buildChips()
    if (search.value.trim()) jump(0)
    else list.scrollTop = list.scrollHeight
    await refreshUndoState()
  }

  function ensureMoreButton() {
    const existing = list.querySelector("[data-oce-more]")
    if (!hasMore) {
      existing?.remove()
      return
    }
    if (existing) return
    const more = element("button", "oce-btn", label("Load earlier messages"))
    more.setAttribute("data-small", "1")
    more.setAttribute("data-oce-more", "1")
    more.addEventListener("click", async () => {
      const current = revision
      text(more, label("Loading..."))
      more.setAttribute("disabled", "1")
      try {
        const page = JSON.parse(await api.session(sessionId, PAGE_SIZE, cursor)) as {
          messages: SessionMessage[]
          hasMore: boolean
          nextCursor?: number | null
        }
        if (current !== revision || !more.isConnected) return
        const older = page.messages
        const anchor = list.querySelector(".oce-card")
        const before = anchor?.getBoundingClientRect().top
        list.prepend(...older.map(renderMessage))
        messages = [...older, ...messages]
        cursor = page.nextCursor ?? older[0]?.seq ?? cursor
        hasMore = page.hasMore
        buildChips()
        more.remove()
        if (!messages.length && !hasMore) list.append(element("div", "oce-empty", label("No editable messages in this session.")))
        ensureMoreButton()
        if (anchor && before !== undefined) list.scrollTop += anchor.getBoundingClientRect().top - before
        clearError()
      } catch (cause) {
        if (current !== revision || !more.isConnected) return
        text(more, label("Load earlier messages"))
        more.removeAttribute("disabled")
        error(() => t("Couldn't load earlier messages: {0}", humanize(cause)))
      }
    })
    list.insertBefore(more, list.firstChild)
  }

  const renderMessage = (message: SessionMessage): HTMLElement => {
    const card = element("div", "oce-card")
    card.dataset.role = message.type
    const head = element("div", "oce-head oce-message-head")
    const user = message.type === "user"
    const role = element("span", "oce-role")
    role.append(icon(user ? USER : ASSISTANT, 17), element("span", "", label(user ? "You" : "Assistant")))
    const blocks = message.blocks.map((block) => ({ ...block }))
    const blockCount = () => countLabel(blocks.length, "block")
    const headTag = element("span", "oce-count", blockCount)
    const id = element("span", "oce-id", message.id)
    id.title = message.id
    const draft = element("span", "oce-draft", label("Unsaved"))
    draft.hidden = true
    head.append(role, element("span", "oce-seq", `#${message.seq}`), headTag, id, draft)

    const actions = element("div", "oce-actions")

    const hasProtectedBlocks = () => blocks.some((b) => b.protected)

    const dropMessage = element("button", "oce-btn")
    dropMessage.setAttribute("data-small", "1")
    dropMessage.setAttribute("data-danger", "1")
    const dropGuard = makeArmed(dropMessage, label("Delete message"), label("Delete message?"))
    const syncDropMessageState = () => {
      if (hasProtectedBlocks()) {
        dropGuard.reset()
        dropMessage.setAttribute("disabled", "1")
        bind(dropMessage, "title", () => { dropMessage.title = t("This message contains encrypted reasoning and can't be deleted.") })
      } else {
        dropMessage.removeAttribute("disabled")
        bind(dropMessage, "title", () => {
          dropMessage.title = t(user ? "Delete every block in your message" : "Delete every block in this reply")
        })
      }
    }
    dropMessage.addEventListener("click", async () => {
      if (dropMessage.hasAttribute("disabled")) return
      if (!canReload() || !dropGuard.consume()) return
      panel.inert = true
      try {
        await api.remove(message.id)
        dirty = true
        dirtyMessages.delete(message.id)
        await render(true)
      } catch (cause) {
        error(() => t("Couldn't delete the message: {0}", humanize(cause)))
      } finally {
        panel.inert = false
      }
    })

    syncDropMessageState()
    const body = element("div", "oce-blocks")
    const revert = element("button", "oce-btn", label("Revert"))
    revert.setAttribute("data-small", "")
    revert.hidden = true
    bind(revert, "title", () => { revert.title = t("Discard unsaved changes to this message") })
    const setDraft = (value: boolean) => {
      if (value) dirtyMessages.add(message.id)
      else dirtyMessages.delete(message.id)
      card.toggleAttribute("data-draft", value)
      draft.hidden = revert.hidden = !value
      text(headTag, blockCount)
      paintDrafts()
      paintSave()
    }

    const rebuild = () => {
      body.innerHTML = ""
      let reasoningSeen = 0
      let textSeen = 0
      blocks.forEach((block, index) => {
        const row = element("div", "oce-block")
        searchable.set(row, block)
        row.setAttribute("data-kind", block.kind)
        if (block.kind === "tool" && block.name) row.dataset.tool = block.name
        row.setAttribute("data-key", keyOf(message.id, block.at))
        if (block.protected) row.setAttribute("data-protected", "1")
        const key = keyOf(message.id, block.at)
        const selectable = block.kind !== "raw" && !block.protected
        if (selectable && selected.has(key)) {
          row.setAttribute("data-selected", "1")
        }
        const rowHead = element("div", "oce-head")

        if (selectable) {
          const check = document.createElement("input")
          check.type = "checkbox"
          check.checked = selected.has(key)
          bind(check, "selection", () => {
            check.title = t("Select this block for deletion")
            check.setAttribute("aria-label", t("Select block {0} in message {1}", block.at, message.seq))
          })
          check.addEventListener("change", () => {
            if (check.checked) selected.add(key)
            else selected.delete(key)
            paintSelection(row)
          })
          rowHead.appendChild(check)
        }

        let tag: Label
        if (block.kind === "reasoning") {
          const ordinal = ++reasoningSeen
          tag = () => `${t("Reasoning")} ${ordinal}`
        } else if (block.kind === "text") {
          const ordinal = ++textSeen
          tag = () => `${t("Text")} ${ordinal}`
        } else if (block.kind === "tool") {
          tag = block.name ?? label("Tool")
        } else {
          tag = () => `${t("Other")} ${block.name ?? ""}`.trim()
        }
        rowHead.appendChild(blockTag(block, tag))

        if (block.protected) {
          rowHead.appendChild(protectedBadge(block))
        } else if (block.kind !== "raw") {
          const drop = element("button", "oce-btn")
          drop.setAttribute("data-small", "1")
          drop.setAttribute("data-danger", "1")
          const guard = makeArmed(drop, label("Delete"), label("Delete block?"), 3000)
          drop.addEventListener("click", () => {
            if (!guard.consume()) return
            blocks.splice(index, 1)
            setDraft(true)
            rebuild()
            buildChips()
          })
          rowHead.appendChild(drop)
        }
        row.appendChild(rowHead)

        if (block.protected) {
          if (block.text) {
            const preview = element("div", "oce-preview", block.text.slice(0, PREVIEW_LIMIT))
            preview.style.marginTop = "6px"
            row.appendChild(preview)
          }
        } else if (block.kind === "tool") {
          const meta = element("div", "oce-meta", block.summary)
          const size = block.size
          if (size) {
            if (block.summary) meta.append("\n")
            meta.append(element("span", "", () => t("Output: {0}", countLabel(size, "character"))))
          }
          row.appendChild(meta)
        } else if (block.kind === "raw") {
          row.appendChild(element("div", "oce-meta", label("This raw part is hidden and will be saved unchanged.")))
        } else {
          row.appendChild(
            mountEditor(block, () => {
              if (!dirtyMessages.has(message.id)) setDraft(true)
              if (search.value) find()
            }),
          )
        }
        body.appendChild(row)
      })
      if (!blocks.length) body.append(element("div", "oce-meta", label("No blocks left. Choose Revert to restore them or confirm deletion to remove the message.")))
    }
    rebuild()
    revert.addEventListener("click", () => {
      if (!window.confirm(t("Discard unsaved changes to this message?"))) return
      blocks.splice(0, blocks.length, ...message.blocks.map((block) => ({ ...block })))
      setDraft(false)
      rebuild()
      buildChips()
    })

    const initial = new Set(message.blocks.map((block) => block.at))
    const save = element("button", "oce-btn")
    save.setAttribute("data-small", "1")
    save.setAttribute("data-primary", "1")
    const saveGuard = makeArmed(save, label("Save"), label("Save changes?"))
    const paintSave = () => {
      saveGuard.reset()
      save.disabled = !dirtyMessages.has(message.id)
      saveGuard.setArmedLabel(label(blocks.length ? "Save changes?" : "Delete message?"))
      if (blocks.length === 0) {
        saveGuard.setLabel(label("Delete empty message"))
        save.removeAttribute("data-primary")
        save.setAttribute("data-danger", "1")
        return
      }
      saveGuard.setLabel(label("Save"))
      save.setAttribute("data-primary", "1")
      save.removeAttribute("data-danger")
    }
    paintSave()
    save.addEventListener("click", async () => {
      if (!saveGuard.consume()) return
      if (blocks.length === 0) {
        if (dirtyMessages.size > 1) {
          error(label("Save or revert your other drafts before deleting this empty message."))
          return
        }
        panel.inert = true
        try {
          await api.remove(message.id)
          dirty = true
          await render(true)
        } catch (cause) {
          error(() => t("Couldn't delete the message: {0}", humanize(cause)))
        } finally {
          panel.inert = false
        }
        return
      }
      panel.inert = true
      try {
        const current = JSON.parse(await api.load(message.id)) as Loaded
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
        const saved = JSON.parse(await api.save(message.id, merged[0]?.text ?? "", merged)) as Loaded
        blocks.length = 0
        blocks.push(...saved.blocks.map((block) => ({ ...block })))
        initial.clear()
        for (const block of saved.blocks) initial.add(block.at)

        // Saving can renumber blocks. Refresh the snapshot and clear stale selections
        // so a later batch delete can't target the wrong blocks.
        const outerMsg = messages.find((m) => m.id === message.id)
        if (outerMsg) {
          outerMsg.blocks = saved.blocks.map((block) => ({ ...block }))
          outerMsg.text = saved.text
        }
        const prefix = `${message.id}#`
        for (const key of Array.from(selected)) {
          if (key.startsWith(prefix)) selected.delete(key)
        }
        setDraft(false)
        syncDropMessageState()
        rebuild()
        buildChips()
        dirty = true
        clearError()
        await refreshUndoState()
        saveGuard.setLabel(label("Saved"))
        setTimeout(() => { if (!dirtyMessages.has(message.id)) paintSave() }, 1500)
      } catch (cause) {
        error(() => t("Couldn't save the message: {0}", humanize(cause)))
      } finally {
        panel.inert = false
      }
    })

    actions.append(revert, save, dropMessage)
    head.appendChild(actions)
    card.append(head, body)
    return card
  }

  clear.addEventListener("click", () => {
    selected.clear()
    paintSelection()
  })

  locate.addEventListener("click", () => {
    if (selected.size === 0) return
    scrollToFirstSelected()
  })

  /** Single-transaction atomic batch deletion via `api.batchDelete(...)`. */
  removeSelected.addEventListener("click", async () => {
    if (selected.size === 0) return
    if (!canReload() || !removeGuard.consume()) return
    const byMessage = new Map<string, number[]>()
    for (const key of selected) {
      const hash = key.lastIndexOf("#")
      const id = key.slice(0, hash)
      const at = Number.parseInt(key.slice(hash + 1), 10)
      if (!id || Number.isNaN(at)) continue
      const listAts = byMessage.get(id) ?? []
      listAts.push(at)
      byMessage.set(id, listAts)
    }
    const items = Array.from(byMessage.entries()).map(([id, ats]) => ({ id, ats }))
    panel.inert = true
    try {
      const res = JSON.parse(await api.batchDelete(sessionId, items)) as BatchDeleteResult
      selected.clear()
      if (res.deletedBlocks > 0) {
        dirty = true
        showNotice(() => {
          const extra = res.skippedProtected > 0 ? t(" Skipped {0}.", countLabel(res.skippedProtected, "encrypted reasoning block")) : ""
          return t("Deleted {0}.{1} Select Undo at the top to reverse this change.", countLabel(res.deletedBlocks, "block"), extra)
        })
      }
      await render(true)
      if (!res.deletedBlocks && res.skippedProtected > 0 && errorBox?.hasAttribute("hidden")) {
        error(() => t("Nothing deleted. Skipped {0}.", countLabel(res.skippedProtected, "encrypted reasoning block")))
      }
    } catch (cause) {
      error(() => t("Couldn't delete the selected blocks: {0}", humanize(cause)))
    } finally {
      panel.inert = false
    }
  })

  refresh.addEventListener("click", () => {
    if (dirtyMessages.size > 0 && !window.confirm(t("Discard changes to {0} and reload?", countLabel(dirtyMessages.size, "message")))) return
    dirtyMessages.clear()
    selected.clear()
    void render(true)
  })

  done.addEventListener("click", () => close())

  void render()
}
