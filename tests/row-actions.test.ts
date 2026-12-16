import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { Api } from "../src/ui/modal"
import { mountMessageEditor, toolNameFrom } from "../src/ui/row-actions"
import { ACTIONS, LAUNCHER, MODAL } from "../src/ui/styles"

const parts = "data-timeline-part-ids"
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const hit = (id: string, at = 0) => ({ id, at })

class NodeStub extends EventTarget {
  nodeType = 1
  attrs = new Map<string, string>()
  style = { position: "static" }
  children: NodeStub[] = []
  parentElement?: NodeStub
  root = false
  get isConnected(): boolean { return this.root || !!this.parentElement?.isConnected }
  get childElementCount() { return this.children.length }
  getAttribute(key: string) { return this.attrs.get(key) ?? null }
  setAttribute(key: string, value: string) { this.attrs.set(key, value) }
  removeAttribute(key: string) { this.attrs.delete(key) }
  hasAttribute(key: string) { return this.attrs.has(key) }
  appendChild(child: NodeStub) {
    child.remove()
    child.parentElement = this
    this.children.push(child)
  }
  append(...nodes: NodeStub[]) { nodes.forEach((node) => this.appendChild(node)) }
  remove() {
    const parent = this.parentElement
    if (parent) parent.children.splice(parent.children.indexOf(this), 1)
    this.parentElement = undefined
  }
  matches(selector: string) {
    return selector.split(",").some((attr) => this.hasAttribute(attr.trim().slice(1, -1)))
  }
  closest(selector: string): NodeStub | undefined {
    return this.matches(selector) ? this : this.parentElement?.closest(selector)
  }
  querySelectorAll(selector: string): NodeStub[] {
    return this.children.flatMap((node) => [
      ...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector),
    ])
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] }
  get message() { return this.children[0]?.getAttribute(ACTIONS) }
  confirmDelete() {
    const button = this.children[0].children[2]
    button.dispatchEvent(new Event("click"))
    button.dispatchEvent(new Event("click"))
  }
}

let stop: (() => void) | undefined
const globals = new Map<string, PropertyDescriptor | undefined>()
afterEach(() => {
  stop?.()
  stop = undefined
  mock.restore()
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  globals.clear()
})

const changed = (target: NodeStub, attributeName = parts) => ({ type: "attributes", target, attributeName })
const children = (target: NodeStub, ...addedNodes: NodeStub[]) => ({ type: "childList", target, addedNodes })
type Change = ReturnType<typeof changed> | ReturnType<typeof children>

function timeline(...groups: string[]) {
  const body = new NodeStub()
  body.root = true
  const turn = new NodeStub()
  turn.setAttribute("data-message-id", "msg_user")
  body.appendChild(turn)
  const add = (raw: string, parent = turn) => {
    const host = new NodeStub()
    host.setAttribute(parts, raw)
    host.setAttribute("data-tool-name", "read")
    parent.appendChild(host)
    return host
  }
  const hosts = groups.map((raw) => add(raw))
  let sweep: (() => void) | undefined
  let observer: ((records: Change[]) => void) | undefined
  let frame: (() => void) | undefined
  const queries = mock((selector: string) => body.querySelectorAll(selector))
  const measure = mock((host: NodeStub) => ({ position: host.style.position }))
  const stubs = {
    document: Object.assign(new EventTarget(), {
      body,
      getElementById: () => null,
      createElement: () => new NodeStub(),
      querySelectorAll: queries,
    }),
    window: {
      setInterval(fn: () => void) { sweep = fn; return 1 },
      clearInterval() { sweep = undefined },
      setTimeout: () => 0,
      requestAnimationFrame: mock((fn: () => void) => { frame = fn; return 1 }),
      cancelAnimationFrame() { frame = undefined },
    },
    MutationObserver: class {
      constructor(callback: (records: Change[]) => void) { observer = callback }
      observe() {}
      disconnect() { observer = undefined }
    },
    getComputedStyle: measure,
  }
  for (const [key, value] of Object.entries(stubs)) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const api = {
    sessionId: "ses_a",
    currentSession: (): string => api.sessionId,
    toolByCallIds: mock(async (_session: string, ids: readonly string[]) => JSON.stringify(ids.map((id) => hit(id)))),
    toolInTurn: mock(async (_owner: string, _name: string, at: number) => JSON.stringify(hit("msg_fallback", at))),
    batchDelete: mock(async () => JSON.stringify({ deletedBlocks: 0, skippedProtected: 0 })),
  }
  const mount = () => { stop = mountMessageEditor(api as unknown as Api, () => {}) }
  const scan = () => sweep?.()
  const mutate = (...records: Change[]) => observer?.(records)
  const paint = () => {
    const callback = frame
    frame = undefined
    callback?.()
  }
  return { api, body, turn, hosts, add, mount, scan, mutate, paint, queries, measure, raf: stubs.window.requestAnimationFrame }
}

