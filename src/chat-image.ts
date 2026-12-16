// Inline chat image cards for `[[image: <path>]]` markers.
//
// Assistant messages in OpenCode have no native local-image part, so markers
// like `[[image: /path/to/photo.png]]` are replaced with rounded thumbnails
// that open a fullscreen lightbox on click. All file reads go through the
// hardened `context-editor.image` IPC channel.
//
// Idempotence: guarded by `data-oce-image-embed` so virtual scrolling and
// re-renders never duplicate an image card.

import { t, text as bindText } from "./ui/i18n"

const MARKER = /\[\[\s*image\s*:?\s*([^\]\n]+?)\s*\]\]/gi
const MAX_SIDE = 320
const EMBED_TAG = "data-oce-image-embed"
const SLOT_TAG = "data-oce-image-embed-slot"
const LIGHTBOX_TAG = "data-oce-image-embed-lightbox"

export type ReadImage = (path: string) => Promise<string>

function lightbox(src: string): void {
  const overlay = document.createElement("div")
  overlay.setAttribute(LIGHTBOX_TAG, "1")
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.82);" +
    "display:flex;align-items:center;justify-content:center;cursor:zoom-out;padding:24px;"
  const img = document.createElement("img")
  img.src = src
  img.style.cssText =
    "max-width:92vw;max-height:88vh;border-radius:6px;box-shadow:0 8px 32px rgba(0,0,0,.5);"
  overlay.appendChild(img)
  overlay.addEventListener("click", () => overlay.remove())
  document.body.appendChild(overlay)
}

const MESSAGE_SCOPE_SELECTOR =
  "[data-message-id], [data-timeline-part-id], [data-timeline-part-ids], [data-slot*='message'], [data-slot*='timeline'], [role='log']"

function isBlockedRendererPath(path: string): boolean {
  if (!path || path.includes("\0")) return true
  if (/^file:/i.test(path)) return true
  if (/^[\\/]{2}/.test(path)) return true
  if (path.split(/[\\/]+/).some((seg) => seg === "..")) return true
  return !/^[A-Za-z]:[\\/]/.test(path) && !/^\/(?![\\/])/.test(path)
}

/**
 * Repairs common local path shapes emitted by models and IMEs without corrupting
 * POSIX paths or converting remote/UNC/mixed-slash/encoded file:// paths into SMB requests.
 */
