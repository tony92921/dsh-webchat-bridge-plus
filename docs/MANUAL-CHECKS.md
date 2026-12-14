# Desktop acceptance checklist

Current version **1.0.0**, target Desktop **0.2.0-rc.2**. Automated checks passed 192 tests across 19 files, types, lint and builds on 2026-10-09. These are synthetic, not live Desktop acceptance.

Earlier Windows native import has user confirmation. The individual checks below are **not executed in this release task**; record platform, host/plugin version and observed results when executing them.

## Native browser guest (webview panel)

- G0 (post-restart pre-check): from the plugin source, run `node scripts/probe-architecture.mjs`. Expect `VERDICT: NEW` — the shipped host half only serves the login snapshot (`POST /session/restore` answers 400 JSON for a missing partition and 200 JSON for a valid `dsh-sidebar-browser-…` partition), while the retired engine routes (`GET /state`, `POST /evaluate`) answer 401/404. An older build answers 200 JSON on `/state`.
- G1: The chat panel shows the **real rendered page**, not a frame stream: crisp text, no JPEG artifacts; the webview element is approved by the shell (`will-attach-webview`) and positioned over the panel host, and the loading note disappears once the page commits.
- G2: **Chinese IME works directly in the panel input box**: compose pinyin, candidates and confirm; the page receives the committed characters (no overlay, no key forwarding).
- G3: Log in once, then fully quit and restart DSH. The login survives via the guest session snapshot (`~/.dsh/dsh-webchat-bridge-plus/session.json`); no re-login prompt, the guest lands logged in. The host half runs without Electron access, so HttpOnly cookie restore is best-effort; site storage and the page's own cookie string must still carry the login.
- G4: Switch Chat/Work back and forth; the guest hides on unmount and re-shows instantly on remount (same webview, session alive, no reload).
- G5: Click "转为工作"/capture while the guest is on the official page; capture and history reads run through the guest element's `executeJavaScript` and validate before archive creation.
- G6: Sign-in page (`/sign_in`) renders inside the guest and the sign-in note stays readable above the page; completing login navigates back to the chat page and `needsLogin` clears.
- G7: Reload button and opening a web-history link work; blocked navigation (guest drifts off-origin) bounces back with `WEB_NAVIGATION_BLOCKED`, then self-heals.
- G8: Force an attach failure (e.g. deny the lease) and confirm the panel shows an error within 15s instead of staying on the loading note forever.

## Web history

- W1: Sign in on the embedded official page, expand its sidebar; loaded titles appear below DSH project sessions and separately from local archives.
- W2: Click a title while in Chat and while in Work; the correct existing webpage conversation opens without a sent message or work import.
- W3: Search loaded titles; show additional loaded rows, then use load-more for server-side pagination. Verify no full-history count is claimed.
- W4: Rename/delete a conversation in the webpage; wait for refresh and verify the DSH list follows the displayed website.
- W5: Sign out, change account and sign back in. Titles clear during login/navigation/loading and come from the current displayed list afterward.
- W6: Collapse webpage sidebar/pinned groups or enter multi-select. Verify explicit guidance/unsupported state; no guessed URLs.
- W7: Disconnect network or use an unsupported frontend build; errors appear without stale writable links or leaked raw errors.
- W8: Repeated Chat/Work navigation, reload and plugin disable release subscriptions/timers/leases, preserve work draft and never restore another mount's stale result.

## Native import and archives

- N1: Short multi-turn conversation with fenced code survives preview/archive/native import. The native composer stays empty and import creates no model request.
- N2: New work task can use imported quoted history. Reopen the native session after restarting and confirm persistence.
- N3: Long/virtualized conversation clearly says partial; compare captured count/range instead of assuming all messages were read.
- N4: Missing workspace, list timeout and interrupted save show a safe stage; repeated same request does not duplicate the session.
- N5: Manual text/Markdown/plugin JSON, UTF-8 validation, file size gates, edited title, cancel, duplicate imports, export/reimport, rename and delete behave as documented.

## Layout and platforms

- L1: Chat/Work control stays in the same position on hero and existing work pages; sidebar wide/rail, search and local-archive details remain usable.
- L2: Light/dark theme, English/Chinese, keyboard focus/Escape/Tab, narrow windows and long titles.
- M1: Install/update/list/remove using the selected official Mac .app CLI; same tarball digest, no app-signature modifications.
- M2: Mac window/fullscreen safe inset, traffic lights, Apple Silicon and Intel hosts, process quit/reopen.
- U1: Disable/uninstall removes plugin UI and listeners while existing source archives/native sessions remain independently recoverable.