test("localized tool labels remain usable when the host omits tool metadata", () => {
  const host = new NodeStub()
  for (const label of ["Tool: read", "Used 2 read", "\u5de5\u5177\uff1aread", "\u8c03\u7528\u4e86 2 \u4e2a read"]) {
    host.setAttribute("aria-label", label)
    expect(toolNameFrom(host as unknown as HTMLElement)).toBe("read")
  }
})

test("scroll, unrelated changes and idle ticks leave existing rows untouched", () => {
  const { body, turn, hosts: [host], mount, mutate, paint, scan, queries, measure, raf } = timeline("msg_a:text:0")
  mount()
  expect(host.message).toBe("msg_a")
  queries.mockClear()
  measure.mockClear()
  const readHost = spyOn(host, "getAttribute")
  const searchTurn = spyOn(turn, "querySelectorAll")
  const modal = new NodeStub()
  modal.setAttribute(MODAL, "1")
  body.appendChild(modal)
  mutate(children(host, host.children[0]), children(body, modal), children(modal, new NodeStub()))
  document.dispatchEvent(new Event("scroll"))
  expect(raf).not.toHaveBeenCalled()
  const sidebar = new NodeStub()
  body.appendChild(sidebar)
  mutate(children(body, sidebar))
  paint()
  scan()
  expect(queries).not.toHaveBeenCalled()
  expect(searchTurn).not.toHaveBeenCalled()
  expect(readHost).not.toHaveBeenCalled()
  expect(measure).not.toHaveBeenCalled()
})

test("overlapping additions coalesce into one scoped lookup and skip detached roots", async () => {
  const { api, turn, add, mount, mutate, paint, queries, raf } = timeline("msg_a:text:0")
  mount()
  queries.mockClear()
  const searchTurn = spyOn(turn, "querySelectorAll")
  const wrapper = new NodeStub()
  turn.appendChild(wrapper)
  const first = add("call_x", wrapper)
  const second = add("call_y", wrapper)
  const third = add("call_x")
  const gone = add("call_gone")
  mutate(children(turn, wrapper, gone))
  mutate(children(wrapper, first, second), children(turn, third), changed(first))
  gone.remove()
  paint()
  await flush()
  expect(raf).toHaveBeenCalledTimes(1)
  expect(api.toolByCallIds.mock.calls).toEqual([["ses_a", ["call_x", "call_y"]]])
  expect([first.message, second.message, third.message]).toEqual(["call_x", "call_y", "call_x"])
  expect(queries).not.toHaveBeenCalled()
  expect(searchTurn).not.toHaveBeenCalled()
})

