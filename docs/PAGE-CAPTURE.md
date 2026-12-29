# Rendered webpage capture

Click **Transfer to work** while an embedded conversation is open and has finished generating. Clear or save any unsent/edited draft first. Review the capture, select a workspace and confirm. Quick mode uses a previously accepted scope and destination policy.

## Scope

The reader walks the virtual list top→bottom once so every message renders at least once. The envelope still remains **partial**: the website offers no total count, so scrolling is best-effort — never a server-confirmed full history. Only the branch currently rendered is read. Other branches, reference details and attachment files are not retrieved. Deep-thinking content is retrieved only when the reader opts in (next section); internal reasoning the page does not render cannot be obtained. Assistant Markdown is reconstructed from rendered DOM, so formatting may differ. Unsupported code structure fails explicitly.

## Deep-thinking content (opt-in)

The plugin detail page's **设置 / Settings** tab has a third checkbox, **采集深度思考内容 / Capture deep-thinking content**, default **off**. Its browser-local key is `dsh-webchat-bridge-plus.capture-reasoning.v1`. A failed storage write still applies the choice for this run and shows `PLUGIN_SETTINGS_UNAVAILABLE`.

- **Off:** the reader neither scans for nor clicks thinking controls; it reads only `.ds-assistant-message-main-content`. The capture records `reasoning.status: 'disabled'` with zero counts.
- **On:** for each assistant row the reader detects the collapsible thinking area, expands it only if it is collapsed, waits (bounded) for its `.ds-think-content` fragments, reads each fragment in document order with the same Markdown reconstruction used for answers, and then clicks the header again to restore the collapsed state. The restore runs from `finally`, so cancellation/read failure also restores. A row already expanded is read without clicking and left open; its fragments are never toggled.
- **Click scope:** only the recognized thinking header is clicked. Recognition uses the measured build hook (`._245c867` with the rendered thinking title) plus a structural/clickable-ancestor fallback for future builds; a title found without a recognized header is reported as `unsupported` and nothing is guessed or clicked. The answer body is excluded from title scanning. No send, delete, link or other page control is activated.
- **Report:** each capture stores `reasoning: { status, messages, steps }` where status is `captured | partial | none | unsupported | disabled` and counts describe the page walk before any preview removal. `partial` means some thinking areas were readable and others were not; `unsupported` means thinking was detected but none could be read. The report is part of the canonical capture JSON and snapshot `source.capture.reasoning`.
- **Ordering and storage:** an assistant message carries optional `reasoningSteps: string[]` in page order, separate from `content` (the final answer). Input uses the current web-capture schema 2 and snapshot **v3**; older v2 snapshot documents remain readable. Each step is a non-empty string, at most 64 per message; total capture bytes still obey the 5 MiB input limit. `reasoning` is included in the capture fingerprint and export/import consistency checks.
- **Native import:** each thinking fragment becomes its own `{ type: 'reasoning', text }` block inside the same native `assistant/message`, in order, followed by the final `{ type: 'text', text }` block. DSH therefore renders each fragment as a separate disclosure alongside the answer.
- **Limits:** detection is tied to the official renderer verified against `main.6fca03582d.js`; website changes can make the report `unsupported`. Capture still requires a completed response, no draft and no mid-capture change. The automatic expand/collapse is not a general guarantee for pages outside the supported official origin.

An image is recorded as a link to the page's own URL for it, not as a bare placeholder:

```
[图片: image.png](<https://files.deepseeksvc.com/api/file?file_id=…&state=…>)
```

Reading the `src` attribute is the same operation as recording an `<a href>`, and the reader makes no request: no picture bytes are fetched, no account session is used, and nothing is stored that the page had not already rendered. Only an absolute `http(s)` URL is kept — a `blob:` URL dies with the tab and a `data:` URL would inline the entire picture into the message text, which is exactly the context bloat this avoids. The link points at the account's own file service, so it can expire or stop resolving later; the archive records where the picture was, not the picture. Measured on a live conversation, the page serves such a picture as `image/webp` under a self-authorizing `state` token, so a reader *could* fetch it with `credentials: 'omit'` — that was deliberately not done, because the bytes would then sit in every work session that quotes the archive. Uploaded files remain name-plus-size only: their card carries no URL in the DOM, so there is nothing to record without clicking the page.

