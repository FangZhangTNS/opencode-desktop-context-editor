// Shared DOM constants, SVG icons, CSS stylesheet, and button helpers for
// opencode-desktop-context-editor (`oce-*` namespace).

import { type Label, bind, hint, resolve, t, text } from "./i18n"

export const ACTIONS = "data-oce-actions"
export const MODAL = "data-oce-modal"
export const LAUNCHER = "data-oce-open"
export const STYLE_ID = "oce-message-style"
/** Bumped whenever the bar or launcher changes shape, so a hot reload replaces it. */
export const BAR_VERSION = "11"
/** Above this many characters a block renders as a preview until expanded. */
export const PREVIEW_LIMIT = 4000
export const ARM_TIMEOUT = 4000

export const PENCIL =
  '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>'
export const TRASH =
  '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>'
export const PLUS = '<path d="M12 5v14"/><path d="M5 12h14"/>'
export const LIST =
  '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>'
export const UNDO =
  '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>'
export const CLOSE = '<path d="m6 6 12 12M18 6 6 18"/>'
export const REFRESH = '<path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/>'
export const SEARCH = '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>'
export const UP = '<path d="m6 15 6-6 6 6"/>'
export const DOWN = '<path d="m6 9 6 6 6-6"/>'
export const USER = '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a7 6 0 0 1 7-6h2a7 6 0 0 1 7 6v1"/>'
export const ASSISTANT = '<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2Z M8 9h8M8 13h5"/>'
export const TOOL = '<path d="m4 6 6 6-6 6M13 18h7"/>'
export const LOCK = '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/>'
export const TEXT = '<path d="M4 6h16M4 12h16M4 18h10"/>'
export const THOUGHT = '<path d="M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9ZM10 21h4"/>'

export function icon(path: string, size = 16): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("width", String(size))
  svg.setAttribute("height", String(size))
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.75")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.innerHTML = path
  return svg
}