test("part loss, key reuse, owner changes and removed bars invalidate only affected hosts", async () => {
  const { api, turn, hosts: [host, other], mount, mutate, paint, queries } = timeline("call_x", "msg_b:text:0")
  mount()
  await flush()
  queries.mockClear()
  const original = other.children[0]
  host.setAttribute("data-timeline-key", "next")
  mutate(changed(host, "data-timeline-key"))
  paint()
  await flush()
  expect(api.toolByCallIds).toHaveBeenCalledTimes(2)
  expect(other.children[0]).toBe(original)
  turn.setAttribute("data-message-id", "msg_next")
  mutate(changed(turn, "data-message-id"))
  paint()
  await flush()
  expect(api.toolByCallIds).toHaveBeenCalledTimes(3)
  expect(other.children[0]).not.toBe(original)
  other.children[0].remove()
  host.removeAttribute(parts)
  mutate(children(other), changed(host))
  paint()
  expect(other.message).toBe("msg_b")
  expect(host.message).toBeUndefined()
  host.setAttribute("data-timeline-part-id", "msg_new:text:0")
  mutate(changed(host, "data-timeline-part-id"))
  paint()
  expect(host.message).toBe("msg_new")
  expect(queries).not.toHaveBeenCalled()
})

test("failed tool lookups retry only connected unresolved rows without rescanning", async () => {
  const { api, hosts: [stable, retry, gone], mount, scan, queries, measure } = timeline("msg_a:text:0", "call_retry", "call_gone")
  api.toolByCallIds.mockRejectedValueOnce(new Error("not persisted yet"))
  mount()
  await flush()
  expect(stable.message).toBe("msg_a")
  expect(retry.message).toBeUndefined()
  queries.mockClear()
  measure.mockClear()
  gone.remove()
  scan()
  await flush()
  scan()
  expect(api.toolByCallIds.mock.calls.slice(1)).toEqual([["ses_a", ["call_retry"]]])
  expect(retry.message).toBe("call_retry")
  expect(queries).not.toHaveBeenCalled()
  expect(measure).toHaveBeenCalledTimes(1)
})

test("launcher repairs, duplicate removal and teardown handle pending frame work", () => {
  const { body, turn, add, mount, mutate, paint, scan, queries } = timeline("msg_a:text:0")
  const launchers = () => body.querySelectorAll(`[${LAUNCHER}]`)
  mount()
  queries.mockClear()
  const first = launchers()[0]
  first.remove()
  mutate(children(body))
  paint()
  expect(launchers()).toHaveLength(1)
  const replacement = launchers()[0]
  const duplicate = new NodeStub()
  duplicate.setAttribute(LAUNCHER, "1")
  body.appendChild(duplicate)
  mutate(children(body, duplicate))
  paint()
  expect(launchers()).toEqual([replacement])
  replacement.setAttribute("data-ver", "stale")
  scan()
  expect(launchers()).toHaveLength(1)
  expect(launchers()[0]).not.toBe(replacement)
  expect(queries).not.toHaveBeenCalled()
  const extra = add("msg_b:text:0")
  mutate(children(turn, extra))
  stop?.()
  stop = undefined
  paint()
  scan()
  expect(launchers()).toHaveLength(0)
  expect(body.querySelectorAll(`[${ACTIONS}]`)).toHaveLength(0)
})

test("position reads precede writes for both direct and asynchronously resolved batches", async () => {
  const { hosts, mount, measure } = timeline("msg_a:text:0", "msg_b:text:0", "call_x", "call_y")
  const snapshots: number[] = []
  measure.mockImplementation((host) => {
    snapshots.push(hosts.filter((node) => node.message || node.style.position !== "static").length)
    return { position: host.style.position }
  })
  hosts[1].style.position = "absolute"
  mount()
  await flush()
  expect(snapshots).toEqual([1, 1, 2, 2])
  expect(hosts.map((host) => host.style.position)).toEqual(["relative", "absolute", "relative", "relative"])
})

