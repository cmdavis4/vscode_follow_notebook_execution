# Notebook Execution Status

A small personal VS Code extension that shows what the notebook kernel is doing — from
anywhere in the notebook, without scrolling — via two surfaces fed by one detection engine:

1. an always-visible **status bar** readout (bottom-right), and
2. an **Activity Bar panel** with the running cell, a live output preview, the full run
   history, and inline failure tracebacks.

## Architecture

The code is split so it's easy to extend:

- `src/executionTracker.ts` — the **engine**: the only place that watches notebook events and
  decides what's running / finished / failed. It exposes a serialisable `ExecutionStateSnapshot`
  and fires `onDidChangeState` / `onEpisodeFailure` / `onEpisodeCompletion`.
- `src/statusBarView.ts` and `src/panelView.ts` — thin **views** that subscribe to the engine and
  render. They hold no detection logic.
- `media/` — the panel's webview (`main.js` / `main.css`). All rendering is here; the extension
  just posts snapshots and handles "jump to cell" / "fetch image" messages.
- `src/extension.ts` — **wiring** only: creates the engine, attaches the views, turns engine
  events into notifications.

To add a new view, subscribe to the engine and render its snapshot — nothing else has to change.

## Status bar

The status bar item (bottom-right) shows:

| State | Looks like | Meaning |
|-------|------------|---------|
| Running | `$(sync~spin) Cell 6 · 0:42 $(output)` | Cell 6 is executing, 42s so far, and it has produced output |
| Succeeded | `$(check) Cell 6 · 1:23` | Cell 6 finished in 1m23s (frozen until the next run) |
| **Failed** | `$(error) Cell 6 failed · 1:23` on a **red** background | Cell 6 raised — hard to miss |
| Idle | `$(book) Notebook idle` | Nothing is running |

- **Cell 6** is the cell's position in the notebook (1-based), so clicking jumps you to a
  known place. The kernel's `In[N]` execution count is shown in the hover tooltip once known.
- The elapsed time **ticks live** every second while a cell runs.
- The `$(output)` marker appears when the running/finished cell has any output.
- **Click the item** (or run **"Notebook Execution Status: Go to Executing Cell"**, or press
  <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd> while a notebook is focused) to scroll the tracked
  cell into view. Navigation is **opt-in** — the extension never moves your viewport on its own.

The last result stays on screen after a run finishes, so a glance also tells you the most
recent thing the notebook did. A failure stays **red** until the next execution starts.

## Panel (Activity Bar)

Click the pulse icon in the Activity Bar to open the **Notebook Execution** panel. It shows more
than the status bar can:

- **Live status** — the running cell's label, a ticking elapsed time, and its position / `In[N]`.
  The label's section breadcrumb shows up to `headerHierarchyDepth` enclosing Markdown headers,
  and a **code sample** (first `cellCodeSampleHeadLines` lines · `…` · last `cellCodeSampleTailLines`
  lines) shows what the cell contains.
- **Output preview** — the tail of the current/most-recent cell's text output, and its latest plot.
  Thumbnails at or below `panelAutoThumbnailMaxKB` (default 250 KB) render automatically; larger
  plots show a *Show thumbnail (size)* button so the panel stays light. (In older history entries,
  images always load on click when you expand them.)
- **Failure banner** — when a cell fails, the exception and full (colour-stripped) **traceback**
  render right in the panel, with a *Go to cell* button.
- **Run history** — every finished cell, newest first, with a ✓/✗ icon and duration. **Click** a
  row to expand its output/traceback; **double-click** (or *Go to cell*) to jump to it.

The webview computes the live elapsed time itself, so the extension doesn't post once per second.

## How it detects the running cell

VS Code has **no stable event for "this cell is executing"** — the old
`notebookCellExecutionState` proposal was removed, and its successors are broken / restricted to
allow-listed publishers. So this extension uses only the **stable**
`workspace.onDidChangeNotebookDocument` event:

- a cell whose **outputs change** is treated as actively running;
- a cell whose **`executionSummary`** gains a `success` or `timing` value has **finished**
  (the final duration comes from the summary's real `timing` when available).

**Failure detection is order-independent.** Deciding pass/fail at the single "finished" event is
racy: that event can arrive *before* the error output is attached (a failure misread as success),
and the kernel can emit it more than once (duplicate toasts). Instead the engine treats failure as
a monotonic property of the current execution — an error output **or** `success === false`,
re-checked on every change — and fires **at most one** failure event per run episode. A late error
output retroactively upgrades the history entry and still fires exactly one alert.

Practical consequence: a cell that runs **silently** (no output until it finishes) may not
register as "running" until it prints something or completes. Notebooks that print/plot as they
go are tracked live, including through a run-all (the readout walks from cell to cell).

No proposed APIs, no launch flags, no `argv.json` — it's an ordinary extension.

## Notifications

Beyond the always-on status bar, the extension pops a notification when a **run episode**
ends — under one unifying rule:

> Notify when an episode ends, if it **either failed** or **ran longer than a threshold**.

- **Failures** → an error toast with the exception (`Cell 14 failed — NameError: name 'x' …`).
  Always shown, regardless of duration.
- **Completions** → an info toast (`Run finished — 12 cells · 3:45`, or `Cell 14 finished · 1:23`
  for a single cell) **only if** the run took longer than `notificationThresholdSeconds`. Short
  interactive cells stay silent.

An "episode" is one contiguous burst of executions, so this covers **run-all, run-below,
run-above, and run-section** (from the outline) as well as a single long cell — without the
extension needing to know which command you used (VS Code doesn't expose that). The episode ends
when the kernel goes idle for ~2s.

**Auto-dismiss vs. sticky.** Each toast auto-dismisses after its own configurable duration
(`completionNotificationDismissSeconds` / `failureNotificationDismissSeconds`, both `8`s by
default). Set a duration to **0** to make that toast *sticky* — it stays until you dismiss it and
gains a **Go to cell** button. Auto-dismissing toasts have no button (VS Code's timed notifications
can't carry one), but the **status bar stays click-to-jump** and keeps the last result (red on
failure), so navigation and the failure cue are never lost.

Optional **desktop notifications** (`followNotebookExecution.desktopNotifications`, off by
default) also fire an OS-level alert via `notify-send`, so you're notified when VS Code isn't the
focused window.

> ⚠️ Desktop notifications shell out to `notify-send` on the **machine running the extension
> host**. They require `libnotify` (`sudo apt install libnotify-bin` on Debian/Ubuntu), and in
> **Remote-SSH / WSL / devcontainer** setups they run on the *remote*, not your local desktop —
> so they won't appear on your screen. The in-editor toasts work in every setup; prefer them
> there.

### Settings

| Setting | Default | Effect |
|---------|---------|--------|
| `followNotebookExecution.notifyOnFailure` | `true` | Error toast when a cell fails |
| `followNotebookExecution.notifyOnCompletion` | `true` | Info toast when a long-enough run finishes |
| `followNotebookExecution.notificationThresholdSeconds` | `30` | Min run duration before a completion toast (failures ignore this) |
| `followNotebookExecution.completionNotificationDismissSeconds` | `8` | Auto-dismiss time for completion toasts; `0` = sticky (with a button) |
| `followNotebookExecution.failureNotificationDismissSeconds` | `8` | Auto-dismiss time for failure toasts; `0` = sticky (with a button) |
| `followNotebookExecution.desktopNotifications` | `false` | Also fire an OS notification via `notify-send` (Linux) |
| `followNotebookExecution.panelAutoThumbnailMaxKB` | `250` | Panel images at/under this size auto-render; larger ones become a "Show thumbnail" button (`0` = always click) |
| `followNotebookExecution.headerHierarchyDepth` | `1` | Levels of the enclosing Markdown header hierarchy to show in a cell's label (`1` = nearest only) |
| `followNotebookExecution.cellCodeSampleHeadLines` | `3` | Lines from the top of the cell in the panel's code sample (`0`+`0` hides it) |
| `followNotebookExecution.cellCodeSampleTailLines` | `2` | Lines from the bottom of the cell in the panel's code sample |
| `followNotebookExecution.debugLogging` | `false` | Log execution-change events to the output channel for diagnosis |

## Build

```bash
cd /home/cmdavis4/projects/vscode_extensions/follow_notebook_execution
npm install
npm run compile        # or: npm run watch
```

## Run it — two options

### Option A: Extension Development Host (quick iteration)

Open this folder in VS Code and press <kbd>F5</kbd>. A `[Extension Development Host]` window
opens; open a notebook there and run cells — the status bar item appears at bottom-right, and the
panel is behind the pulse icon in the Activity Bar.

### Option B: Install the VSIX (use it day to day)

```bash
npm run package                                              # builds the .vsix
code --install-extension follow-notebook-execution-0.4.0.vsix
```

Reload VS Code and it's active — nothing else to configure.

## Known limitations

- **Silent cells** (no output until completion) aren't shown as "running" until they finish —
  a fundamental limit of the stable API, not a bug here.
- **Elapsed time** is wall-clock from when activity was first detected (the stable API exposes no
  start timestamp mid-run); the *final* duration uses the kernel's real measured timing.
- **Queued/pending** cells aren't enumerated — VS Code doesn't expose that to extensions.
- With several notebooks running at once, the readout tracks **the most recent activity** across
  all of them.
- **Run episodes** are inferred from the execution stream (no queue visibility), so a run-all made
  entirely of *silent first-run* cells can split into more than one completion notification.
  Notebooks that print/plot as they go produce a single notification per run.
- **Desktop notifications** run on the extension-host machine; in remote setups they won't reach a
  local desktop (see Notifications above).