export const CSS = `
.oce-modal,[${LAUNCHER}],[${ACTIONS}]{
  color-scheme:dark;--oce-tint:color-mix(in srgb,var(--oce-accent) 14%,transparent);
  --oce-mono:ui-monospace,"Cascadia Mono",Consolas,monospace;--oce-pad:12px
}
@media(prefers-color-scheme:light){
  :root:not(.dark):not([data-theme="dark"]):not([data-color-scheme="dark"]) :is(.oce-modal,[${LAUNCHER}],[${ACTIONS}]){color-scheme:light}
}
:is(.light,[data-theme="light"],[data-color-scheme="light"]) :is(.oce-modal,[${LAUNCHER}],[${ACTIONS}]){color-scheme:light}
.oce-modal,[${LAUNCHER}],[${ACTIONS}]{
  --oce-bg:light-dark(#fff,#191b20);--oce-side:light-dark(#f6f7f9,#15171c);--oce-surface:light-dark(#fafbfc,#202329);
  --oce-hover:light-dark(#edf0f5,#2b2f37);--oce-line:light-dark(#dce0e7,#353942);--oce-fg:light-dark(#20242b,#edf0f5);
  --oce-dim:light-dark(#586373,#aab2c0);--oce-accent:light-dark(#2359b5,#93b7ff);--oce-danger:light-dark(#b32c28,#ff948d);
  --oce-protected:light-dark(#6646a0,#c7b5f5);--oce-gold:light-dark(#905914,#ecc58b)
}
[data-timeline-part-id]:has(> [${ACTIONS}]),[data-timeline-part-ids]:has(> [${ACTIONS}]){padding-right:80px !important}
[${ACTIONS}]{position:absolute;top:5px;right:2px;display:flex;gap:1px;opacity:.65;z-index:6}
:is([data-timeline-part-id],[data-timeline-part-ids]):hover>[${ACTIONS}],[${ACTIONS}]:focus-within,[${ACTIONS}]:has([data-armed]){opacity:1}
.oce-act,[${LAUNCHER}]{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;flex:none;padding:0;border-radius:5px;border:1px solid transparent;background:transparent;color:var(--oce-dim);cursor:pointer;line-height:0}
.oce-act:hover{background:var(--oce-hover);color:var(--oce-fg)}
.oce-act[data-danger]:hover,.oce-act[data-armed]{color:var(--oce-danger);background:color-mix(in srgb,var(--oce-danger) 12%,transparent)}
[${LAUNCHER}]{position:fixed;right:18px;bottom:min(176px,30vh);z-index:2147482999;width:34px;height:34px;border-radius:8px;border-color:var(--oce-line);background:var(--oce-surface);box-shadow:0 2px 6px #0001}
[${LAUNCHER}]:hover{color:var(--oce-accent);border-color:currentColor}
.oce-modal,.oce-modal *{box-sizing:border-box;min-width:0}
.oce-modal{position:fixed;inset:0;z-index:2147483002;background:rgb(5 8 14/.54);display:flex;align-items:center;justify-content:center;padding:8px;font:14px/1.55 system-ui,sans-serif;color:var(--oce-fg);text-align:left}
.oce-modal [hidden]{display:none!important}
.oce-modal svg{flex:none}
.oce-panel{display:flex;flex-direction:column;outline:none;background:var(--oce-bg);border:1px solid var(--oce-line);border-radius:10px;width:100%;max-width:760px;max-height:100%;overflow:hidden;box-shadow:0 2px 8px #0002;user-select:text}
.oce-modal:has(.oce-panel[inert]){cursor:progress}
.oce-panel.oce-browser{max-width:1080px;height:100%}
.oce-panel *{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--oce-dim) 45%,transparent) transparent;overscroll-behavior:contain}
.oce-topbar,.oce-foot,.oce-row,.oce-head,.oce-actions,.oce-tag,.oce-search,.oce-role,.oce-state,.oce-count,.oce-tools{display:flex;align-items:center;gap:8px}
.oce-topbar,.oce-foot{flex:none;padding:12px var(--oce-pad);justify-content:space-between;flex-wrap:wrap}
.oce-topbar{border-bottom:1px solid var(--oce-line)}
.oce-titlecol{flex:1}
.oce-title{font-size:17px;font-weight:620;line-height:1.45;margin:0;color:var(--oce-fg)}
.oce-sub,.oce-count,.oce-state,.oce-seq,.oce-id,.oce-index{font-size:12px;color:var(--oce-dim);font-variant-numeric:tabular-nums}
.oce-sub,.oce-id,.oce-clip{text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.oce-sub{margin-top:2px}
.oce-id,.oce-seq,.oce-index,.oce-match{font-family:var(--oce-mono)}
.oce-seq,.oce-index{flex:none}
.oce-actions,.oce-tools{gap:4px;flex:none}
.oce-foot{border-top:1px solid var(--oce-line);justify-content:flex-end}
.oce-foot>.oce-state{margin-right:auto;flex-wrap:wrap;gap:4px 12px}
.oce-error,.oce-notice{font-size:13px;padding:8px var(--oce-pad);overflow-wrap:anywhere;max-height:20vh;overflow:auto;white-space:pre-wrap;flex:none;color:var(--oce-danger);background:color-mix(in srgb,currentColor 7%,transparent)}
.oce-notice{color:var(--oce-accent)}
.oce-workspace{display:grid;grid-template-rows:auto minmax(0,1fr);min-height:0;flex:1}
.oce-rail{background:var(--oce-side);border-bottom:1px solid var(--oce-line);display:flex;align-items:center;overflow:auto;padding:6px var(--oce-pad);gap:10px}
.oce-chips{display:flex;gap:4px;flex:none}
.oce-rail-label{font-size:12px;color:var(--oce-dim);font-weight:550;white-space:nowrap;flex:none}
.oce-chips .oce-rail-label{display:none}
.oce-list,.oce-body{padding:var(--oce-pad);overflow:auto;min-height:0;scroll-padding:12px;overflow-wrap:anywhere}
.oce-list{padding-block:0;overflow-anchor:none}
.oce-empty{padding:32px 8px;color:var(--oce-dim);text-align:center}
.oce-card{padding:14px 0;min-width:0}
.oce-card+.oce-card{border-top:1px solid var(--oce-line)}
.oce-body .oce-card:first-child{padding-top:0}
.oce-body .oce-card:last-child{padding-bottom:0}
.oce-head{justify-content:space-between;gap:6px}
.oce-role{font-weight:600;flex:none;gap:6px}
.oce-role svg{color:var(--oce-accent)}
[data-role=user] .oce-role svg{color:var(--oce-dim)}
.oce-count{flex:none}
.oce-message-head{margin-bottom:6px;flex-wrap:wrap}
.oce-message-head>.oce-actions{margin-left:auto}
.oce-id{display:none}
.oce-draft,.oce-btn.oce-draft{color:var(--oce-gold);font-size:12px;flex:none}
.oce-context{margin:4px 0;color:var(--oce-dim);overflow-wrap:anywhere;font-size:13px}
.oce-context mark{color:var(--oce-bg);background:var(--oce-gold)}
.oce-blocks{display:grid;gap:4px}
.oce-block{padding:6px 8px;border-radius:6px;border:1px solid transparent;scroll-margin:6px}
.oce-block:hover,.oce-block:focus-within{background:var(--oce-surface)}
.oce-block[data-selected]{background:var(--oce-tint);border-color:color-mix(in srgb,var(--oce-accent) 40%,transparent)}
.oce-block[data-match]{outline:2px solid var(--oce-gold);outline-offset:-2px}
.oce-block .oce-head{justify-content:flex-start}
.oce-tag{font-size:13px;font-weight:500;color:var(--oce-dim);gap:6px;overflow-wrap:anywhere}
[data-kind=tool] .oce-tag{font-family:var(--oce-mono);color:var(--oce-fg)}
[data-kind=tool] .oce-tag svg{color:var(--oce-gold)}
.oce-badge-protected{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:500;color:var(--oce-protected);white-space:nowrap}
.oce-meta{font:13px/1.6 var(--oce-mono);color:var(--oce-dim);white-space:pre-wrap;overflow-wrap:anywhere}
.oce-block>.oce-meta{padding-left:26px}
.oce-block .oce-head>.oce-btn{margin-left:auto}
.oce-block input[type=checkbox]{width:15px;height:15px;flex:none;accent-color:var(--oce-accent);margin:0 4px 0 0;cursor:pointer;appearance:auto}
.oce-area,.oce-preview{display:block;width:100%;background:var(--oce-side);color:var(--oce-fg);border:1px solid var(--oce-line);border-radius:6px;padding:9px 12px;font:14px/1.65 var(--oce-mono);white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;resize:vertical;outline:none;margin-top:6px}
.oce-area{field-sizing:content;min-height:3.5em;tab-size:2}
.oce-area:focus{border-color:var(--oce-accent);background:var(--oce-bg)}
.oce-preview{overflow:auto;max-height:150px;color:var(--oce-dim);resize:none}
.oce-row{justify-content:flex-end;flex-wrap:wrap}
.oce-btn{font:500 13px/1.45 system-ui,sans-serif;padding:5px 11px;min-height:32px;border-radius:6px;border:1px solid var(--oce-line);background:var(--oce-surface);color:var(--oce-fg);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;flex:none}
.oce-btn[data-small]{font-size:12px;min-height:28px;padding:3px 8px}
.oce-btn[data-quiet],.oce-btn[data-small],.oce-modal .oce-act{color:var(--oce-dim);border-color:transparent;background:transparent}
.oce-btn[data-quiet]:not(:disabled){color:var(--oce-fg)}
.oce-btn[data-danger]:not(:disabled){color:var(--oce-danger)}
.oce-btn[data-small][data-danger]:not(:hover,:focus-visible,[data-armed]){color:var(--oce-dim)}
.oce-btn:not(:disabled):hover,.oce-modal .oce-act:hover{background:var(--oce-hover)}
.oce-btn[data-primary]:not(:disabled){color:var(--oce-bg);background:var(--oce-accent);border-color:transparent}
.oce-btn[data-primary]:not(:disabled):hover{background:color-mix(in srgb,var(--oce-accent) 82%,var(--oce-fg))}
.oce-btn[data-armed]:not(:disabled){color:var(--oce-fg);border-color:var(--oce-accent);background:var(--oce-tint)}
.oce-btn[data-danger][data-armed]:not(:disabled){color:white;background:#b5322b;border-color:#b5322b}
.oce-btn:disabled,.oce-act:disabled{opacity:.48;cursor:not-allowed}
.oce-modal :is(button,input):focus-visible,.oce-act:focus-visible,[${LAUNCHER}]:focus-visible{outline:2px solid var(--oce-accent);outline-offset:1px}
.oce-modal .oce-act{width:30px;height:30px}
.oce-modal .oce-language{min-width:56px;padding-inline:8px;font-size:12px}
@media(max-width:479px){
  .oce-browser .oce-topbar{gap:6px}
  .oce-browser .oce-tools{gap:2px}
  .oce-browser .oce-titlecol{min-width:112px}
  .oce-browser .oce-title{font-size:15px}
  .oce-browser .oce-tools .oce-btn{padding-inline:6px;font-size:12px;min-width:0}
  .oce-browser .oce-tools .oce-btn[data-undo] svg{display:none}
}
.oce-chips .oce-btn{gap:8px;justify-content:space-between;max-width:200px;font-size:13px}
.oce-chips .oce-btn[data-primary]:not(:disabled){color:var(--oce-accent);background:var(--oce-tint)}
.oce-chips .oce-btn[data-primary]:not(:disabled):hover{background:color-mix(in srgb,var(--oce-accent) 20%,transparent)}
.oce-chips .oce-kind{display:flex;align-items:center;gap:8px}
.oce-chips .oce-count{font:12px var(--oce-mono);color:inherit}
.oce-search{border-radius:6px;border:1px solid var(--oce-line);padding:2px 4px 2px 10px;gap:4px;background:var(--oce-side);color:var(--oce-dim);flex:1 0 100%;order:3}
.oce-search:focus-within{border-color:var(--oce-accent)}
.oce-search input[type=search]{font:13px/1.5 system-ui,sans-serif;outline:0;border:none;padding:4px;background:transparent;color:var(--oce-fg);flex:1;width:0;box-shadow:none}
.oce-search input::placeholder{color:var(--oce-dim)}
.oce-match{font-size:12px;white-space:nowrap;flex:none}
.oce-list>[data-oce-more]{display:flex;width:100%;color:var(--oce-accent);margin-top:10px}
.oce-picker{justify-content:flex-start;margin-bottom:12px}
.oce-insert{max-width:620px}
.oce-insert .oce-area{min-height:min(28vh,190px)}
.oce-browser .oce-foot{gap:4px}
.oce-browser .oce-foot>.oce-btn{padding-inline:7px}
.oce-browser .oce-foot>.oce-btn[data-primary]{display:none}
.oce-browser .oce-foot:has(.oce-draft:not([hidden]),[data-armed]) .oce-state{flex-basis:100%}
@media(min-width:640px){
  .oce-modal{padding:24px;--oce-pad:20px}
  .oce-panel{max-height:90vh}.oce-panel.oce-browser{height:min(90vh,900px)}
  .oce-topbar{padding-block:16px;gap:16px}
  .oce-id{display:inline;max-width:16ch;direction:rtl;text-align:left}
  .oce-head{gap:10px}.oce-message-head{flex-wrap:nowrap}
  .oce-browser .oce-foot{gap:8px}
  .oce-browser .oce-foot>.oce-btn{padding-inline:11px}
  .oce-browser .oce-foot>.oce-btn[data-primary]{display:inline-flex}
  .oce-browser .oce-foot:has(.oce-draft:not([hidden]),[data-armed]) .oce-state{flex-basis:auto}
  .oce-block[data-kind=tool]{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr) auto;align-items:center;gap:10px}
  .oce-block[data-kind=tool] .oce-head{display:contents}
  .oce-block[data-kind=tool] .oce-tag{grid-area:1/1;max-width:clamp(130px,23vw,228px);padding-left:26px}
  .oce-block[data-kind=tool] input{grid-area:1/1;z-index:1}
  .oce-block[data-kind=tool] .oce-meta{grid-area:1/2;padding:0}
  .oce-block[data-kind=tool] .oce-btn{grid-area:1/3}
}
@media(min-width:768px){
  .oce-workspace{grid-template-columns:clamp(174px,20vw,216px) minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
  .oce-rail{display:block;padding:18px 12px;border:0;border-right:1px solid var(--oce-line)}
  .oce-rail-label{display:block;margin:0 8px 10px}
  .oce-chips{flex-direction:column;gap:3px}
  .oce-chips .oce-btn{max-width:none;min-height:34px}
  .oce-chips .oce-rail-label{display:block;border-top:1px solid var(--oce-line);margin:12px 8px 4px;padding-top:14px}
  .oce-search{flex:0 1 340px;order:0}
  .oce-titlecol{min-width:140px}
}
@media(pointer:coarse){.oce-modal :is(.oce-btn,.oce-act),[${LAUNCHER}]{min-height:44px;min-width:44px}.oce-block input[type=checkbox]{width:20px;height:20px}}
@media(prefers-reduced-motion:no-preference){.oce-btn,.oce-act,[${ACTIONS}]{transition:background-color .12s ease,color .12s ease,opacity .12s ease}}
`

