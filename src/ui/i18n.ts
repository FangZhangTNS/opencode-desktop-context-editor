import zh from "./zh-CN.json"
import type { UndoOp } from "../undo"

export type Language = "en" | "zh-CN"
export type Label = string | (() => string)
type Key = keyof typeof zh

let language: Language = "en"
let saveLanguage: ((value: Language) => void) | undefined
const bindings = new WeakMap<HTMLElement, Map<string, () => void>>()

export function t(key: Key, ...values: (string | number)[]): string {
  const text = language === "zh-CN" ? zh[key] : key
  return text.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]))
}

export function label(key: Key, ...values: (string | number)[]): () => string {
  return () => t(key, ...values)
}

export function resolve(value: Label): string {
  return typeof value === "function" ? value() : value
}

// Only plugin-owned labels participate. Detached rows do not keep their messages alive.
export function bind(node: HTMLElement, slot: string, render: () => void): void {
  let slots = bindings.get(node)
  if (!slots) {
    slots = new Map()
    bindings.set(node, slots)
    node.setAttribute("data-oce-i18n", "")
  }
  slots.set(slot, render)
  render()
}

export function text(node: HTMLElement, value: Label): void {
  bind(node, "text", () => { node.textContent = resolve(value) })
}

export function hint(node: HTMLElement, value: Label): void {
  bind(node, "hint", () => {
    node.title = resolve(value)
    node.setAttribute("aria-label", node.title)
  })
}

export function applyLanguage(value: Language): void {
  if (language === value) return
  language = value
  for (const node of document.querySelectorAll<HTMLElement>("[data-oce-i18n]")) {
    bindings.get(node)?.forEach((render) => render())
  }
}

export function initLanguage(initial: Language, save: (value: Language) => void): () => void {
  language = initial
  saveLanguage = save
  return () => { saveLanguage = undefined }
}

export function languageButton(panel: HTMLElement): HTMLButtonElement {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "oce-btn oce-language"
  bind(button, "language", () => {
    panel.lang = language
    button.lang = language === "en" ? "zh-CN" : "en"
    button.textContent = language === "en" ? zh.Chinese : "English"
    button.title = t("Switch to Chinese")
    button.setAttribute("aria-label", button.title)
  })
  button.addEventListener("click", () => {
    const next = language === "en" ? "zh-CN" : "en"
    saveLanguage?.(next)
    applyLanguage(next)
  })
  return button
}

export function countLabel(count: number, noun: "block" | "message" | "character" | "encrypted reasoning block"): string {
  return language === "en" ? `${count} ${noun}${count === 1 ? "" : "s"}` : `${count} ${zh[noun]}`
}

export function localSummary(op: UndoOp | undefined, summary: string): string {
  if (!op || (language === "en" && !/[\u4e00-\u9fff]/.test(summary))) return summary
  const names = { save: "Edit message", remove: "Delete message", insert: "Insert message", batchDelete: "Batch deletion" } as const
  const id = summary.match(/\bmsg_[\w-]+$/)?.[0]
  return [t(names[op]), id].filter(Boolean).join(" ")
}
