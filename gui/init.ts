import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { UI_HTML } from "./ui-html"

interface Prefs {
  language: "en" | "zh-CN"
}

type OpenRequest =
  | { mode: "browser"; sessionId: string }
  | { mode: "edit"; messageId: string }
  | { mode: "insert"; messageId: string }

function unwrapRpc<T = unknown>(json: unknown): T | null {
  if (json && typeof json === "object" && "output" in (json as Record<string, unknown>)) {
    return (json as { output: T }).output
  }
  return (json as T) ?? null
}

function windowGeometry(mode: OpenRequest["mode"]): { width: number; height: number } {
  if (mode === "edit") return { width: 760, height: 520 }
  if (mode === "insert") return { width: 620, height: 420 }
  return { width: 960, height: 620 }
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Dialog = ctx.GetService("Dialog")
  const Windows = ctx.GetService("Windows")
  const Embeds = ctx.GetService("Embeds")
  const Store = ctx.GetService("Store")
  const Theme = ctx.GetService("Theme")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()

  const prefs = Store.Value<Prefs>("preferences", {
    language: I18n.Locale().id.toLowerCase().startsWith("zh") ? "zh-CN" : "en",
  })

  let embedId = ""
  let embedReady = false
  let pendingOpen: OpenRequest | null = null
  let openSeq = 0
  let currentNonce = ""

  function getLanguage(): "en" | "zh-CN" {
    const val = prefs.Get()
    return val && val.language === "zh-CN" ? "zh-CN" : "en"
  }

  function windowTitle(mode: OpenRequest["mode"]): string {
    if (mode === "edit") return I18n.T("editMessage")
    if (mode === "insert") return I18n.T("insertAfter")
    return I18n.T("sessionContext")
  }

  function closeModal() {
    if (embedId) {
      try {
        Embeds.Close(embedId)
      } catch {}
      embedId = ""
      embedReady = false
    }
    pendingOpen = null
    currentNonce = ""
    if (Windows.IsOpen("oce-win")) {
      Windows.Close("oce-win")
    }
    changed.Fire()
  }

  function sendOpenRequest(id: string, req: OpenRequest) {
    embedReady = true
    Embeds.PostMessage(id, {
      type: "open",
      nonce: currentNonce,
      ...req,
      dark: Theme.IsDark(),
      language: getLanguage(),
    })
  }

  function openOriginalUi(req: OpenRequest) {
    if (!Server.IsLive()) return
    if (!Embeds.Available()) {
      Toast.Error(I18n.T("title"), I18n.T("embedsUnavailable"))
      return
    }
    closeModal()
    pendingOpen = req
    currentNonce = `oce_open_${++openSeq}_${Date.now()}`
    const geo = windowGeometry(req.mode)
    const title = windowTitle(req.mode)
    Windows.Open("oce-win", { title, width: geo.width, height: geo.height })
    changed.Fire()

    task.spawn(async () => {
      const dark = Theme.IsDark()
      const id = await Embeds.CreateAsync({
        html: UI_HTML,
        title,
        width: geo.width,
        height: geo.height,
        backgroundColor: dark ? ui.hex("#191b20") : ui.hex("#ffffff"),
      })
      if (!Windows.IsOpen("oce-win")) {
        try {
          Embeds.Close(id)
        } catch {}
        return
      }
      embedId = id
      changed.Fire()
      if (pendingOpen && Embeds.State(id).status === "ready") {
        sendOpenRequest(id, pendingOpen)
      }
    })
  }

  function deleteMessage(messageId: string) {
    if (!messageId || !Server.IsLive()) return
    task.spawn(async () => {
      const ok = await Dialog.ConfirmAsync({
        title: I18n.T("deleteMessage"),
        body: I18n.T("confirmDelete"),
        confirmLabel: I18n.T("delete"),
        cancelLabel: I18n.T("cancel"),
        destructive: true,
      })
      if (!ok) return
      const res = await Server.RpcAsync("context-editor", "remove", { id: messageId })
      const out = unwrapRpc<{ removed?: boolean }>(res.json)
      if (res.ok && out?.removed) {
        Toast.Success(I18n.T("title"), I18n.T("deleted"))
      } else {
        Toast.Error(I18n.T("title"), res.error || I18n.T("deleteFailed"))
      }
    })
  }

  Embeds.Changed.Connect((id) => {
    if (!id || id !== embedId) return
    changed.Fire()
    if (pendingOpen && Embeds.State(id).status === "ready") {
      sendOpenRequest(id, pendingOpen)
    }
  })

  Embeds.Message.Connect((id, payload) => {
    if (!id || id !== embedId) return
    if (!payload || typeof payload !== "object") return
    const msg = payload as Record<string, unknown>

    if (msg.type === "ready") {
      embedReady = true
      if (pendingOpen) {
        sendOpenRequest(id, pendingOpen)
      }
      return
    }

    if (msg.type === "closed") {
      closeModal()
      return
    }

    if (msg.type === "notify" && typeof msg.message === "string") {
      Toast.Info(I18n.T("title"), msg.message)
      return
    }

    if (msg.type === "setLanguage" && (msg.language === "en" || msg.language === "zh-CN")) {
      prefs.Set({ language: msg.language })
      return
    }

    if (msg.type === "rpc" && typeof msg.reqId === "string" && typeof msg.method === "string") {
      const reqId = msg.reqId
      const method = msg.method
      const input = msg.input && typeof msg.input === "object" ? (msg.input as Record<string, unknown>) : {}
      task.spawn(async () => {
        const res = await Server.RpcAsync("context-editor", method, input)
        if (embedId !== id) return
        if (!res.ok) {
          Embeds.PostMessage(id, { type: "rpcResult", reqId, error: res.error || `HTTP ${res.status}` })
        } else {
          Embeds.PostMessage(id, { type: "rpcResult", reqId, result: unwrapRpc(res.json) })
        }
      })
    }
  })

  Theme.Changed.Connect(() => {
    if (embedId && embedReady) {
      Embeds.PostMessage(embedId, { type: "theme", dark: Theme.IsDark() })
    }
  })

  prefs.Changed.Connect((val) => {
    if (!val || typeof val !== "object") return
    if (embedId && embedReady && (val.language === "en" || val.language === "zh-CN")) {
      Embeds.PostMessage(embedId, { type: "language", language: val.language })
    }
  })

  Server.Connected.Connect(() => changed.Fire())
  Sessions.RoutedChanged.Connect(() => changed.Fire())
  I18n.Changed.Connect(() => changed.Fire())

  ctx.Disposing.Connect(() => {
    if (embedId) {
      try {
        Embeds.Close(embedId)
      } catch {}
      embedId = ""
      embedReady = false
    }
  })

  // Exact 1:1 compact list launcher button in composer toolbar (no titlebar clutter).
  ctx.AddSlot({
    id: "session-browser-launcher",
    at: "composer.toolbar",
    order: 30,
    render: (view) => {
      const ver = changed.Version()
      const session = Sessions.Routed()
      if (!session || !Server.IsLive()) return null
      return view.Memo(
        "oce-launcher",
        `${session.id}:${I18n.Locale().id}:${ver}`,
        () =>
          ui.iconButton({
            key: "oce-open-browser",
            icon: "list",
            size: "small",
            variant: "ghost",
            label: I18n.T("openBrowser"),
            help: I18n.T("openBrowser"),
            keybind: "context-editor.open",
            onPress: view.Handler(() => openOriginalUi({ mode: "browser", sessionId: session.id })),
          }),
      )
    },
  })

  // Exact 1:1 per-message icons (edit / insert after / delete) in right-click menu AND inline footer.
  const renderMessageActions = (view: View, messageId: string, scope: string) =>
    view.Memo(
      `oce-msg-${scope}-${messageId}`,
      `${messageId}:${I18n.Locale().id}`,
      () =>
        ui.row({ gap: 2, align: "center" }, [
          ui.iconButton({
            icon: "pencil",
            size: "small",
            variant: "ghost",
            label: I18n.T("editMessage"),
            help: I18n.T("editMessage"),
            onPress: view.Handler(() => openOriginalUi({ mode: "edit", messageId })),
          }),
          ui.iconButton({
            icon: "plus",
            size: "small",
            variant: "ghost",
            label: I18n.T("insertAfter"),
            help: I18n.T("insertAfter"),
            onPress: view.Handler(() => openOriginalUi({ mode: "insert", messageId })),
          }),
          ui.iconButton({
            icon: "trash",
            size: "small",
            variant: "ghost",
            label: I18n.T("deleteMessage"),
            help: I18n.T("deleteMessage"),
            onPress: view.Handler(() => deleteMessage(messageId)),
          }),
        ]),
    )

  ctx.AddSlot({
    id: "message-actions",
    at: "session.message.menu",
    order: 10,
    render: (view, props) => {
      const messageId = props.messageId
      if (!messageId || !Server.IsLive()) return null
      return renderMessageActions(view, messageId, "menu")
    },
  })

  ctx.AddSlot({
    id: "message-footer-actions",
    at: "session.message.footer",
    order: 10,
    render: (view, props) => {
      const messageId = props.messageId
      if (!messageId || !Server.IsLive()) return null
      return renderMessageActions(view, messageId, "footer")
    },
  })

  // Original dual-pane Session Browser / Message Editor / Insert Modal inside Rune auxiliary window.
  ctx.AddWindow({
    id: "oce-win",
    title: I18n.T("sessionContext"),
    width: 960,
    height: 620,
    minWidth: 520,
    minHeight: 380,
    resizable: true,
    onClose: () => {
      if (embedId) {
        try {
          Embeds.Close(embedId)
        } catch {}
        embedId = ""
        embedReady = false
      }
      pendingOpen = null
      currentNonce = ""
      changed.Fire()
    },
    render: (view) =>
      view.Memo(
        "oce-win-embed",
        `${embedId}:${embedId ? Embeds.State(embedId).status : ""}:${changed.Version()}`,
        () =>
          embedId
            ? ui.embed({ embed: embedId, w: "full", h: "full", label: I18n.T("sessionContext") })
            : ui.box({ w: "full", h: "full", center: true, fill: "bg-base" }, [ui.loader()]),
      ),
  })

  ctx.AddCommand({
    id: "open",
    title: I18n.T("openBrowser"),
    group: "Context Editor",
    section: "session",
    bind: "mod+shift+e",
    enabled: () => Sessions.Routed() !== null && Server.IsLive(),
    run: () => {
      const session = Sessions.Routed()
      if (session) openOriginalUi({ mode: "browser", sessionId: session.id })
    },
  })
})