test("sweeps batch distinct anchors and share pending results across hosts", async () => {
  const { api, hosts, turn, add, mount, mutate, paint, scan } = timeline("call_x,call_y", "call_z", "call_x")
  const batch = Promise.withResolvers<string>()
  api.toolByCallIds.mockImplementationOnce(() => batch.promise)
  mount()
  const extra = add("call_z")
  mutate(children(turn, extra))
  paint()
  batch.resolve(JSON.stringify([hit("msg_x"), hit("msg_z")]))
  await flush()
  scan()
  expect(api.toolByCallIds.mock.calls).toEqual([["ses_a", ["call_x", "call_z"]]])
  expect([...hosts, extra].map((node) => node.message)).toEqual(["msg_x", "msg_z", "msg_x", "msg_z"])
})

test("late results cannot replace reused nodes or cross a session switch", async () => {
  const { api, hosts: [host], mount, mutate, paint, scan } = timeline("call_old")
  const first = Promise.withResolvers<string>()
  const second = Promise.withResolvers<string>()
  api.toolByCallIds.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
  mount()
  host.setAttribute(parts, "call_new")
  mutate(changed(host))
  paint()
  first.resolve(JSON.stringify([hit("msg_old")]))
  await flush()
  expect(host.message).toBeUndefined()
  api.sessionId = "ses_b"
  second.resolve(JSON.stringify([hit("msg_a")]))
  await flush()
  expect(host.message).toBeUndefined()
  scan()
  await flush()
  expect(host.message).toBe("call_new")
})

test("a pending fallback is neither duplicated nor attached after teardown", async () => {
  const { api, hosts: [host], mount, scan } = timeline("call_x")
  const fallback = Promise.withResolvers<string>()
  api.toolByCallIds.mockResolvedValue("[null]")
  api.toolInTurn.mockImplementation(() => fallback.promise)
  mount()
  await flush()
  scan()
  await flush()
  expect(api.toolInTurn).toHaveBeenCalledTimes(1)
  stop?.()
  stop = undefined
  fallback.resolve(JSON.stringify(hit("msg_late")))
  await flush()
  expect(host.message).toBeUndefined()
})

test("delete only falls back at the original missing offsets after earlier groups", async () => {
  const { api, hosts, mount } = timeline("call_a,call_b", "call_c,call_d,call_e,call_f")
  mount()
  await flush()
  api.toolByCallIds.mockResolvedValueOnce(JSON.stringify([hit("msg_1", 4), null, hit("msg_1", 6), null]))
  hosts[1].confirmDelete()
  await flush()
  expect(api.toolByCallIds.mock.calls.slice(1)).toEqual([["ses_a", ["call_c", "call_d", "call_e", "call_f"]]])
  expect(api.toolInTurn.mock.calls).toEqual([["msg_user", "read", 3], ["msg_user", "read", 5]])
  expect(api.batchDelete.mock.calls).toEqual([["ses_a", [
    { id: "msg_1", ats: [4, 6] }, { id: "msg_fallback", ats: [3, 5] },
  ]]])
})

test("malformed and stale delete lookups never trigger positional deletes", async () => {
  const { api, hosts: [host], mount } = timeline("call_a,call_b")
  mount()
  await flush()
  api.toolByCallIds.mockResolvedValueOnce("[null]")
  host.confirmDelete()
  await flush()
  expect(api.toolInTurn).not.toHaveBeenCalled()
  expect(api.batchDelete).not.toHaveBeenCalled()
  host.children[0].children[2].dispatchEvent(new Event("click"))
  api.sessionId = "ses_b"
  await flush()
  expect(api.toolByCallIds).toHaveBeenCalledTimes(3)
  expect(api.batchDelete).not.toHaveBeenCalled()
})

test("delete discards positional matches if an earlier tool group changes during lookup", async () => {
  const { api, hosts, mount } = timeline("call_a", "call_b,call_c")
  mount()
  await flush()
  api.toolByCallIds.mockResolvedValueOnce(JSON.stringify([hit("msg_1", 1), null]))
  hosts[1].confirmDelete()
  hosts[0].setAttribute(parts, "call_a,call_extra")
  await flush()
  expect(api.batchDelete).not.toHaveBeenCalled()
})
