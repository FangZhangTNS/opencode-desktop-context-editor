// Embed host entry that runs the original src/ui/{session-browser,modal,styles,i18n}
// unmodified inside an isolated Rune Embeds surface and bridges BrowserApi over
// window.opencode.postMessage to the context-editor Server RPC.

import type { Loaded } from "./message"
import { applyLanguage, initLanguage, type Language } from "./ui/i18n"
import { type BrowserApi, clearTracked, openEditor, openInsert } from "./ui/modal"
import { openSessionBrowser } from "./ui/session-browser"
import { MODAL } from "./ui/styles"

declare global {
  interface Window {
    opencode?: {
      postMessage: (payload: unknown) => void
    }
  }
}

const pending = new Map<string, { resolve: (val: any) => void; reject: (err: Error) => void }>()
const outbox: unknown[] = []
let bridgePoll: number | null = null
let seq = 0
let mountedOnce = false
let openedNonce = ""

function flushOutbox() {
  const send = window.opencode?.postMessage
  if (typeof send !== "function") return
  while (outbox.length > 0) {
    send(outbox.shift())
  }
  if (bridgePoll !== null) {
    clearInterval(bridgePoll)
    bridgePoll = null
  }
}

function postToHost(payload: unknown) {
  const send = window.opencode?.postMessage
  if (typeof send === "function") {
    flushOutbox()
    send(payload)
    return
  }
  outbox.push(payload)
  if (bridgePoll === null) {
    bridgePoll = window.setInterval(flushOutbox, 25)
  }
}

function rpc(method: string, input: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const reqId = `oce_${++seq}_${Date.now()}`
    pending.set(reqId, { resolve, reject })
    postToHost({ type: "rpc", reqId, method, input })
  })
}

const api: BrowserApi = {
  load: async (id) => String((await rpc("load", { id }))?.json ?? "null"),
  save: async (id, text, blocks, allowProtected) =>
    String(
      (
        await rpc("save", {
          id,
          text,
          blocks,
          ...(allowProtected !== undefined ? { allowProtected } : {}),
        })
      )?.json ?? "null",
    ),
  remove: async (id) => Boolean((await rpc("remove", { id }))?.removed),
  batchDelete: async (sessionId, items, allowProtected) =>
    String(
      (
        await rpc("batchDelete", {
          sessionId,
          items,
          ...(allowProtected !== undefined ? { allowProtected } : {}),
        })
      )?.json ?? "null",
    ),
  insert: async (after, text, kind) => String((await rpc("insert", { after, text, kind }))?.json ?? "null"),
  session: async (id, limit, before) => String((await rpc("session", { id, limit, before }))?.json ?? "null"),
  toolInTurn: async (id, name, ordinal) =>
    String((await rpc("toolInTurn", { id, name, ordinal }))?.json ?? "null"),
  toolByCallId: async (sessionId, callId) =>
    String((await rpc("toolByCallId", { sessionId, callId }))?.json ?? "null"),
  toolByCallIds: async (sessionId, callIds) =>
    String((await rpc("toolByCallIds", { sessionId, callIds: [...callIds] }))?.json ?? "[]"),
  undo: async (sessionId) => String((await rpc("undo", { sessionId }))?.json ?? "null"),
  listUndo: async (sessionId) => String((await rpc("listUndo", { sessionId }))?.json ?? "null"),
}

function notify(message: string) {
  postToHost({ type: "notify", message })
}

function applyTheme(dark: boolean) {
  document.documentElement.classList.toggle("dark", dark)
  document.documentElement.classList.toggle("light", !dark)
  document.documentElement.setAttribute("data-theme", dark ? "dark" : "light")
  document.documentElement.setAttribute("data-color-scheme", dark ? "dark" : "light")
}

// Keep the embed-hosted .oce-panel filling the Rune dialog viewport cleanly.
const embedStyle = document.createElement("style")
embedStyle.textContent = [
  "html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}",
  ".oce-modal{background:transparent!important;padding:0!important;}",
  ".oce-panel{max-width:none!important;width:100%!important;height:100%!important;border:none!important;border-radius:0!important;box-shadow:none!important;}",
].join("")
document.head.appendChild(embedStyle)

// Watch for the original modal closing (Esc, Close button, or backdrop click).
const observer = new MutationObserver(() => {
  const open = document.querySelector(`[${MODAL}]`)
  if (open) {
    mountedOnce = true
  } else if (mountedOnce) {
    mountedOnce = false
    postToHost({ type: "closed" })
  }
})
observer.observe(document.body, { childList: true })

initLanguage("en", (language: Language) => {
  postToHost({ type: "setLanguage", language })
})

window.addEventListener("opencode:message", (event: Event) => {
  const detail = (event as CustomEvent<Record<string, any>>).detail
  if (!detail || typeof detail !== "object") return

  if (detail.type === "rpcResult" && typeof detail.reqId === "string") {
    const task = pending.get(detail.reqId)
    if (!task) return
    pending.delete(detail.reqId)
    if (detail.error) task.reject(new Error(String(detail.error)))
    else task.resolve(detail.result)
    return
  }

  if (detail.type === "theme") {
    applyTheme(Boolean(detail.dark))
    return
  }

  if (detail.type === "language" && (detail.language === "en" || detail.language === "zh-CN")) {
    applyLanguage(detail.language)
    return
  }

  if (detail.type === "open") {
    const nonce = typeof detail.nonce === "string" ? detail.nonce : ""
    if (nonce && nonce === openedNonce) return
    openedNonce = nonce || String(Date.now())
    applyTheme(detail.dark !== false)
    if (detail.language === "en" || detail.language === "zh-CN") {
      applyLanguage(detail.language)
    }
    clearTracked(false)
    mountedOnce = false
    const mode = detail.mode as string
    if (mode === "browser" && typeof detail.sessionId === "string") {
      openSessionBrowser(detail.sessionId, api, notify)
    } else if (mode === "edit" && typeof detail.messageId === "string") {
      const targetId = detail.messageId
      void api
        .load(targetId)
        .then((raw) => {
          const loaded = JSON.parse(raw) as Loaded | null
          if (!loaded) {
            notify(`Message not found: ${targetId}`)
            postToHost({ type: "closed" })
            return
          }
          openEditor(loaded, api, notify, 0)
        })
        .catch((err) => {
          notify(String(err))
          postToHost({ type: "closed" })
        })
    } else if (mode === "insert" && typeof detail.messageId === "string") {
      openInsert(detail.messageId, api, notify)
    }
  }
})

postToHost({ type: "ready" })
const readyRetry = window.setInterval(() => {
  if (openedNonce) {
    clearInterval(readyRetry)
    return
  }
  if (typeof window.opencode?.postMessage === "function") {
    window.opencode.postMessage({ type: "ready" })
  }
}, 200)