export function ensureStyle(): void {
  if (!document.head) return
  const existing = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (existing) {
    if (existing.textContent !== CSS) existing.textContent = CSS
    return
  }
  const style = document.createElement("style")
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.appendChild(style)
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  content?: Label,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (typeof content === "function") text(node, content)
  else if (content !== undefined) node.textContent = content
  return node
}

/** Same 13px stroke icons the host uses, so timeline buttons blend in cleanly. */
export function iconButton(path: string, title: Label): HTMLButtonElement {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "oce-act"
  hint(button, title)
  button.innerHTML =
    `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ` +
    `stroke-linecap="round" stroke-linejoin="round">${path}</svg>`
  return button
}

/** Provide recovery steps for known host and database errors. */
export function humanize(error: unknown): string {
  const text = String(error)
  if (/locked|SQLITE_BUSY/i.test(text)) return t("The database is busy. Try again in a moment.")
  if (/no such message/i.test(text)) return t("This message no longer exists. Refresh the session.")
  if (/plugin went away|is unavailable/i.test(text)) return t("The plugin reloaded. Press Ctrl+R and try again.")
  if (/protected encrypted reasoning/i.test(text)) return t("Protected reasoning cannot be deleted.")
  return text
}

/**
 * Two-step confirmation for any committing button.
 *
 * The first click arms the button and returns `false`; the second click returns
 * `true` and disarms. Clicking anywhere else or letting `timeout` expire disarms.
 */
