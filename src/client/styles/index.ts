/**
 * The plugin's stylesheet, held as one string and injected under a single
 * `<style data-plugin="dsh-webchat-bridge-plus">` tag.
 *
 * Two deliberate choices:
 *
 * 1. **No CSS toolchain.** The official preset compiles CSS Modules with
 *    lightningcss inside the bundle; that machinery is monorepo build tooling an
 *    external package would have to reimplement. Shipping one plain sheet keeps
 *    the build small and the artifact inspectable, at the cost of not having
 *    per-file hashed class names.
 * 2. **Every selector is rooted at the plugin's own class.** Nothing here can
 *    match host markup, so disabling the plugin cannot leave styles behind that
 *    affect anything else, and `installStyles` removal is a complete undo.
 *
 * Colours come from the host's alias tokens (`--dsw-alias-*`), which the theme
 * renderer rebinds for light and dark, so light/dark support is inherited rather
 * than duplicated, and every token has a literal fallback for the case where the
 * theme service is not present.
 *
 * @module dsh-webchat-bridge-plus/client/styles
 */

/** `data-plugin` marker and style tag id used for the injected sheet. */
export const STYLE_TAG_ID = 'dsh-webchat-bridge-plus'

/** Tagged stylesheet for the chat panel and the sidebar entry. */
export const PLUGIN_STYLES = `
.dshcb-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  box-sizing: border-box;
  padding: 0 16px 16px;
  gap: 8px;
  color: var(--dsw-alias-label-primary, #1b1b1f);
  font-family: var(--dsw-font-family, system-ui, sans-serif);
  font-size: var(--dsh-content-font-size, 14px);
}
.dshcb-root *, .dshcb-root *::before, .dshcb-root *::after,
.dshcb-mode-picker * { box-sizing: border-box; }
.dshcb-root[data-dshcb-chrome='macos-windowed'] {
  padding-top: 0;
}
/* The common mode seat now owns Mac clearance; Windows clears its caption in AppFrame. */
.dshcb-root[data-dshcb-chrome='macos-fullscreen'] { padding-top: 0; }
.dshcb-button, .dshcb-mode-segment, .dshcb-input,
.dshcb-textarea, .dshcb-select, .dshcb-guest,
.dshcb-row, .dshcb-dialog, .dshcb-dialog-close {
  -webkit-app-region: no-drag;
}
.dshcb-icon { flex: none; display: block; pointer-events: none; }

/* Header ------------------------------------------------------------------ */
.dshcb-header {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  flex: none;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, #e4e4e8);
}
/* Title and badge keep the left edge; every action pins to the right edge. */
.dshcb-header-lead { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 0 1 auto; }
.dshcb-title { font-size: 16px; font-weight: 600; margin: 0; line-height: 1.5; }
.dshcb-badge {
  border: 1px solid var(--dsw-alias-border-l1, #e4e4e8);
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #55555e);
  background: var(--dsw-alias-bg-layer-2, #f4f4f6);
}
.dshcb-note { color: var(--dsw-alias-label-tertiary, #77777f); font-size: 12px; }
.dshcb-quick-hint { color: var(--dsw-alias-label-secondary, #55555e); font-size: 12px; line-height: 1.6; margin: 0; overflow-wrap: anywhere; }

/* Layout ------------------------------------------------------------------ */
.dshcb-body {
  display: flex;
  overflow: hidden;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
}


.dshcb-card {
  border: 1px solid var(--dsw-alias-border-l2, #d8d8dd);
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1, #fff);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
}
.dshcb-card-title { display: flex; align-items: center; gap: 8px; font-weight: 600; margin: 0; }
.dshcb-card-hint { color: var(--dsw-alias-label-tertiary, #77777f); font-size: 12px; margin: 0; }
/* Live capture counts: tabular figures so the numbers do not jitter as they tick. */
.dshcb-capture-progress { font-variant-numeric: tabular-nums; margin-top: 4px; }
.dshcb-capture-total { font-variant-numeric: tabular-nums; font-weight: 400; opacity: 0.8; }


/* Archive list ------------------------------------------------------------ */
.dshcb-search { display: flex; gap: 8px; align-items: center; }
.dshcb-search .dshcb-input { flex: 1 1 0; min-width: 0; }
.dshcb-search .dshcb-button { flex: none; }
@media (max-width: 540px) { .dshcb-search { flex-wrap: wrap; } .dshcb-search .dshcb-input { flex-basis: 100%; } }
.dshcb-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.dshcb-row {
  width: 100%;
  text-align: start;
  appearance: none;
  font: inherit;
  color: inherit;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 8px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  cursor: pointer;
}
.dshcb-row:hover { background: var(--dsw-alias-interactive-bg-hover, #f2f2f5); }
.dshcb-row[aria-current='true'] {
  background: var(--dsw-alias-interactive-bg-active, #e6e6ea);
  border-color: var(--dsw-alias-border-l2, #d8d8dd);
}
.dshcb-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe); outline-offset: 1px; }
.dshcb-row-title { font-weight: 500; overflow-wrap: anywhere; }
.dshcb-row-meta { color: var(--dsw-alias-label-tertiary, #77777f); font-size: 12px; display: flex; gap: 8px; flex-wrap: wrap; }
.dshcb-row-corrupted { color: var(--dsw-alias-state-error-primary, #c0392b); font-size: 12px; }

/* Detail ------------------------------------------------------------------ */
.dshcb-meta { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px; margin: 0; }
.dshcb-meta dt { color: var(--dsw-alias-label-tertiary, #77777f); font-size: 12px; }
.dshcb-meta dd { margin: 0; overflow-wrap: anywhere; }
.dshcb-actions { display: flex; gap: 8px; flex-wrap: wrap; }

.dshcb-button {
  appearance: none;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  white-space: nowrap;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, #d8d8dd);
  background: var(--dsw-alias-bg-layer-1, #fff);
  color: var(--dsw-alias-label-primary, #1b1b1f);
  padding: 6px 12px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}
.dshcb-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, #f2f2f5); }
.dshcb-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe); outline-offset: 1px; }
.dshcb-button:disabled { opacity: 0.55; cursor: not-allowed; }
.dshcb-button-primary {
  background: var(--dsw-alias-button-primary-fill, #4d6bfe);
  color: var(--dsw-alias-label-primary-foreground, #fff);
  border-color: transparent;
}
.dshcb-button-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #3a56e0); }
.dshcb-button-subtle { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary, #55555e); }
.dshcb-button-danger { color: var(--dsw-alias-state-error-primary, #c0392b); }

.dshcb-message {
  border: 1px solid var(--dsw-alias-border-l1, #e4e4e8);
  border-radius: 12px;
  padding: 12px 14px;
  margin: 0 0 8px;
  background: var(--dsw-alias-bg-layer-1, #fff);
}
.dshcb-message-head { display: flex; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #77777f); margin-bottom: 4px; }
.dshcb-role { font-weight: 600; color: var(--dsw-alias-label-secondary, #55555e); }
.dshcb-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: var(--dsw-font-family, system-ui, sans-serif);
  margin: 0;
  line-height: 1.65;
}
.dshcb-attachments { margin: 6px 0 0; padding-inline-start: 18px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #77777f); }
/* Preview message list: removal is reversible, so a removed row stays visible
   and struck through rather than disappearing — the reader can see what the
   archive will be missing. */
.dshcb-preview-messages { margin: 12px 0 0; }
.dshcb-preview-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
/* No inner scroller: a second scrollbar inside a dialog that already scrolls
   traps the wheel and hides messages behind an extra gesture. The list grows and
   the dialog's own scroll moves it. */
.dshcb-preview-list { list-style: none; margin: 0; padding: 0; }
.dshcb-preview-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid transparent;
}
.dshcb-preview-row:hover { background: var(--dsw-alias-bg-layer-1, #f7f7f9); border-color: var(--dsw-alias-border-l1, #e4e4e8); }
.dshcb-preview-row-gone { opacity: 0.55; }
.dshcb-preview-row-gone .dshcb-preview-text { text-decoration: line-through; }
.dshcb-preview-role { flex: none; font-weight: 600; color: var(--dsw-alias-label-secondary, #55555e); min-width: 3.5em; }
.dshcb-preview-content { flex: 1 1 auto; min-width: 0; }
.dshcb-preview-text {
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dshcb-reasoning-steps { margin: 8px 0 10px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2, #f5f5f8); }
.dshcb-reasoning-heading, .dshcb-answer-label {
  font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary, #55555e); margin: 0 0 4px;
}
.dshcb-answer-label { margin-top: 10px; }
.dshcb-reasoning { margin: 4px 0; font-size: 12px; color: var(--dsw-alias-label-secondary, #55555e); }
.dshcb-reasoning > summary { cursor: pointer; font-weight: 600; outline-offset: 2px; }
.dshcb-reasoning > .dshcb-text { margin-top: 6px; color: var(--dsw-alias-label-primary, #1b1b1f); }
.dshcb-reasoning-notice { margin-top: 6px; }
.dshcb-preview-row .dshcb-button { flex: none; font-size: 11px; padding: 2px 8px; }
/* Rendered Markdown: prose keeps the pre-wrap rhythm, but blocks own their own
   line breaks, so the block containers reset it to avoid doubled blank lines. */
.dshcb-markdown { white-space: normal; }
.dshcb-md-p { margin: 0 0 8px; white-space: pre-wrap; }
.dshcb-md-p:last-child, .dshcb-md-block:last-child { margin-bottom: 0; }
.dshcb-md-h { margin: 12px 0 6px; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary, #1a1a1e); }
.dshcb-md-li { display: flex; gap: 6px; margin: 2px 0; }
.dshcb-md-li-nested { margin-inline-start: 18px; }
.dshcb-md-bullet { flex: none; color: var(--dsw-alias-label-tertiary, #77777f); }
.dshcb-md-quote {
  margin: 6px 0;
  padding-inline-start: 10px;
  border-inline-start: 3px solid var(--dsw-alias-border-l2, #d8d8de);
  color: var(--dsw-alias-label-secondary, #55555e);
}
.dshcb-md-code {
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.92em;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2, #f2f2f5);
}
/* Code block chrome mirrors the website's: dark surface, header strip, muted label. */
.dshcb-md-block {
  margin: 8px 0;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l1, #e4e4e8);
  background: #1e1e22;
}
.dshcb-md-block-head {
  display: flex;
  align-items: center;
  padding: 6px 12px;
  font-size: 11px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #9a9aa8;
  background: #17171a;
  border-bottom: 1px solid #2b2b33;
}
.dshcb-md-pre {
  margin: 0;
  padding: 10px 12px;
  overflow-x: auto;
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12.5px;
  line-height: 1.6;
  color: #e4e4ea;
  tab-size: 2;
}
.dshcb-md-pre code { font: inherit; white-space: pre; }
/* Token colours, tuned for the dark surface above. */
.dshcb-hl-comment { color: #6f7787; font-style: italic; }
.dshcb-hl-string { color: #a5e075; }
.dshcb-hl-number { color: #e6a06a; }
.dshcb-hl-constant { color: #d99ae0; }
.dshcb-hl-keyword { color: #7fb3f5; }
.dshcb-hl-property { color: #e6c07b; }
.dshcb-pager { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary, #77777f); }

.dshcb-empty { color: var(--dsw-alias-label-tertiary, #77777f); padding: 12px 0; text-align: center; }
.dshcb-error {
  border: 1px solid var(--dsw-alias-state-error-primary, #c0392b);
  border-radius: 8px;
  padding: 8px 10px;
  color: var(--dsw-alias-state-error-primary, #c0392b);
  font-size: 12px;
  white-space: pre-wrap;
  line-height: 1.6;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c0392b) 5%, var(--dsw-alias-bg-layer-1, #fff));
}
.dshcb-notice {
  border: 1px solid var(--dsw-alias-border-l2, #d8d8dd);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  display: flex;
  gap: 8px;
  align-items: center;
}

/* Inputs ------------------------------------------------------------------ */
.dshcb-field { display: flex; flex-direction: column; gap: 6px; }
.dshcb-label { font-size: 12px; color: var(--dsw-alias-label-secondary, #55555e); }
.dshcb-input, .dshcb-textarea, .dshcb-select {
  font: inherit;
  color: var(--dsw-alias-label-primary, #1b1b1f);
  background: var(--dsw-alias-bg-layer-1, #fff);
  border: 1px solid var(--dsw-alias-border-l2, #d8d8dd);
  border-radius: 10px;
  padding: 8px 10px;
  width: 100%;
  min-height: 38px;
  line-height: 20px;
  transition: border-color 120ms ease;
}
.dshcb-input:hover:not(:disabled), .dshcb-textarea:hover:not(:disabled), .dshcb-select:hover:not(:disabled) { border-color: var(--dsw-alias-border-l3, #c2c2c9); }
.dshcb-input:disabled, .dshcb-textarea:disabled, .dshcb-select:disabled { opacity: 0.6; cursor: not-allowed; }
.dshcb-input:focus-visible, .dshcb-textarea:focus-visible, .dshcb-select:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe);
  outline-offset: 1px;
}
.dshcb-textarea { min-height: 160px; resize: vertical; font-family: var(--dsw-font-family, system-ui, sans-serif); }
.dshcb-tabs { display: flex; gap: 4px; }
.dshcb-tabs .dshcb-button[aria-selected='true'] { background: var(--dsw-alias-interactive-bg-active, #e6e6ea); font-weight: 600; }
.dshcb-warnings { margin: 0; padding-inline-start: 18px; font-size: 12px; color: var(--dsw-alias-state-warn-primary, #b26a00); }

/* Modal ------------------------------------------------------------------- */
.dshcb-overlay {
  position: fixed;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.45));
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  padding-top: max(24px, var(--dsh-frame-overlay-top, 24px));
  z-index: 1000;
}
.dshcb-dialog {
  background: var(--dsw-alias-bg-layer-3, #fff);
  color: var(--dsw-alias-label-primary, #1b1b1f);
  border: 1px solid var(--dsw-alias-border-l2, #d8d8dd);
  border-radius: 18px;
  width: min(720px, 100%);
  max-height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 16px;
  padding: 20px;
  overflow: hidden;
  box-shadow: var(--dsw-elevation-prominent, 0 16px 48px rgba(0, 0, 0, 0.18));
  font-family: var(--dsw-font-family, system-ui, sans-serif);
  font-size: var(--dsh-content-font-size, 14px);
}
.dshcb-dialog-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex: none; }
.dshcb-dialog-body { display: flex; flex-direction: column; gap: 12px; flex: 1 1 auto; min-height: 0; overflow: auto; padding: 2px; }
.dshcb-dialog-body > p { margin: 0; line-height: 1.6; }
.dshcb-dialog-close { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 30px; height: 30px; border: 0; border-radius: 9px; background: transparent; color: var(--dsw-alias-label-secondary, #55555e); cursor: pointer; }
.dshcb-dialog-close:hover { background: var(--dsw-alias-interactive-bg-hover, #f2f2f5); }
.dshcb-dialog-close:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe); outline-offset: 1px; }
.dshcb-dialog-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; flex: none; padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l1, #e4e4e8); }
.dshcb-archive-dialog { width: min(960px, 100%); }
.dshcb-dialog-title { margin: 0; font-size: 17px; font-weight: 600; line-height: 1.5; }

.dshcb-web-card { position: relative; flex: 1 1 0; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.dshcb-web-controls { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; min-width: 0; max-width: 100%; margin-inline-start: auto; }
.dshcb-plugin-settings { display: flex; flex-direction: column; gap: 16px; }
.dshcb-plugin-setting-group { display: flex; flex-direction: column; gap: 6px; }
.dshcb-plugin-setting { display: inline-flex; align-items: center; align-self: flex-start; gap: 8px; color: var(--dsw-alias-label-primary, #1b1b1f); font-size: 14px; line-height: 1.5; cursor: pointer; }
.dshcb-plugin-setting input { width: 16px; height: 16px; margin: 0; flex: none; accent-color: var(--dsw-alias-brand-primary, #4d6bfe); cursor: pointer; }
.dshcb-plugin-setting-hint { margin: 0; color: var(--dsw-alias-label-tertiary, #86868f); font-size: 12px; line-height: 1.6; }
.dshcb-web-host { position: relative; flex: 1 1 0; min-width: 0; min-height: 0; overflow: hidden; border-radius: 8px; }
/* The native guest: one document-root container that keeps the webview alive
   across panel mounts, positioned over the panel's host element (see
   adapters/native-guest.ts). The host element itself stays an empty box. */
.dshcb-guest { position: fixed; z-index: 40; display: none; overflow: hidden; background: var(--dsw-alias-bg-layer-1, #fff); }
.dshcb-guest webview { display: flex; width: 100%; height: 100%; border: 0; }
/* Above the guest (z-index 40): the loading, sign-in and error notes must stay
   readable while the native page is mounted over the panel. */
.dshcb-web-status { position: absolute; top: 8px; left: 8px; right: 8px; z-index: 50; pointer-events: none; }
.dshcb-web-status:empty { display: none; }
.dshcb-web-status .dshcb-note { width: fit-content; background: var(--dsw-alias-bg-layer-1, #fff); padding: 6px 10px; border-radius: 8px; }
.dshcb-context-choice { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; line-height: 1.6; }
.dshcb-context-choice input { accent-color: var(--dsw-alias-brand-primary, #4d6bfe); margin-top: 3px; flex: none; }
/* The seat only reserves the host conversation-header band on macOS; Windows
   draws its caption as a native AppFrame row, so the panel fills straight up. */
.dshcb-mode-seat { box-sizing: border-box; height: 56px; width: 100%; flex: none; pointer-events: none; }
.dshcb-mode-seat[data-chrome='standard'] { height: 0; }
.dshcb-mode-seat[data-chrome='macos-windowed'] { height: calc(56px + var(--dsh-frame-top-clearance, 48px)); }

/* Sidebar mode switch ------------------------------------------------------ */
/* A row of two segments, never a dropdown: both modes stay visible and one
   click switches, which is the whole point of a two-state control. */
/* Aligned to the host's New Session button directly above it. Measured on the
   live sidebar rather than derived: the column is 280px with 8px padding, so its
   content box is 264px; the button sits 12→268 inside that, i.e. a 4px inset on
   each side and 256px wide. The switch therefore uses the same 4px insets and
   border-box — with content-box its 2px padding and 1px border pushed the box
   wider than the centring, and with 16px margins it sat 12px narrower than the
   button (24→262 against 12→268). Both edges now match exactly. */
/* The gap to the button below is not this margin alone: the host's New Session
   row carries its own margin-top: 6px, so the visible space is this value plus
   six. It measured 16px (10 + 6) and the reader asked for roughly a third of
   that, so the contribution here drops to zero and only the host's 6px remains —
   the smallest this gap can be without fighting the host's own layout. */
.dshcb-mode-picker { box-sizing: border-box; display: flex; align-items: center; gap: 2px; flex: none; width: calc(100% - 8px); margin: 0 4px 0; padding: 2px; border: 1px solid var(--dsw-alias-border-l1, #e4e4e8); border-radius: 12px; background: var(--dsw-alias-bg-layer-2, #f4f4f6); font-family: var(--dsw-font-family, system-ui, sans-serif); }
/* The host's New Session row is a display:flex strip whose button is
   flex:auto, and the slot wrapper inside it is display:contents — so an
   element placed either side of that wrapper still competes for the row's
   width and squeezes the button to its 36px icon. The switch is meant to be a
   full-width row of its own, so it takes a whole line whenever it finds itself
   in that strip: flex-basis:100% wraps it to the next line and leaves the
   button its full width. This holds regardless of which element ends up being
   its parent, which is the part that was guessed wrong twice. */
[class*="newSessionRow"] > .dshcb-mode-picker { flex: 0 0 100%; width: 100%; margin: 0 0 0; }
/* The switch is a full-width row, so it belongs to the expanded column only.
   The host hides its own New Session row through a "collapsed" class on the
   root column; without this the two-button strip would be squeezed into the
   56px rail as unreadable slivers. The switch is a direct child of that column,
   so one level is enough — matching by class suffix tolerates whatever prefix
   the current build generates. */
[class*="collapsed"] > .dshcb-mode-picker { display: none; }
/* 32px, not 34: the switch's own 2px padding and 1px border then add up to the
   38px of the New Session button above it, so the two boxes are the same size
   rather than merely the same width. */
.dshcb-mode-segment { appearance: none; display: flex; align-items: center; justify-content: center; gap: 6px; flex: 1 1 0; min-width: 0; min-height: 32px; padding: 5px 8px; border: 1px solid transparent; border-radius: 9px; background: transparent; color: var(--dsw-alias-label-secondary, #55555e); font: inherit; font-size: 13px; line-height: 20px; cursor: pointer; transition: background 120ms ease, color 120ms ease; }
.dshcb-mode-segment:hover { background: var(--dsw-alias-interactive-bg-hover, #ececf0); color: var(--dsw-alias-label-primary, #1b1b1f); }
.dshcb-mode-segment:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe); outline-offset: 1px; }
.dshcb-mode-segment[aria-pressed='true'] { border-color: var(--dsw-alias-border-l1, #e4e4e8); background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #1b1b1f); }
.dshcb-mode-glyph { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 18px; height: 18px; color: currentColor; }
.dshcb-mode-segment[aria-pressed='true'] .dshcb-mode-glyph { color: var(--dsw-alias-brand-primary, #4d6bfe); }
.dshcb-mode-label { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshcb-mode-segment[aria-pressed='true'] .dshcb-mode-label { font-weight: 500; }
.dshcb-dialog-body { scrollbar-width: thin; scrollbar-color: var(--dsh-scrollbar-thumb, var(--dsw-alias-border-l2, #d8d8dd)) transparent; }

/* Sidebar web-conversation region ----------------------------------------- */
/* While the chat panel is in front, this plugin's list takes the slot the host
   uses for its workspace/session browsing area. The marker is the only thing
   ever applied to a host element.

   The hide rule is scoped through our own container instead of standing alone,
   for two reasons. Every selector in this stylesheet must start with a .dshcb-
   class, and — more usefully — the dependency is the safety property we want:
   if our container is gone (unloaded, displaced by a host re-render), the rule
   stops matching and the host's area reappears on its own. A host area hidden
   by a bare marker attribute would stay hidden. */
.dshcb-web-region ~ [data-dshcb-region-replaced] { display: none !important; }
/* The box mirrors the host region's own geometry, which matters more than it
   looks: the host uses flex:1 (basis 0), not flex:1 1 auto. With a content-sized
   basis the column grows past the frame, the inner list never receives a
   bounded height, and the whole list reads as "stuck at the first row" with no
   scrollbar. The negative inline margins the host applies are deliberately NOT
   copied: they run the box past the sidebar's padding so a native list can put
   its scrollbar on the edge, which would leave this header and its buttons
   hanging outside the column. Content stays inside the padding box instead. */
/* In 0.2.2 the sidebar scroll column is a grid whose row for this box is
   auto-sized. Height and grid area are therefore set from the anchor at
   runtime (both are generated values this stylesheet cannot know); the rule
   below only supplies the non-layout behaviour. */
.dshcb-web-region { display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; overflow: hidden; }
.dshcb-web-region-head { display: flex; align-items: center; gap: 6px; flex: none; padding: 2px 0 6px 2px; }
.dshcb-web-region-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary, #55555e); font-size: 12px; font-weight: 500; letter-spacing: .02em; }
.dshcb-web-region-count { flex: none; color: var(--dsw-alias-label-tertiary, #86868f); font-size: 11px; font-variant-numeric: tabular-nums; }
.dshcb-web-region-search { box-sizing: border-box; flex: none; width: calc(100% - 12px); height: 28px; margin: 0 6px 6px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l1, #e4e4e8); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #1b1b1f); font: inherit; font-size: 12px; }
.dshcb-web-region-search:focus-visible { border-color: var(--dsw-alias-brand-primary, #4d6bfe); outline: none; }
.dshcb-web-region-list { display: flex; flex-direction: column; gap: 1px; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 0 6px 6px; scrollbar-width: thin; scrollbar-color: var(--dsh-scrollbar-thumb, var(--dsw-alias-border-l2, #d8d8dd)) transparent; }
/* Rows are flex children of the scroller, so they must not shrink. Without this
   the browser squeezes every row to fit the column: each row loses height, every
   line of text is clipped top and bottom (which reads as "the glyphs are wrong /
   the type drifted"), and because nothing then overflows there is no scrollbar
   at all — the column looks frozen on its first row. No font-family is set here
   either: form controls do not inherit type by default, so font: inherit is
   used to adopt exactly what the rest of the sidebar uses. Overriding the
   family is how this list ended up with glyphs from a different stack than its
   neighbours. */
.dshcb-web-region-row { appearance: none; display: block; flex: none; box-sizing: border-box; width: 100%; padding: 9px 6px 9px 10px; border: none; border-radius: 12px; background: transparent; color: var(--dsw-alias-label-primary, #1b1b1f); font-family: var(--dsw-font-family, system-ui, sans-serif); font-variant-ligatures: no-contextual; font-size: 14px; font-weight: 400; line-height: 22px; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
/* A row and its delete control. The wrapper exists because the row is a single
   button — nesting a second button inside it is invalid and would never receive
   the click — so the control is a sibling. */
.dshcb-web-region-rowwrap { position: relative; display: flex; flex: none; align-items: center; gap: 2px; }
.dshcb-web-region-rowwrap > .dshcb-web-region-row { flex: 1 1 auto; min-width: 0; }
/* Always visible, deliberately.
   This was hover-only, and the reader reported "I clicked delete and nothing
   happened" — with the control hidden until a precise hover, the likely
   experience was that there was nothing to click. A low-contrast affordance that
   is always present beats a stronger one that must be discovered, especially for
   the only control in the plugin that changes something on the website. */
/* The row menu is the website own shape: a small ellipsis that opens a short popup.
   It stays low-contrast until the row is hovered, so the list reads as conversations
   rather than as a table of destructive commands. */
.dshcb-web-region-rowmenu-trigger { appearance: none; flex: none; padding: 2px 6px; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary, #86868f); font: inherit; font-size: 14px; line-height: 18px; cursor: pointer; opacity: 0; }
.dshcb-web-region-rowwrap:hover > .dshcb-web-region-rowmenu-trigger,
.dshcb-web-region-rowwrap:focus-within > .dshcb-web-region-rowmenu-trigger,
[aria-expanded='true'].dshcb-web-region-rowmenu-trigger { opacity: 1; }
.dshcb-web-region-rowmenu-trigger:hover { background: var(--dsw-alias-interactive-bg-hover, #ececf0); color: var(--dsw-alias-label-primary, #1b1b1f); }
.dshcb-web-region-rowwrap { position: relative; }
.dshcb-web-region-menu { position: absolute; top: calc(100% + 2px); right: 4px; z-index: 5; min-width: 96px; padding: 4px; border: 1px solid var(--dsw-alias-border-l1, #e4e4e8); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, #fff); box-shadow: 0 6px 18px rgba(0, 0, 0, .14); }
.dshcb-web-region-menu-delete { appearance: none; display: block; width: 100%; padding: 6px 10px; border: none; border-radius: 6px; background: transparent; color: #c0392b; font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer; }
.dshcb-web-region-menu-delete:hover { background: #fdf3f2; }
.dshcb-web-region-menu-delete:disabled { opacity: .5; cursor: default; }
/* Pin/unpin sits above Delete and stays in the ordinary label colour: it is
   reversible, so it must not compete with the one entry that is not. */
.dshcb-web-region-menu-pin { appearance: none; display: block; width: 100%; padding: 6px 10px; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary, #1b1b1f); font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer; }
.dshcb-web-region-menu-pin:hover { background: var(--dsw-alias-interactive-bg-hover, #ececf0); }
.dshcb-web-region-menu-pin:disabled { opacity: .5; cursor: default; }
/* A timeline section header, sized and coloured from the website's own rule
   (the f3d18f6a class) rather than approximated: tertiary label colour and
   12px/18px. That tertiary token is the light grey the site paints these headers
   with.
   Two deliberate departures from the site's rule, both at the reader's request:
   the site gives the header an opaque --dsw-specific-sidebar-fill plate, which is
   the white plate that was asked to go away, so there is no background here. And
   because that plate is precisely what lets rows scroll under a sticky header,
   dropping it means the header cannot stay pinned — it scrolls with its section
   instead, and weight does the separating. */
.dshcb-web-region-group { flex: none; margin: 2px 0 0; padding: 2px 10px; color: var(--dsw-alias-label-tertiary, #81858c); font-size: 12px; font-weight: 700; line-height: 18px; }
.dshcb-web-region-row:hover { background: var(--dsw-alias-interactive-bg-hover, #ececf0); }
.dshcb-web-region-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe); outline-offset: -1px; }
.dshcb-web-region-row[aria-current='page'] { background: var(--dsw-alias-interactive-bg-selected, #e8ecff); color: var(--dsw-alias-label-primary, #1b1b1f); font-weight: 500; }
/* The host defines no --dsw-alias-interactive-bg-selected token, so the light lavender fallback above was used in both themes. In dark mode the text is near-white, leaving it unreadable on that lavender. Match the official website's dark selected row instead: the neutral dark-gray pill sampled from it (#353638) with the theme's light primary label. */
body[data-ds-dark-theme] .dshcb-web-region-row[aria-current='page'] { background: #353638; color: var(--dsw-alias-label-primary, #f5f5f5); }
/* The single "more" control sits at the end of the list rather than in a toolbar
   strip below it: two stacked buttons read as duplicates, and the end of the
   list is where a reader looks. Scrolling into it also triggers the same request. */
.dshcb-web-region-more { appearance: none; display: block; flex: none; width: 100%; margin: 4px 0 0; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l1, #e4e4e8); border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-secondary, #55555e); font: inherit; font-size: 12px; text-align: center; cursor: pointer; }
.dshcb-web-region-note { flex: none; margin: 0 6px 6px; padding: 0; color: var(--dsw-alias-label-secondary, #55555e); font-size: 12px; line-height: 1.6; }
.dshcb-web-region-more:hover:enabled { background: var(--dsw-alias-interactive-bg-hover, #ececf0); color: var(--dsw-alias-label-primary, #1b1b1f); }
.dshcb-web-region-more:disabled { opacity: .5; cursor: default; }
.dshcb-web-region-more:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #4d6bfe); outline-offset: 1px; }
@media (max-width: 620px) {
  .dshcb-root { padding: 0 12px 12px; }
  .dshcb-header { gap: 8px; }
  .dshcb-web-controls { order: 1; flex-basis: 100%; }
  .dshcb-overlay { padding-inline: 12px; padding-bottom: 12px; }
  .dshcb-dialog { padding: 16px; border-radius: 14px; }
  .dshcb-dialog-actions .dshcb-button { white-space: normal; }
}
@media (prefers-reduced-motion: reduce) {
  .dshcb-button, .dshcb-input, .dshcb-textarea, .dshcb-select, .dshcb-mode-segment { transition: none; }
}
`