export function normalizePath(raw: string): string {
  let value = String(raw ?? "").trim()
  value = value.replace(/^["'`]|["'`]$/g, "")
  if (!value) return ""

  // Reject UNC / mixed-slash UNC / network share / device paths early without mangling.
  if (/^[\\/]{2}/.test(value)) return value

  if (/^file:\/\//i.test(value)) {
    // Reject percent-encoded slashes/backslashes in file:// URIs outright (anti-UNC smuggling).
    if (/%5c|%2f/i.test(value)) return value
    // Reject file://host/share (non-empty host other than localhost)
    const rest = value.slice(7)
    const slash = rest.indexOf("/")
    const host = slash >= 0 ? rest.slice(0, slash) : rest
    if (host && host.toLowerCase() !== "localhost") {
      return value
    }
    try {
      let decoded = decodeURIComponent(slash >= 0 ? rest.slice(slash) : "")
      if (/^[\\/]{2}/.test(decoded) || /^\/[\\/]/.test(decoded)) {
        return value
      }
      if (/^\/[A-Za-z]:\//.test(decoded)) {
        decoded = decoded.slice(1).replace(/\//g, "\\")
      }
      return decoded
    } catch {
      return value
    }
  }

  // Only apply Windows separator/drive normalization for Windows drive-letter paths.
  if (/^[A-Za-z]:[\\/|]/.test(value) || /^[A-Za-z][\\|]{1,2}/.test(value)) {
    value = value.replace(/\|/g, "\\").replace(/\//g, "\\")
    value = value.replace(/^([A-Za-z])\\{1,2}/, "$1:\\")
    return value
  }

  return value
}

function frame(src: string, path: string): HTMLElement {
  const wrap = document.createElement("div")
  wrap.setAttribute(EMBED_TAG, "1")
  wrap.style.cssText =
    "display:inline-block;margin:6px 0;padding:4px;border-radius:12px;" +
    "background:var(--v2-background-bg-raised,#f2f2f2);box-shadow:0 1px 4px rgba(0,0,0,.18);" +
    "line-height:0;max-width:100%;"
  const img = document.createElement("img")
  img.src = src
  img.alt = path
  img.title = path
  img.style.cssText =
    `display:block;max-width:${MAX_SIDE}px;max-height:${MAX_SIDE}px;` +
    "width:auto;height:auto;border-radius:8px;object-fit:contain;cursor:zoom-in;"
  img.addEventListener("click", (event) => {
    event.stopPropagation()
    lightbox(src)
  })
  wrap.appendChild(img)
  return wrap
}

function isInsideAllowedContainer(el: HTMLElement | null): boolean {
  if (!el) return false
  if (el.closest(`[${EMBED_TAG}],[${SLOT_TAG}],[data-oce-modal],code,pre,script,style,textarea`)) return false
  // When message/timeline containers exist in the DOM, restrict auto-loading strictly to them.
  if (document.querySelector(MESSAGE_SCOPE_SELECTOR)) {
    return Boolean(el.closest(MESSAGE_SCOPE_SELECTOR))
  }
  return true
}

function replaceIn(node: Text, read: ReadImage): void {
  const text = node.nodeValue ?? ""
  if (!text.toLowerCase().includes("[[image")) return
  if (!isInsideAllowedContainer(node.parentElement)) return
  MARKER.lastIndex = 0
  if (!MARKER.test(text)) return
  const parent = node.parentNode
  if (!parent) return

  const frag = document.createDocumentFragment()
  const pending: Array<{ slot: HTMLElement; path: string }> = []
  let last = 0
  let match: RegExpExecArray | null
  MARKER.lastIndex = 0
  while ((match = MARKER.exec(text)) !== null) {
    if (match.index > last) {
      frag.appendChild(document.createTextNode(text.slice(last, match.index)))
    }
    const path = normalizePath(match[1])
    if (isBlockedRendererPath(path)) {
      const blocked = document.createElement("span")
      blocked.setAttribute(SLOT_TAG, "blocked")
      const original = path || match[1]
      bindText(blocked, () => `${original} [${t("blocked: unsafe path")}]`)
      blocked.style.cssText = "opacity:.55;font-style:italic;"
      frag.appendChild(blocked)
    } else {
      const slot = document.createElement("span")
      slot.setAttribute(SLOT_TAG, path)
      slot.textContent = path
      slot.style.cssText = "opacity:.55;font-style:italic;"
      frag.appendChild(slot)
      pending.push({ slot, path })
    }
    last = match.index + match[0].length
  }
  if (last < text.length) {
    frag.appendChild(document.createTextNode(text.slice(last)))
  }
  parent.replaceChild(frag, node)

  for (const { slot, path } of pending) {
    read(path)
      .then((src) => {
        if (!slot.isConnected) return
        if (typeof src === "string" && src.startsWith("data:image/")) {
          slot.replaceWith(frame(src, path))
          return
        }
        const detail = String(src).slice(0, 60)
        bindText(slot, () => `${path} [${t("Image error")}: ${detail}]`)
      })
      .catch((error: unknown) => {
        if (!slot.isConnected) return
        const detail = String(error).slice(0, 80)
        bindText(slot, () => `${path} [${t("Image error")}: ${detail}]`)
      })
  }
}

function scan(root: Node, read: ReadImage): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const batch: Text[] = []
  let current: Node | null
  while ((current = walker.nextNode())) {
    const text = current.nodeValue ?? ""
    if (!text.toLowerCase().includes("[[image")) continue
    if (!isInsideAllowedContainer(current.parentElement)) continue
    batch.push(current as Text)
  }
  for (const node of batch) {
    if (node.isConnected) replaceIn(node, read)
  }
}

/**
 * Starts the chat image scanner and returns a cleanup function that disconnects
 * the observer and removes mounted cards on plugin reload.
 */
export function mountChatImages(read: ReadImage): () => void {
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "characterData" && mutation.target.nodeType === Node.TEXT_NODE) {
        if (mutation.target.isConnected) replaceIn(mutation.target as Text, read)
        continue
      }
      for (const node of Array.from(mutation.addedNodes)) {
        if (node.nodeType === Node.ELEMENT_NODE) scan(node, read)
        else if (node.nodeType === Node.TEXT_NODE) replaceIn(node as Text, read)
      }
    }
  })

  const start = () => {
    scan(document.body, read)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true })
  } else {
    start()
  }

  return () => {
    observer.disconnect()
    for (const node of Array.from(document.querySelectorAll(`[${EMBED_TAG}],[${LIGHTBOX_TAG}]`))) {
      node.remove()
    }
  }
}
