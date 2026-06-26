# Notebook Execution Status

A small personal VS Code extension that turns the **status bar** into an always-visible
readout of what the notebook kernel is doing — so you can tell, from anywhere in the
notebook and without scrolling, what is happening.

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

## How it detects the running cell

VS Code has **no stable event for "this cell is executing"** — the old
`notebookCellExecutionState` proposal was removed, and its successors are broken / restricted to
allow-listed publishers. So this extension uses only the **stable**
`workspace.onDidChangeNotebookDocument` event:

- a cell whose **outputs change** is treated as actively running;
- a cell whose **`executionSummary`** gains a `success` or `timing` value has **finished**
  (pass/fail comes from `success`, with an error-output item as a backup signal; the final
  duration comes from the summary's real `timing` when available).

Practical consequence: a cell that runs **silently** (no output until it finishes) may not
register as "running" until it prints something or completes. Notebooks that print/plot as they
go are tracked live, including through a run-all (the readout walks from cell to cell).

No proposed APIs, no launch flags, no `argv.json` — it's an ordinary extension.

## Build

```bash
cd /home/cmdavis4/projects/vscode_extensions/follow_notebook_execution
npm install
npm run compile        # or: npm run watch
```

## Run it — two options

### Option A: Extension Development Host (quick iteration)

Open this folder in VS Code and press <kbd>F5</kbd>. A `[Extension Development Host]` window
opens; open a notebook there and run cells — the status bar item appears at bottom-right.

### Option B: Install the VSIX (use it day to day)

```bash
npm run package                                              # builds the .vsix
code --install-extension follow-notebook-execution-0.1.0.vsix
```

Reload VS Code and it's active — nothing else to configure.

## Tuning / diagnostics

If detection misbehaves, turn on **Settings → `followNotebookExecution.debugLogging`** and watch
the **"Notebook Execution Status"** output channel. It logs every execution-related cell change
(`outputsΔ`, `summaryΔ`, `finished`, the current phase, and the `executionSummary` contents) so
the heuristic can be tuned against the real event sequence.

## Known limitations

- **Silent cells** (no output until completion) aren't shown as "running" until they finish —
  a fundamental limit of the stable API, not a bug here.
- **Elapsed time** is wall-clock from when activity was first detected (the stable API exposes no
  start timestamp mid-run); the *final* duration uses the kernel's real measured timing.
- **Queued/pending** cells aren't enumerated — VS Code doesn't expose that to extensions.
- With several notebooks running at once, the readout tracks **the most recent activity** across
  all of them.
