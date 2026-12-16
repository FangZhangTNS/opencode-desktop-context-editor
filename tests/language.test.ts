import { afterEach, expect, test } from "bun:test"
import { applyLanguage, countLabel, initLanguage, label, languageButton, t, text, type Language } from "../src/ui/i18n"
import zh from "../src/ui/zh-CN.json"

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
const mounted = new Set<HTMLElement>()

function node() {
  const item = Object.assign(new EventTarget(), {
    textContent: "", setAttribute(name: string) { if (name === "data-oce-i18n") mounted.add(this as unknown as HTMLElement) },
  })
  return item as unknown as HTMLElement
}

afterEach(() => {
  mounted.clear()
  initLanguage("en", () => {})()
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument)
  else Reflect.deleteProperty(globalThis, "document")
})

test("language changes update mounted controls, persist a choice and respect changes from another window", () => {
  Object.defineProperty(globalThis, "document", {
    configurable: true, value: { createElement: node, querySelectorAll: () => [...mounted] },
  })
  const writes: Language[] = []
  const stop = initLanguage("en", (value) => writes.push(value))
  const panel = node()
  const toggle = languageButton(panel)
  const status = node()
  text(status, label("Loading..."))
  text(status, () => t("Loaded: {0}, {1}", countLabel(1, "message"), countLabel(2, "block")))
  expect(status.textContent).toBe("Loaded: 1 message, 2 blocks")
  expect(writes).toHaveLength(0)
  toggle.dispatchEvent(new Event("click"))
  expect(writes).toEqual(["zh-CN"])
  expect(panel.lang).toBe("zh-CN")
  expect(toggle.textContent).toBe("English")
  expect(status.textContent).toBe("\u5df2\u52a0\u8f7d 1 \u6761\u6d88\u606f · 2 \u4e2a\u5757")
  expect(t("Select block {0} in message {1}", 3, 25)).toBe("\u9009\u4e2d\u6d88\u606f 25 \u7684\u5757 3")
  expect(t("After {0}", "Save $& {1}")).toContain("Save $& {1}")
  stop()
  const dispose = initLanguage(writes[0], (value) => writes.push(value))
  expect(t("Session context")).toBe("\u4f1a\u8bdd\u4e0a\u4e0b\u6587")
  applyLanguage("en")
  expect(toggle.textContent).toBe(zh.Chinese)
  expect(status.textContent).toBe("Loaded: 1 message, 2 blocks")
  expect(writes).toEqual(["zh-CN"])
  dispose()
})

test("localized messages preserve interpolation slots", () => {
  const slots = (s: string) => (s.match(/\{\d+\}/g) ?? []).sort()
  for (const [key, value] of Object.entries(zh)) expect(slots(value), key).toEqual(slots(key))
})
