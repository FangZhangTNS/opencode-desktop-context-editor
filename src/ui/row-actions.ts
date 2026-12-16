// Timeline DOM observer and inline per-part action buttons (edit / insert / delete).

import type { BatchDeleteResult, Loaded } from "../message"
import { bind, label, t } from "./i18n"
import { type Api, clearTracked, freezePanels, openEditor, openInsert } from "./modal"
import {
  ACTIONS,
  BAR_VERSION,
  LAUNCHER,
  LIST,
  MODAL,
  PENCIL,
  PLUS,
  TRASH,
  element,
  ensureStyle,
  humanize,
  iconButton,
  makeArmed,
} from "./styles"

export type PartRef = { id: string; type: string; index: number; call?: string }
type ToolHit = { id: string; at: number } | null
const PARTS = "[data-timeline-part-id], [data-timeline-part-ids]"
const CANDIDATES = `${PARTS}, [${LAUNCHER}]`
const OWN_UI = `[${ACTIONS}], [${LAUNCHER}], [${MODAL}]`
type Row = {
  host: HTMLElement
  raw: string
  sessionId: string
  ownerId: string
  key: string | null
  calls: string[]
  bar?: HTMLElement
}

function partIds(host: HTMLElement): string {
  return host.getAttribute("data-timeline-part-id") ?? host.getAttribute("data-timeline-part-ids") ?? ""
}

function ownerId(host: HTMLElement): string {
  return host.closest("[data-message-id]")?.getAttribute("data-message-id") ?? ""
}

function matches(row: Row, sessionId: string): boolean {
  return (
    row.sessionId === sessionId && row.raw === partIds(row.host) &&
    row.ownerId === ownerId(row.host) && row.key === row.host.getAttribute("data-timeline-key") &&
    (!row.bar || row.bar.parentElement === row.host)
  )
}

async function lookupCalls(api: Api, sessionId: string, calls: string[]): Promise<ToolHit[]> {
  if (!sessionId) return calls.map(() => null)
  const hits = JSON.parse(await api.toolByCallIds(sessionId, calls)) as ToolHit[]
  if (
    !Array.isArray(hits) || hits.length !== calls.length ||
    hits.some((hit) => hit !== null && (typeof hit.id !== "string" || !hit.id || !Number.isInteger(hit.at) || hit.at < 0))
  ) {
    throw new Error(t("Invalid tool lookup result"))
  }
  return hits
}

/**
 * Parses `data-timeline-part-id` / `data-timeline-part-ids` into stored
 * `msg_<id>:<type>:<index>` references and provider `call[-_]*` entries.
 */
export function parsePartRefs(raw: string): { refs: PartRef[]; calls: string[] } {
  const refs: PartRef[] = []
  const calls: string[] = []
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    if (/^call[-_]/.test(trimmed)) {
      calls.push(trimmed)
      continue
    }
    const [id, type, index] = trimmed.split(":")
    if (!id || !id.startsWith("msg_") || !type) continue
    refs.push({ id, type, index: Number.parseInt(index ?? "0", 10) || 0 })
  }
  return { refs, calls }
}

const VALID_TOOL_IDENT = /^[A-Za-z_][A-Za-z0-9_.:-]*$/
// Match English and Chinese timeline labels when structured metadata is unavailable.
const TOOL_PHRASE = /(?:\u4f7f\u7528\u4e86|\u8c03\u7528\u4e86|used|ran)\s*\d*\s*\u4e2a?\s*([A-Za-z_][A-Za-z0-9_-]*)/i

function extractToolFromLabel(label: string | null): string {
  if (!label) return ""
  const trimmed = label.trim()
  if (!trimmed) return ""
  const explicit = trimmed.match(/(?:tool|\u5de5\u5177)\s*[:\uff1a]\s*([A-Za-z_][A-Za-z0-9_.:-]*)/i)
  if (explicit) return explicit[1]
  const phrase = trimmed.match(TOOL_PHRASE)
  if (phrase) return phrase[1]
  if (VALID_TOOL_IDENT.test(trimmed)) return trimmed
  return ""
}

