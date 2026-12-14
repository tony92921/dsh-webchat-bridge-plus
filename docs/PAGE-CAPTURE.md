# Rendered webpage capture

Click **Transfer to work** while an embedded conversation is open and has finished generating. Clear or save any unsent/edited draft first. Review the capture, select a workspace and confirm. Quick mode uses a previously accepted scope and destination policy.

## Scope

The reader walks the virtual list top→bottom once so every message renders at least once. The envelope still remains **partial**: the website offers no total count, so scrolling is best-effort — never a server-confirmed full history. Only the branch currently rendered is read. Other branches, hidden reasoning, references and attachment files are not retrieved. Assistant Markdown is reconstructed from rendered DOM, so formatting may differ. Unsupported code structure fails explicitly.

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

Execution runs the fixed reader inside the managed guest's real DOM. Since the native-guest rewrite the guest is a shell-issued `<webview>` and the reader is executed through the plugin host's `/api/dsh-webchat-bridge-plus/evaluate` route (`webContents.executeJavaScript`), not a Playwright browser; the panel shows the real page and the reader only sets the guest list's `scrollTop` to load the virtual window and reads DOM: no clicks or submissions, no storage, cookies, internal stores or private API. Guest output is revalidated before archive creation.

Native import saves the captured range as quoted history context and keeps the input empty. It does not send another message or invoke a model. See [native history](NATIVE-HISTORY.md). Website conversation-list links have a separate [sidebar contract](WEB-HISTORY.md).