A row the virtual list has mounted but not hydrated (measured live: an empty 240×60 shimmer placeholder inside the message wrapper) is a transient render state, not a structural anomaly. It is skipped while the walk continues and recorded as `[内容未渲染]` only if no later step ever reads it, so one message the page itself never renders cannot make the whole conversation unexportable, and cannot silently disappear from it either. The same reasoning applies to `unsupported` (a `.md-code-block` with no `<pre>` yet, a katex node with no tex source): the flag is judged on the most recent pass instead of poisoning the walk from the first step that saw a half-built node.

The injected reader holds the cancel flag in `globalThis` so a cancel stops the walk mid-flight. A cancel does not stop it synchronously — it is checked at the next step — so the next capture waits (bounded) for the previous reader to clear its flag before it starts scrolling. Without that wait the two walks fight over one virtual list and it reports a stale, half-built window as unsupported.

Lists are converted by container, not by item: `<ul>` becomes `- ` bullets, `<ol>` becomes `1. 2. 3.` numbering (`start` and per-item `value` are honored), and a nested list is indented two spaces per level under its parent item. Items stay on consecutive lines with no blank line between them, so re-rendering keeps a tight list tight. Earlier builds emitted every `<li>` as `- ` regardless of its parent and dropped nesting indentation, which silently turned captured numbered procedures into unordered bullets.

Tables become Markdown pipe tables with a header row and a separator row, so the header/body split and column boundaries survive. The header comes from `<thead>` or a leading all-`<th>` row; a table with neither is emitted under a synthesized empty header rather than promoting a data row (which would duplicate it). `colspan` widens a row with empty cells so later cells keep their column, ragged rows are padded, declared `align`/`text-align` becomes `:---`/`:---:`/`---:`, and a literal `|` inside a cell is escaped so it cannot invent a column. Earlier builds emitted cells as `text<TAB>` inside a bare newline wrapper, which dropped the header and column structure entirely and read back as one run-on line.

Two bounded reads, separated by 800 ms, check for content/navigation changes. Only the first walks the list; the second is a static read of the window that is already rendered, and it must be a consistent subset of the first (`desktop-web-carrier` compares by message id). A second full top→bottom walk was invisible in intent but very visible to the reader — it is what "the list scrolls twice" was. A 600-second deadline (the scrolled walk is the slow part) and caller cancellation stop stale captures. Generating/loader controls and drafts are checked on both reads. This does not establish remote history completeness.

## Official render-code basis

Inspected public frontend: `https://fe-static.deepseek.com/chat/static/main.6fca03582d.js` (2026-10-01), SHA256 `c1a25cbb78e344205463cf54d673c1e0f01db007697b92d84fb8131c6feab7de`.

| Element | Reader |
| --- | --- |
| Shared message row | .ds-message |
| User / assistant outer row | ._9663006 / ._4f9bf79 |
| User full text | .ds-collapsible-text > div > span |
| Assistant answer | .ds-assistant-message-main-content |
| Code | .md-code-block pre; label from .md-code-block-banner first cell (not .md-code-block-infostring — absent in this build) |
| Virtual item key | data-virtual-list-item-key |
| Submit / stop control | ._52c986b, known path / spin marker |
| Response loader | .b4e4476b |
| Thinking header / collapsed state | ._245c867 / additional ._34a54ec (collapsed) |
| Thinking fragments | .ds-think-content (one per THINK fragment, document order) |

Execution runs the fixed reader inside the managed guest's real DOM. Since the native-guest rewrite the guest is a shell-issued `<webview>` and the reader is executed through the plugin host's `/api/dsh-webchat-bridge-plus/evaluate` route (`webContents.executeJavaScript`), not a Playwright browser; the panel shows the real page and the reader only sets the guest list's `scrollTop` to load the virtual window and reads DOM. With deep-thinking capture off it performs no clicks at all; with it on, it clicks only the recognized thinking header to expand and restore. No submissions, storage, cookies, internal stores or private API are used. Guest output is revalidated before archive creation.

Live mouse validation (2026-12-29, DSH Desktop with v1.3.0): setting off by default and then on in the plugin detail page; capture of a real conversation returned 12 thinking fragments from 9 assistant replies; the review showed fragments separately and the imported work session showed four independent thinking rows for the first assistant reply. With the switch off a second capture showed the off notice and no thinking fragments in preview. This is one observed conversation on the verified frontend build, not a promise for every site change.

Native import saves the captured range as quoted history context and keeps the input empty. It does not send another message or invoke a model. See [native history](NATIVE-HISTORY.md). Website conversation-list links have a separate [sidebar contract](WEB-HISTORY.md).
