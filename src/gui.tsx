import { Plugin, Store, createKeyed } from "@opencode/plugin/gui"
import { Schema } from "effect"
import type { Context } from "@opencode/plugin/gui"
import { type ReadImage, mountChatImages } from "./chat-image"
import { ImageRead, Message } from "./contract"
import workerSource from "virtual:context-worker"
import type { Operations } from "./worker"
import { type BrowserApi, mountMessageEditor, openSessionBrowser } from "./ui"
import { applyLanguage, initLanguage, t } from "./ui/i18n"

// Window half: chat image cards and per-message / full-session context editor.
// Main half: hardened image reader and transactional dual-table SQLite writer.
//
// Zero top-level `node:*` imports or requires: this bundle is evaluated in both
// Electron renderer and main processes.

function createMessageClient(ctx: Context): BrowserApi {
  const client = ctx.main(Message)
  return {
    load: (id) => client.load(id),
    save: (id, text, blocks, allowProtected) =>
      client.save({ id, text, blocks, ...(allowProtected !== undefined ? { allowProtected } : {}) }),
    remove: (id) => client.remove(id),
    batchDelete: (sessionId, items, allowProtected) =>
      client.batchDelete({
        sessionId,
        items,
        ...(allowProtected !== undefined ? { allowProtected } : {}),
      }),
    insert: (after, text, kind) => client.insert({ after, text, kind }),
    session: (id, limit, before) => client.session({ id, limit, before }),
    toolInTurn: (id, name, ordinal) => client.toolinturn({ id, name, ordinal }),
    toolByCallId: (sessionId, callId) => client.toolbycallid({ sessionId, callId }),
    toolByCallIds: (sessionId, callIds) => client.toolbycallids({ sessionId, callIds }),
    undo: (sessionId) => client.undo(sessionId),
    listUndo: (sessionId) => client.listUndo(sessionId),
  }
}

export default Plugin.define({
  stores: {
    preferences: Store.global(
      Schema.Struct({ language: Schema.Literals(["en", "zh-CN"]) }),
      { language: "en" },
      "plugin.history-editor.preferences",
    ),
  },
  setup(ctx) {
    const prefs = ctx.stores.preferences
    const stopLanguage = initLanguage(prefs.value.language, (language) => prefs.set({ language }))
    createKeyed(() => prefs.value.language, applyLanguage)
    const read: ReadImage = (path) => ctx.main(ImageRead).read(path)
    const stopImages = mountChatImages(read)

    const notify = (message: string) => {
      ctx.toast.show({ title: t("Context Editor"), description: message })
    }
    const messageClient = createMessageClient(ctx)

    const stopEditor = mountMessageEditor(
      {
        ...messageClient,
        currentSession: () => String(ctx.sessions.current()?.id ?? ""),
        openBrowser: (sessionID) => openSessionBrowser(sessionID, messageClient, notify),
      },
      notify,
    )

    return () => {
      stopEditor()
      stopImages()
      stopLanguage()
    }
  },

  main(ctx) {
    const { Worker } = require("node:worker_threads") as typeof import("node:worker_threads")
    const worker = new Worker(workerSource, { eval: true, name: "context-editor" })
    const pending = new Map<number, { resolve: (value: string | boolean) => void; reject: (error: Error) => void }>()
    let serial = 0
    let stopped = false
    const fail = (error: Error) => {
      stopped = true
      for (const task of pending.values()) task.reject(error)
      pending.clear()
    }
    worker.on("error", fail)
    worker.on("message", ({ id, result, error }) => {
      const task = pending.get(id)
      if (!task) return
      pending.delete(id)
      if (error !== undefined) task.reject(new Error(error))
      else task.resolve(result)
    })
    const exited = new Promise<void>((resolve) => worker.once("exit", (code) => {
      fail(new Error(`Context editor worker exited (${code})`))
      resolve()
    }))
    const dispatch = <K extends keyof Operations>(method: K) => (input: Parameters<Operations[K]>[0]) =>
      new Promise<ReturnType<Operations[K]>>((resolve, reject) => {
        if (stopped) return reject(new Error("Context editor worker is closed"))
        const id = ++serial
        worker.postMessage({ id, method, input })
        pending.set(id, { resolve: (value) => resolve(value as ReturnType<Operations[K]>), reject })
      })

    ctx.provide(ImageRead, { read: dispatch("read") })
    ctx.provide(Message, {
      load: dispatch("load"),
      save: dispatch("save"),
      remove: dispatch("remove"),
      batchDelete: dispatch("batchDelete"),
      insert: dispatch("insert"),
      session: dispatch("session"),
      toolinturn: dispatch("toolinturn"),
      toolbycallid: dispatch("toolbycallid"),
      toolbycallids: dispatch("toolbycallids"),
      undo: dispatch("undo"),
      listUndo: dispatch("listUndo"),
    })
    return () => {
      // FIFO shutdown lets an active write finish its transaction and snapshot cleanup.
      if (!stopped) worker.postMessage(null)
      stopped = true
      return exited
    }
  },
})
