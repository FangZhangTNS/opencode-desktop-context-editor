import { Plugin } from "@opencode/plugin"
import { readSafeImage } from "./image-security"
import {
  type Block,
  batchDelete,
  insert,
  listSession,
  listUndo,
  load,
  remove,
  save,
  toolByCallId,
  toolByCallIds,
  toolInTurn,
  undo,
} from "./message"
import { ContextEditorRpc } from "./rpc"

export default Plugin.define({
  id: "context-editor",
  async setup(ctx) {
    const reg = await ctx.rpc.register(ContextEditorRpc as any, {
      session: async (input: { id: string; limit: number; before: number }) => ({
        json: JSON.stringify(listSession(input.id, input.limit, input.before)),
      }),
      load: async (input: { id: string }) => ({
        json: JSON.stringify(load(input.id)),
      }),
      save: async (input: {
        id: string
        text: string
        blocks: Block[]
        allowProtected?: boolean
      }) => ({
        json: JSON.stringify(
          save(input.id, input.text, input.blocks, { allowProtected: input.allowProtected }),
        ),
      }),
      remove: async (input: { id: string }) => ({
        removed: remove(input.id),
      }),
      batchDelete: async (input: {
        sessionId: string
        items: Array<{ id: string; ats: number[] }>
        allowProtected?: boolean
      }) => ({
        json: JSON.stringify(
          batchDelete(input.sessionId, input.items, { allowProtected: input.allowProtected }),
        ),
      }),
      insert: async (input: { after: string; text: string; kind: "user" | "assistant" }) => ({
        json: JSON.stringify(insert(input.after, input.text, input.kind)),
      }),
      toolInTurn: async (input: { id: string; name: string; ordinal: number }) => ({
        json: JSON.stringify(toolInTurn(input.id, input.name, input.ordinal)),
      }),
      toolByCallId: async (input: { sessionId: string; callId: string }) => ({
        json: JSON.stringify(toolByCallId(input.sessionId, input.callId)),
      }),
      toolByCallIds: async (input: { sessionId: string; callIds: string[] }) => ({
        json: JSON.stringify(toolByCallIds(input.sessionId, input.callIds)),
      }),
      undo: async (input: { sessionId: string }) => ({
        json: JSON.stringify(undo(input.sessionId)),
      }),
      listUndo: async (input: { sessionId: string }) => ({
        json: JSON.stringify(listUndo(input.sessionId)),
      }),
      readImage: async (input: { path: string }) => ({
        dataUri: readSafeImage(input.path),
      }),
    })

    return () => {
      reg.dispose?.()
    }
  },
})