/**
 * Resolves the tool name for a rendered tool group.
 * Prefers structured DOM attributes (`data-tool-name`, `data-tool`, `data-tool-id`,
 * child metadata attributes, and `aria-label`) before falling back to localized
 * Chinese/English text matching.
 */
export function toolNameFrom(host: HTMLElement): string {
  // 1. Direct structured data attributes on the host element
  for (const attr of ["data-tool-name", "data-tool", "data-tool-id"]) {
    const value = host.getAttribute(attr)?.trim()
    if (value && VALID_TOOL_IDENT.test(value)) return value
  }

  // 2. Structured data attributes on descendant tool triggers / badges
  const metaNode = host.querySelector<HTMLElement>(
    "[data-tool-name], [data-tool], [data-tool-id]",
  )
  if (metaNode) {
    for (const attr of ["data-tool-name", "data-tool", "data-tool-id"]) {
      const value = metaNode.getAttribute(attr)?.trim()
      if (value && VALID_TOOL_IDENT.test(value)) return value
    }
  }

  // 3. aria-label on host or descendant buttons/slots
  const fromHostAria = extractToolFromLabel(host.getAttribute("aria-label"))
  if (fromHostAria) return fromHostAria

  const ariaNode = host.querySelector<HTMLElement>(
    "button[aria-label], [data-slot][aria-label], [aria-label]",
  )
  if (ariaNode) {
    const fromChildAria = extractToolFromLabel(ariaNode.getAttribute("aria-label"))
    if (fromChildAria) return fromChildAria
  }

  // 4. Fallback: localized text content regex
  const text = host.textContent ?? ""
  const match = text.match(TOOL_PHRASE)
  return match ? match[1] : ""
}

/** Maps a rendered part's kind-relative ordinal to its stored `Block.at`. */
export function resolveOrdinal(loaded: Loaded, ref: PartRef): number {
  const sameKind = loaded.blocks.filter((block) => block.kind === ref.type)
  return sameKind[ref.index]?.at ?? -1
}

/** Returns the 0-based reading-order offset of this same-named tool group in its turn. */
export function sameToolOrdinal(host: HTMLElement, name: string): number {
  if (!name) return 0
  const owner = host.closest("[data-message-id]")
  if (!owner) return 0
  const peers = Array.from(owner.querySelectorAll("[data-timeline-part-ids]")) as HTMLElement[]
  let ordinal = 0
  for (const peer of peers) {
    const peerName = toolNameFrom(peer)
    if (!peerName || peerName.toLowerCase() !== name.toLowerCase()) continue
    if (peer === host) return ordinal
    ordinal += Math.max(1, parsePartRefs(partIds(peer)).calls.length)
  }
  return 0
}

/**
 * Watches the timeline and mounts edit / insert / delete action bars on every
 * rendered part, plus the floating launcher button for the session browser.
 */
