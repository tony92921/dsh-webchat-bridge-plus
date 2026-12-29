<p align="center">
  <a href="./README.md"><img src="./assets/lang-zh.svg" alt="简体中文" height="30"></a>
  <a href="./README.en.md"><img src="./assets/lang-en.svg" alt="English" height="30"></a>
</p>

# dsh-webchat-bridge-plus

**Seamlessly switch between DeepSeek web chat and your workspace inside DeepSeek Harness. Import a conversation into work with one click.**

<p align="center">
  <a href="https://github.com/tony92921/dsh-webchat-bridge-plus/releases/latest">Download the latest version</a> ·
  <a href="#installation">Installation</a> ·
  <a href="./docs/COMPATIBILITY.md">Compatibility</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

> This is an independent community plugin validated against **DeepSeek Harness Desktop 0.4.0-rc.1**, with fallback paths kept for older hosts (0.2 / 0.3).

Actual UI: the chat area, the web conversation sidebar, and the "Convert to work" control.

<p align="center">
  <img src="./assets/screenshot-chat.png" alt="dsh-webchat-bridge-plus actual UI: chat area, web conversation list, and Convert to work button" width="100%">
</p>

Review the current web conversation before importing: pick a target workspace and mode, and drop individual messages you do not need.

<p align="center">
  <img src="./assets/screenshot-import-dialog.png" alt="Review current web conversation: target workspace, import mode, and message preview" width="720">
</p>

## From chat to work

Discuss an idea, analyze a problem, or plan a solution in DeepSeek web chat. Then import the current conversation into a workspace to continue working on the project.

| Feature | Experience |
| --- | --- |
| Chat / Work switch | A shared control at the top of the main area lets you return to the existing work session. |
| Embedded official web chat | Sign in, open existing conversations, and continue chatting within DSH. |
| Web history sidebar | Loaded website conversations appear below projects. Search titles, open a conversation, refresh, or load more. |
| One-click import | After reviewing the scope, selecting a workspace, and enabling quick transfer, later clicks import automatically. |
| Native history context | Questions, answers, and provenance are saved directly in a new work session. The input stays empty for your next task. |
| Deep-thinking content | After enabling **Capture deep-thinking content** in plugin settings, webpage capture briefly expands each assistant reply's thinking area, reads every fragment in order, then restores the original state. Imported work sessions show each fragment as a separate disclosure beside the final answer. Off by default. |
| Separate local archives | Archives appear below project conversations and support search, rename, export, and deletion. |
| Manual import | UTF-8 `.txt`, `.md`, plugin history JSON, and plugin archive JSON are supported. |

Web chat runs through the official website. Importing history creates a session and saves its context without submitting a task or calling a model. Subsequent work requests use normal DeepSeek Harness behavior. Installation does not require changes to the official desktop source, EXE, or app.asar.

## Installation

### From npm (recommended)

Launch official DSH once to initialize it, then fully quit it (including the tray process), and run:

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
& $dsh plugin --profile desktop add dsh-webchat-bridge-plus
```

Reopen DSH afterwards. Upgrading uses the same command with `dsh-webchat-bridge-plus@latest`.

The npm package ships its build output, so installing it needs no build approval and no extra toolchain.

### From a GitHub release

Download a package from the [latest release](https://github.com/tony92921/dsh-webchat-bridge-plus/releases/latest).

| Platform | File | Status |
| --- | --- | --- |
| Windows | `dsh-webchat-bridge-plus-1.3.0.tgz` | Work import was confirmed in earlier versions; the new web list still needs desktop validation. |
| macOS Apple Silicon / Intel | `dsh-webchat-bridge-plus-1.3.0-macos.zip` | Source adaptation and packaging are complete; not tested on a Mac. |

### Windows

Launch official DSH once to initialize it, then fully quit it, including the tray process. In PowerShell, use the CLI bundled with the desktop application:

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$package = Join-Path $env:USERPROFILE 'Downloads\dsh-webchat-bridge-plus-1.3.0.tgz'
& $dsh plugin --profile desktop add $package
```

Adjust paths for a custom installation or download location, then reopen DSH. The same `add` command updates the plugin. Use the desktop application's bundled CLI to manage the `desktop` profile.

### macOS

Launch official DSH once to initialize it, then fully quit with **⌘Q**. Extract the ZIP, open a terminal in the extracted directory, and run:

```sh
/bin/bash ./install.command
```

For an application installed elsewhere:

```sh
/bin/bash ./install.command --app "/your/path/DeepSeek Harness.app"
```

The installer uses the CLI inside the selected `.app`. No additional Node, Python, or Homebrew installation is needed. See the [macOS guide](./docs/MACOS.md) for details.

### Moving to another computer

The plugin is a portable package; copy it to another machine and install it there:

