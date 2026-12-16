import { parentPort } from "node:worker_threads"
import type { IpcImpl } from "@opencode/plugin/gui"
import type { ImageRead, Message } from "./contract"
import { readSafeImage } from "./image-security"
import {
  type Block, batchDelete, insert, listSession, listUndo, load, remove, save,
  toolByCallId, toolByCallIds, toolInTurn, undo,
} from "./message"

// The SDK schemas have already decoded each request in the host. Keep both
// SQLite work and encoding large responses off the Electron event loop.
const operations = {
  read: (path) => readSafeImage(path),
  load: (id) => JSON.stringify(load(id)),
  save: ({ id, text, blocks, allowProtected }) =>
    JSON.stringify(save(id, text, blocks as Block[], { allowProtected })),
  remove: (id) => remove(id),
  batchDelete: ({ sessionId, items, allowProtected }) => JSON.stringify(batchDelete(sessionId, items, { allowProtected })),
  insert: ({ after, text, kind }) => JSON.stringify(insert(after, text, kind)),
  session: ({ id, limit, before }) => JSON.stringify(listSession(id, limit, before)),
  toolinturn: ({ id, name, ordinal }) => JSON.stringify(toolInTurn(id, name, ordinal)),
  toolbycallid: ({ sessionId, callId }) => JSON.stringify(toolByCallId(sessionId, callId)),
  toolbycallids: ({ sessionId, callIds }) => JSON.stringify(toolByCallIds(sessionId, callIds)),
  undo: (sessionId) => JSON.stringify(undo(sessionId)),
  listUndo: (sessionId) => JSON.stringify(listUndo(sessionId)),
} satisfies IpcImpl<typeof Message.spec> & IpcImpl<typeof ImageRead.spec>

export type Operations = typeof operations

const port = parentPort!
port.on("message", (request: { id: number; method: keyof Operations; input: unknown } | null) => {
  if (!request) return port.close()
  const { id, method, input } = request
  try {
    const result = operations[method](input as never)
    port.postMessage({ id, result })
  } catch (cause) {
    port.postMessage({ id, error: cause instanceof Error ? cause.message : String(cause) })
  }
})