export function mountMessageEditor(api: Api, notify: (message: string) => void): () => void {
  ensureStyle()

  let cachedLauncher: HTMLElement | null = null
  let disposed = false
  let rows = new WeakMap<HTMLElement, Row>()
  const inFlight = new Map<string, Promise<ToolHit>>()
  const retry = new Set<HTMLElement>()
  const dirty = new Set<HTMLElement>()
  const roots = new Set<HTMLElement>()
  let lookupSession: string | undefined
  const current = (row: Row) =>
    !disposed && row.host.isConnected && rows.get(row.host) === row && matches(row, api.currentSession())

  const mountLauncher = () => {
    if (cachedLauncher?.isConnected && cachedLauncher.hasAttribute(LAUNCHER) &&
        cachedLauncher.getAttribute("data-ver") === BAR_VERSION) return
    cachedLauncher?.remove()
    const button = document.createElement("button")
    button.setAttribute(LAUNCHER, "1")
    button.setAttribute("data-ver", BAR_VERSION)
    button.type = "button"
    bind(button, "launcher", () => {
      button.title = t("Browse and edit session history")
      button.setAttribute("aria-label", t("Open session history"))
    })
    button.innerHTML =
      `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ` +
      `stroke-linecap="round" stroke-linejoin="round">${LIST}</svg>`
    button.addEventListener("click", (event) => {
      event.preventDefault()
      event.stopPropagation()
      const id = api.currentSession()
      if (!id) {
        notify(t("Open a session first."))
        return
      }
      api.openBrowser(id)
    })
    document.body.appendChild(button)
    cachedLauncher = button
  }

  const attach = (row: Row, refs: PartRef[]) => {
    const { host, raw, calls, sessionId } = row
    const id = refs[0]?.id
    if (!id) return

    const bar = element("div")
    bar.setAttribute(ACTIONS, id)
    bar.setAttribute("data-ver", BAR_VERSION)
    bar.setAttribute("data-ref", raw)
    bar.setAttribute("data-count", String(refs.length))

    const edit = iconButton(PENCIL, label("Edit message blocks"))
    edit.addEventListener("click", async (event) => {
      event.stopPropagation()
      event.preventDefault()
      if (!current(row)) return
      try {
        const loaded = JSON.parse(await api.load(id)) as Loaded
        if (!current(row)) return
        const focus = resolveOrdinal(loaded, refs[0])
        openEditor(loaded, api, notify, focus)
      } catch (cause) {
        if (current(row)) notify(t("Cannot edit: {0}", humanize(cause)))
      }
    })

    const plus = iconButton(PLUS, label("Insert a message after this one"))
    plus.addEventListener("click", (event) => {
      event.stopPropagation()
      event.preventDefault()
      if (current(row)) openInsert(id, api, notify)
    })

    const count = refs.filter((ref) => ref.index >= 0).length + calls.length
    const deleteLabel = count > 1 ? label("Delete {0} blocks", count) : label("Delete this block")
    const del = iconButton(TRASH, deleteLabel)
    del.setAttribute("data-danger", "1")
    const delGuard = makeArmed(del, deleteLabel, label("Click again to delete"), 5000, (text) => {
      del.title = text
      del.setAttribute("aria-label", text)
    })
    del.addEventListener("click", async (event) => {
      event.stopPropagation()
      event.preventDefault()
      if (!current(row) || del.disabled || !delGuard.consume()) return
      del.disabled = true
      try {
        const name = calls.length && row.ownerId ? toolNameFrom(host) : ""
        const base = sameToolOrdinal(host, name)
        const byMessage = new Map<string, Set<number>>()
        const add = (msgId: string, at: number) => {
          if (!msgId || !Number.isInteger(at) || at < 0) return
          const set = byMessage.get(msgId) ?? new Set<number>()
          set.add(at)
          byMessage.set(msgId, set)
        }
        const loadedById = new Map<string, Loaded>()
        for (const ref of refs) {
          if (ref.index < 0) continue
          const loaded = loadedById.get(ref.id) ?? JSON.parse(await api.load(ref.id)) as Loaded
          if (!current(row)) return
          loadedById.set(ref.id, loaded)
          add(ref.id, resolveOrdinal(loaded, ref))
        }
        if (calls.length) {
          const hits = await lookupCalls(api, sessionId, calls)
          if (!current(row)) return
          for (let offset = 0; offset < hits.length; offset++) {
            let hit = hits[offset]
            if (hit === null && name) {
              hit = JSON.parse(await api.toolInTurn(row.ownerId, name, base + offset)) as ToolHit
              if (!current(row)) return
            }
            if (hit) add(hit.id, hit.at)
          }
          if (name && hits.includes(null)) {
            if (toolNameFrom(host) !== name || sameToolOrdinal(host, name) !== base) return
          }
        }
        if (byMessage.size === 0) {
          notify(t("No matching blocks found. They may have been deleted."))
          return
        }

        if (sessionId) {
          const items = Array.from(byMessage.entries()).map(([msgId, ats]) => ({
            id: msgId,
            ats: Array.from(ats),
          }))
          const res = JSON.parse(await api.batchDelete(sessionId, items)) as BatchDeleteResult
          if (res.deletedBlocks === 0 && res.skippedProtected > 0) {
            notify(t("Protected reasoning cannot be deleted."))
            return
          }
          if (res.deletedBlocks === 0) {
            notify(t("This block no longer exists."))
            return
          }
          const extra = res.skippedProtected > 0 ? t(" Protected blocks skipped: {0}.", res.skippedProtected) : ""
          notify(t("Blocks deleted: {0}.{1} Reloading...", res.deletedBlocks, extra))
          setTimeout(() => location.reload(), 1200)
          return
        }

        let removed = 0
        let keptTotal = 0
        for (const [msgId, indexes] of byMessage) {
          const loaded = JSON.parse(await api.load(msgId)) as Loaded
          if (!current(row)) return
          const kept = loaded.blocks.filter((block) => block.protected || !indexes.has(block.at))
          if (kept.length === 0) {
            await api.remove(msgId)
            removed += loaded.blocks.length
            continue
          }
          keptTotal += kept.length
          removed += loaded.blocks.length - kept.length
          if (kept.length < loaded.blocks.length) {
            await api.save(msgId, kept[0]?.text ?? "", kept)
          }
        }
        if (removed === 0) {
          notify(t("No changes. The blocks are missing or protected."))
          return
        }
        if (keptTotal === 0) notify(t("Message deleted. Reloading..."))
        else notify(t("Blocks deleted: {0}. Kept: {1}. Reloading...", removed, keptTotal))
        setTimeout(() => location.reload(), 1200)
      } catch (cause) {
        if (!current(row)) return
        notify(t("Delete failed: {0}", humanize(cause)))
        delGuard.rearm()
      } finally {
        del.disabled = false
      }
    })

    bar.append(edit, plus, del)
    host.appendChild(bar)
    row.bar = bar
  }

  type Ready = { row: Row; refs: PartRef[] }
  const attachBatch = (batch: Ready[]) => {
    // Read all positions before the first style or DOM write in this batch.
    const unpositioned = batch.filter(({ row }) => getComputedStyle(row.host).position === "static")
    for (const { row } of unpositioned) row.host.style.position = "relative"
    for (const { row, refs } of batch) attach(row, refs)
  }

  const resolved: Ready[] = []
  const flushResolved = () => {
    const ready = resolved.splice(0).filter(({ row }) => {
      if (current(row)) return true
      if (rows.get(row.host) === row) rows.delete(row.host)
      return false
    })
    attachBatch(ready)
  }

  const resolveRow = async (row: Row, lookup: Promise<ToolHit>) => {
    let queued = false
    try {
      let hit = await lookup
      if (!current(row)) return
      if (!hit && row.ownerId) {
        const name = toolNameFrom(row.host)
        if (!name) return
        const ordinal = sameToolOrdinal(row.host, name)
        hit = JSON.parse(await api.toolInTurn(row.ownerId, name, ordinal)) as ToolHit
        if (!current(row) || toolNameFrom(row.host) !== name || sameToolOrdinal(row.host, name) !== ordinal) return
      }
      if (hit) {
        if (!resolved.length) queueMicrotask(flushResolved)
        resolved.push({ row, refs: [{ id: hit.id, type: "tool", index: -1 }] })
        queued = true
      }
    } catch {
      // Streaming parts may not yet be available.
    } finally {
      if (!queued && rows.get(row.host) === row) {
        rows.delete(row.host)
        if (!disposed && row.host.isConnected) retry.add(row.host)
      }
    }
  }

  const collect = (node: HTMLElement) => {
    if (node.hasAttribute(LAUNCHER)) {
      if (node !== cachedLauncher) node.remove()
    } else {
      dirty.add(node)
    }
  }

  const sweep = () => {
    if (disposed) return
    const sessionId = api.currentSession()
    if (sessionId !== lookupSession) {
      lookupSession = sessionId
      rows = new WeakMap()
      inFlight.clear()
      retry.clear()
      document.querySelectorAll<HTMLElement>(CANDIDATES).forEach(collect)
    } else {
      for (const root of roots) {
        if (!root.isConnected) continue
        let ancestor = root.parentElement
        while (ancestor && !roots.has(ancestor)) ancestor = ancestor.parentElement
        if (ancestor) continue
        if (root.matches(CANDIDATES)) collect(root)
        if (root.childElementCount) root.querySelectorAll<HTMLElement>(CANDIDATES).forEach(collect)
      }
    }
    roots.clear()
    mountLauncher()

    const ready: Ready[] = []
    const pending: Row[] = []
    const ids = new Set<string>()
    for (const host of dirty) {
      retry.delete(host)
      if (!host.isConnected) continue
      const previous = rows.get(host)
      if (previous && matches(previous, sessionId)) continue
      rows.delete(host)
      for (const child of Array.from(host.children)) {
        if (child.hasAttribute(ACTIONS)) child.remove()
      }
      const raw = partIds(host)
      const { refs, calls } = parsePartRefs(raw)
      if (!refs.length && !calls.length) continue
      const row = { host, raw, sessionId, calls, ownerId: ownerId(host), key: host.getAttribute("data-timeline-key") }
      rows.set(host, row)
      if (refs.length > 0) {
        ready.push({ row, refs })
        continue
      }
      pending.push(row)
      if (!inFlight.has(calls[0])) ids.add(calls[0])
    }
    dirty.clear()
    attachBatch(ready)
    // Only the first call anchors the bar. Deletion rechecks the entire group.
    if (ids.size) {
      const calls = Array.from(ids)
      const batch = lookupCalls(api, sessionId, calls)
      calls.forEach((id, index) => {
        const lookup = batch.then((hits) => hits[index]).finally(() => {
          if (inFlight.get(id) === lookup) inFlight.delete(id)
        })
        inFlight.set(id, lookup)
      })
    }
    for (const row of pending) void resolveRow(row, inFlight.get(row.calls[0])!)
  }

  let timer = 0
  let frame = 0
  const observer = new MutationObserver((records) => {
    if (disposed) return
    for (const record of records) {
      const target = record.target as HTMLElement
      if (target.closest(OWN_UI)) continue
      if (record.type === "attributes") {
        if (record.attributeName === "data-message-id") roots.add(target)
        else dirty.add(target)
        continue
      }
      // A host can survive a rerender that removes its bar or adds tool metadata.
      const bar = rows.get(target)?.bar
      if (bar && bar.parentElement !== target) dirty.add(target)
      if (retry.size) {
        const host = target.closest<HTMLElement>(PARTS)
        if (host && retry.has(host)) dirty.add(host)
      }
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1 || node === cachedLauncher) continue
        const root = node as HTMLElement
        if (!root.hasAttribute(ACTIONS) && !root.hasAttribute(MODAL)) roots.add(root)
      }
    }
    if (frame || (!roots.size && !dirty.size && cachedLauncher?.isConnected && lookupSession === api.currentSession())) return
    frame = window.requestAnimationFrame(() => {
      frame = 0
      sweep()
    })
  })

  const start = () => {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-message-id",
        "data-timeline-key",
        "data-timeline-part-id",
        "data-timeline-part-ids",
      ],
    })
    sweep()
    timer = window.setInterval(() => {
      for (const host of retry) dirty.add(host)
      sweep()
    }, 5000)
  }

  if (document.readyState === "loading" || !document.body) {
    document.addEventListener("DOMContentLoaded", start, { once: true })
  } else {
    start()
  }

  return () => {
    disposed = true
    inFlight.clear()
    retry.clear()
    dirty.clear()
    roots.clear()
    resolved.length = 0
    observer.disconnect()
    if (timer) window.clearInterval(timer)
    if (frame) window.cancelAnimationFrame(frame)
    document.removeEventListener("DOMContentLoaded", start)
    freezePanels()
    clearTracked(true)
    ensureStyle()
    cachedLauncher = null
  }
}