export function makeArmed(
  button: HTMLButtonElement,
  initialLabel: Label,
  armedLabel: Label,
  timeout = ARM_TIMEOUT,
  paint: (text: string) => void = (text) => {
    button.textContent = text
  },
): {
  consume: () => boolean
  reset: () => void
  rearm: () => void
  setLabel: (text: Label) => void
  setArmedLabel: (text: Label) => void
} {
  let label = initialLabel
  let armedText = armedLabel
  let armed = false
  let timer = 0
  let outside: ((event: Event) => void) | null = null

  const detach = () => {
    if (outside) {
      document.removeEventListener("pointerdown", outside, true)
      outside = null
    }
  }
  const reset = () => {
    armed = false
    detach()
    clearTimeout(timer)
    paint(resolve(label))
    button.removeAttribute("data-armed")
  }
  const armNow = () => {
    armed = true
    paint(resolve(armedText))
    button.setAttribute("data-armed", "1")
    outside = (event: Event) => {
      if (!button.contains(event.target as Node)) reset()
    }
    document.addEventListener("pointerdown", outside, true)
    clearTimeout(timer)
    timer = window.setTimeout(reset, timeout)
  }

  bind(button, "armed", () => paint(resolve(armed ? armedText : label)))
  return {
    consume() {
      if (!armed) {
        armNow()
        return false
      }
      reset()
      return true
    },
    reset,
    rearm() {
      armNow()
    },
    setLabel(text: Label) {
      label = text
      if (!armed) paint(resolve(text))
    },
    setArmedLabel(text: Label) {
      armedText = text
      if (armed) paint(resolve(text))
    },
  }
}