1. Copy `dsh-webchat-bridge-plus-1.3.0.tgz` to the target computer.
2. On the target, launch the official DSH once to initialize it, then quit completely (including the tray), and install with the same CLI:

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
& $dsh plugin --profile desktop add '<tgz path>\dsh-webchat-bridge-plus-1.3.0.tgz'
```

3. Reopen DSH and enter the chat panel.
4. **The login profile is not copied across machines** (credentials stay in the local profile only): sign in once in the target machine's panel (a few seconds), and the login persists across restarts afterwards.

The web carrier uses the native browser guest built into DSH Desktop (a real `<webview>`, the same channel as the built-in sidebar browser): no Playwright, no separate Edge/Chrome install required, and the tarball ships no production dependencies. The panel shows the real page (not a screencast), and Chinese IME input lands directly in the page's own input box. Verify registration with `dsh plugin --profile desktop list` after install.

## Usage

1. Select Chat above New Session (Work is on the left, Chat on the right).
2. Sign in on the embedded official website and expand its sidebar. DSH’s **Web conversations** section mirrors the loaded list automatically. Click a title to open it, search titles, or use **Load more from the webpage**. The **Use the DSH sidebar for web conversations** switch on the plugin detail page’s **Settings** tab is on by default; turning it off hides this web list from the DSH sidebar and keeps DSH’s own projects and work sessions there, while the website keeps its own sidebar. **Capture deep-thinking content** on the same tab is off by default; when enabled, capture clicks only recognized thinking-area headers, reads all fragments, and restores each area's original expanded or collapsed state.
3. Click **Turn into work**, review the captured text, select an existing workspace, and accept the scope and context notices.
4. Confirm to save the source and create a work session containing the imported history. Enter your next task directly; there is no need to send the history again.
5. Enable remembering the destination and one-click transfer to import with one click next time. **Review before converting** and **Transfer settings** remain available.

The Chat / Work control only navigates between surfaces. Your work session and input draft remain available when you return. Work history is not automatically uploaded to the website. Use **Import history** and **Manage archives** in the sidebar for manual imports and exports.

## Current scope

- **The DSH sidebar can show loaded titles and links, refreshing every three seconds.** Turn off **Use the DSH sidebar for web conversations** on the plugin detail page’s **Settings** tab to keep DSH’s own project/session sidebar and stop showing the web list there; the choice is stored in browser-local storage. Collapsed groups and unloaded entries may be missing; the count is the loaded count. List metadata is kept only for this run and message contents are saved only on explicit import or transfer. Sign-out, loading failure, or unsupported markup clears the list with a notice.

- **Capture covers the currently rendered branch and is marked partial.** Unrendered messages in long conversations, other branches, and attachment contents are not automatically retrieved. Review the preview when completeness matters.
- **Deep-thinking content is not captured by default.** With **Capture deep-thinking content** enabled, the reader only temporarily expands the webpage's thinking area, reads every `.ds-think-content` fragment in order, and restores the original state; with the switch off it clicks no page controls. If a thinking area is detected but the page structure cannot be handled, the review says so explicitly and never fabricates content. Thinking fragments are stored separately from final answers and imported into work sessions as independent disclosures; each assistant message holds at most 64 fragments.
- Capture supports a verified frontend build. Website changes, active generation, unsent drafts, or changing content stop the transfer with a notice.
- Complete the first sign-in on the official page. **The login is not saved by default**: tick **Save login** on the plugin detail page's **Settings** tab to start saving; unticking stops saving and clears the saved login immediately. Both directions apply at once, without waiting for a timer. Once enabled, the login is written into a local session snapshot (`~/.dsh/dsh-webchat-bridge-plus/session.json`, plus one `.bak` generation), so it survives DSH restarts. The shell mints a fresh guest partition (`dsh-sidebar-browser-<uuid>`) every run, so the login cannot rely on partition persistence. The snapshot covers the official site (`chat.deepseek.com`) only: capture queries that site, filters by domain, and strips HttpOnly cookies in all three places (capture, snapshot read-back, restore). The host binds the guest's `lease + partition` to the authenticated host session, and save / restore / clear must match that binding; on an old host that cannot verify the host session and partition ownership those operations are refused (web chat still works, only login persistence is off).
- The plugin does not read or copy login credentials into DSH sessions, model input, or exported files. Web chat mounts the shell's native browser guest (a real `<webview>`: real page rendering, Chinese IME works directly, no frame-stream/input-forwarding overlay). Normal workspace capabilities apply after you select and import into a work session.
- Local archives are not encrypted. Import does not estimate model context capacity or shorten the source automatically. Review long or sensitive histories before importing.
- Limits are 5 MiB for ordinary input, 64 MiB for a complete archive file, and 5,000 structured messages. Oversized input is rejected rather than silently truncated.

Full history synchronization and attachment contents remain future work. See the [contracts](./docs/CONTRACTS.md), [native history import design](./docs/NATIVE-HISTORY.md), and [roadmap](./docs/NEXT-STEPS.md). See [web history sidebar](./docs/WEB-HISTORY.md) for the list contract.

## Uninstall

Fully quit DSH, then on Windows:

```powershell
& $dsh plugin --profile desktop remove dsh-webchat-bridge-plus
```

On macOS, from the extracted package directory:

```sh
/bin/bash ./remove.command
```

Uninstalling does not automatically delete local archives or imported work sessions. Export archives first if you need a separate copy.

## Development

Use Node `^22.19.0 || >=24.0.0` and npm with the committed lockfile.

```sh
git clone https://github.com/tony92921/dsh-webchat-bridge-plus.git
cd dsh-webchat-bridge-plus
npm ci
npm run verify
npm run pack
python scripts/pack-macos.py
```

Source, tests, fixtures, and packaging scripts are kept in the repository. Dependencies, `lib/`, caches, and `dist/` build artifacts are excluded from Git; downloadable packages live in GitHub Releases.

The current release passes **32 test files / 506 tests**, type checking, lint, and builds. Some tests use synthetic DOM and service doubles; the 1.3.0 deep-thinking capture also received a mouse-driven live check in DSH Desktop on Windows (see [PAGE-CAPTURE](./docs/PAGE-CAPTURE.md) and [HANDOFF](./HANDOFF.md)), which does not replace macOS acceptance testing.

## License and credits

Code is licensed under [MIT](./LICENSE). The host and public plugin APIs come from [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). See [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES.md) for attribution.
