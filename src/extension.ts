import * as vscode from 'vscode';

// -----------------------------------------------------------------------------
// What this extension does
//
// It turns the status bar into an always-visible readout of what the notebook
// kernel is doing, so that — from anywhere in the notebook, with no scrolling —
// you can see at a glance which cell is running, how long it has been running,
// whether it has produced any output, and (loudly, in red) whether it failed.
//
// Detection note: VS Code has no stable "this cell is executing" event. The old
// `notebookCellExecutionState` proposal was removed and its successors are
// broken / restricted to allow-listed publishers. So we infer execution
// activity purely from the stable `workspace.onDidChangeNotebookDocument`
// event: a cell whose `outputs` change is actively running, and a cell whose
// `executionSummary` gains a `success` or `timing` value has finished.
// Everything below is built on those two stable signals.
//
// Consequence we accept: a cell that runs SILENTLY (emits no output until it
// finishes) may not register as "running" until it prints something or
// completes. Cells that print/plot as they go (typical analysis notebooks) are
// tracked live.
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

// The mime type Jupyter uses for an error / traceback output item. Its presence
// is a second, independent "this cell failed" signal alongside the execution
// summary's `success === false`.
const NOTEBOOK_ERROR_OUTPUT_MIME = 'application/vnd.code.notebook.error';

// How often, while a cell is running, we re-render the status bar so its elapsed
// timer ticks forward.
const ELAPSED_TIMER_REFRESH_INTERVAL_MS = 1000;

// A trailing output flush can arrive a few milliseconds AFTER the finish summary
// for the same cell. Any output change for a just-finished cell that lands
// within this window is treated as that trailing flush and ignored, so it does
// not resurrect the cell into a "running" state that never ends (its real
// finish already passed).
const TRAILING_OUTPUT_GRACE_MS = 750;

// Caps on the two halves of the cell label, so a long section header or a long
// last line cannot overflow the status bar. The full, untruncated text is always
// available in the hover tooltip.
const MAX_HEADER_LABEL_CHARS = 30;
const MAX_CODE_LINE_LABEL_CHARS = 45;

// -----------------------------------------------------------------------------
// Live execution state — the model the status bar renders
// -----------------------------------------------------------------------------

// Which phase of the execute lifecycle we are currently displaying.
type ExecutionPhase = 'idle' | 'running' | 'finished';
let currentExecutionPhase: ExecutionPhase = 'idle';

// The cell we are currently tracking: the one running (phase 'running') or the
// one that most recently finished (phase 'finished').
let trackedCell: vscode.NotebookCell | undefined;

// Wall-clock time at which we first saw the tracked cell become active. The
// stable API gives no start timestamp mid-run, so this is our own approximation
// and drives the live elapsed display.
let runStartTimestampMs = 0;

// Whether the tracked cell currently has any output at all (drives the small
// "has output" marker).
let trackedCellHasAnyOutput = false;

// Human label for the tracked cell, computed once when it becomes tracked:
//   - `trackedCellLabel` is the compact "<header> › <last line>" for the status bar
//   - `trackedCellHeader` / `trackedCellLastCodeLine` are the full, untruncated
//     halves, shown in the tooltip.
let trackedCellLabel: string | undefined;
let trackedCellHeader: string | undefined;
let trackedCellLastCodeLine: string | undefined;

// Result of the most recently finished cell, frozen for the 'finished' display.
let finishedCellSucceeded: boolean | undefined;
let finishedCellDurationMs: number | undefined;

// Timestamp of the most recent finish, used to recognise (and ignore) a trailing
// output flush for the cell that just finished.
let mostRecentFinishTimestampMs = 0;

// -----------------------------------------------------------------------------
// VS Code objects
// -----------------------------------------------------------------------------

// The always-visible status bar readout.
let executionStatusBarItem: vscode.StatusBarItem;

// Repeating timer that ticks the elapsed display while a cell runs. Undefined
// whenever nothing is running.
let elapsedTimerHandle: ReturnType<typeof setInterval> | undefined;

// Diagnostic log channel, populated only when `debugLogging` is enabled.
let diagnosticLog: vscode.OutputChannel;

// -----------------------------------------------------------------------------
// Activation
// -----------------------------------------------------------------------------

export function activate(context: vscode.ExtensionContext) {
	diagnosticLog = vscode.window.createOutputChannel('Notebook Execution Status');
	context.subscriptions.push(diagnosticLog);

	// Create the always-visible status bar readout. Clicking it jumps to the
	// tracked cell, so navigation is opt-in and never forced on you.
	executionStatusBarItem = vscode.window.createStatusBarItem(
		vscode.StatusBarAlignment.Right,
		100
	);
	executionStatusBarItem.name = 'Notebook Execution Status';
	executionStatusBarItem.command = 'followNotebookExecution.goToExecutingCell';
	context.subscriptions.push(executionStatusBarItem);

	// Command: reveal the tracked cell in its notebook editor.
	context.subscriptions.push(
		vscode.commands.registerCommand(
			'followNotebookExecution.goToExecutingCell',
			revealTrackedCell
		)
	);

	// The one execution signal we rely on (stable API): cell output and
	// executionSummary changes both flow through here.
	context.subscriptions.push(
		vscode.workspace.onDidChangeNotebookDocument(handleNotebookDocumentChange)
	);

	// Keep the status bar item visible only while at least one notebook is open,
	// and drop back to idle if the notebook we were tracking is closed.
	context.subscriptions.push(
		vscode.workspace.onDidOpenNotebookDocument(refreshStatusBarVisibility),
		vscode.workspace.onDidCloseNotebookDocument(handleNotebookClosed)
	);

	// Initial paint.
	refreshStatusBarVisibility();
	renderStatusBar();
}

export function deactivate() {
	// The status bar item and channel are disposed via context.subscriptions;
	// only the bare setInterval needs explicit cleanup.
	stopElapsedTimer();
}

// -----------------------------------------------------------------------------
// Execution detection
// -----------------------------------------------------------------------------

// Inspect a notebook-document change and advance our execution state machine.
function handleNotebookDocumentChange(event: vscode.NotebookDocumentChangeEvent) {
	for (const cellChange of event.cellChanges) {
		// Did this change touch outputs and/or the execution summary?
		const outputsChanged = cellChange.outputs !== undefined;
		const executionSummaryChanged = cellChange.executionSummary !== undefined;

		// Skip changes unrelated to execution (plain text edits, etc.).
		if (!outputsChanged && !executionSummaryChanged) {
			continue;
		}

		const summary = cellChange.executionSummary;

		// A summary that has gained a `success` or a `timing` value means the
		// cell has FINISHED — in the stable API neither exists mid-run.
		const cellHasFinished =
			summary !== undefined &&
			(summary.success !== undefined || summary.timing !== undefined);

		logChange(cellChange, outputsChanged, executionSummaryChanged, cellHasFinished);

		// Finish dominates: if the same event carries both a final output and the
		// finish summary, treat it as a finish.
		if (cellHasFinished) {
			handleCellFinished(cellChange.cell, summary);
		} else {
			handleCellActivity(cellChange.cell);
		}
	}
}

// A cell produced output (or a not-yet-finished summary change) — i.e. it is
// running right now.
function handleCellActivity(cell: vscode.NotebookCell) {
	// Ignore a trailing output flush from the cell that JUST finished: without
	// this guard that late output would resurrect the cell into a "running"
	// state that never ends. A genuine re-run instead CLEARS outputs first
	// (length 0), so it slips past this guard and is handled as a new run below.
	const isTrailingOutputOfJustFinishedCell =
		currentExecutionPhase === 'finished' &&
		cell === trackedCell &&
		cell.outputs.length > 0 &&
		Date.now() - mostRecentFinishTimestampMs < TRAILING_OUTPUT_GRACE_MS;
	if (isTrailingOutputOfJustFinishedCell) {
		// Still refresh the "has output" marker, but stay in the finished state.
		trackedCellHasAnyOutput = cell.outputs.length > 0;
		renderStatusBar();
		return;
	}

	// This is the start of a newly-running cell when it is a different cell than
	// we were tracking, or the same cell that had already finished (a re-run).
	const isNewlyRunningCell = cell !== trackedCell || currentExecutionPhase !== 'running';
	if (isNewlyRunningCell) {
		trackedCell = cell;
		describeTrackedCell(cell);
		currentExecutionPhase = 'running';
		runStartTimestampMs = Date.now();
		startElapsedTimer();
	}

	// Refresh whether the running cell has produced any output yet.
	trackedCellHasAnyOutput = cell.outputs.length > 0;
	renderStatusBar();
}

// A cell's execution summary reported completion — record pass/fail + duration.
function handleCellFinished(
	cell: vscode.NotebookCell,
	summary: vscode.NotebookCellExecutionSummary | undefined
) {
	// Determine pass/fail. Prefer the summary's explicit success flag; fall back
	// to the presence of an error output item if the flag is absent.
	const failedAccordingToSummary = summary?.success === false;
	const succeeded = !failedAccordingToSummary && !cellHasErrorOutput(cell);

	// Prefer the kernel's real measured duration (start/end timing) when present;
	// otherwise fall back to our own approximate elapsed.
	let durationMs: number;
	if (summary?.timing !== undefined) {
		durationMs = summary.timing.endTime - summary.timing.startTime;
	} else if (cell === trackedCell && runStartTimestampMs > 0) {
		durationMs = Date.now() - runStartTimestampMs;
	} else {
		durationMs = 0;
	}

	trackedCell = cell;
	describeTrackedCell(cell);
	currentExecutionPhase = 'finished';
	finishedCellSucceeded = succeeded;
	finishedCellDurationMs = durationMs;
	trackedCellHasAnyOutput = cell.outputs.length > 0;
	mostRecentFinishTimestampMs = Date.now();

	// Nothing is running now, so stop ticking the elapsed timer.
	stopElapsedTimer();
	renderStatusBar();
}

// Does this cell carry an error / traceback output item?
function cellHasErrorOutput(cell: vscode.NotebookCell): boolean {
	return cell.outputs.some(output =>
		output.items.some(item => item.mime === NOTEBOOK_ERROR_OUTPUT_MIME)
	);
}

// -----------------------------------------------------------------------------
// Elapsed timer
// -----------------------------------------------------------------------------

function startElapsedTimer() {
	// Only one timer at a time; re-rendering on each tick advances the elapsed
	// display while a cell runs.
	if (elapsedTimerHandle !== undefined) {
		return;
	}
	elapsedTimerHandle = setInterval(renderStatusBar, ELAPSED_TIMER_REFRESH_INTERVAL_MS);
}

function stopElapsedTimer() {
	if (elapsedTimerHandle !== undefined) {
		clearInterval(elapsedTimerHandle);
		elapsedTimerHandle = undefined;
	}
}

// -----------------------------------------------------------------------------
// Rendering
// -----------------------------------------------------------------------------

function renderStatusBar() {
	// If the cell we were tracking has been deleted underneath us, fall back to
	// idle cleanly before deciding what to draw.
	if (trackedCell !== undefined && safeCellIndex(trackedCell) === undefined) {
		resetToIdle();
	}

	const trackedCellIndex = safeCellIndex(trackedCell);

	// The "<header> › <last line>" label, falling back to the cell position if it
	// was never computed (e.g. an empty cell with no header above it).
	const cellLabel =
		trackedCellLabel ??
		(trackedCellIndex !== undefined ? `Cell ${trackedCellIndex + 1}` : 'Cell');

	if (currentExecutionPhase === 'running' && trackedCellIndex !== undefined) {
		// Live: spinner, label, ticking elapsed, output marker.
		const elapsedMs = Date.now() - runStartTimestampMs;
		const outputMarker = trackedCellHasAnyOutput ? ' $(output)' : '';
		executionStatusBarItem.text =
			`$(sync~spin) ${cellLabel} · ${formatDuration(elapsedMs)}${outputMarker}`;
		executionStatusBarItem.backgroundColor = undefined;
		executionStatusBarItem.tooltip = buildTooltip();
	} else if (currentExecutionPhase === 'finished' && trackedCellIndex !== undefined) {
		// Finished: freeze the final result until the next run starts.
		const durationText = formatDuration(finishedCellDurationMs ?? 0);
		if (finishedCellSucceeded) {
			const outputMarker = trackedCellHasAnyOutput ? ' $(output)' : '';
			executionStatusBarItem.text =
				`$(check) ${cellLabel} · ${durationText}${outputMarker}`;
			executionStatusBarItem.backgroundColor = undefined;
		} else {
			// Failure: turn the whole segment red and say so plainly.
			executionStatusBarItem.text =
				`$(error) ${cellLabel} failed · ${durationText}`;
			executionStatusBarItem.backgroundColor =
				new vscode.ThemeColor('statusBarItem.errorBackground');
		}
		executionStatusBarItem.tooltip = buildTooltip();
	} else {
		// Idle: nothing has run yet (or the tracked cell vanished).
		executionStatusBarItem.text = '$(book) Notebook idle';
		executionStatusBarItem.backgroundColor = undefined;
		executionStatusBarItem.tooltip = buildTooltip();
	}
}

// Build the hover tooltip describing the current state in more detail than the
// one-line status bar text can.
function buildTooltip(): string {
	const lines: string[] = [];

	const cellIndex = safeCellIndex(trackedCell);
	const cellPositionLabel = cellIndex !== undefined ? `cell ${cellIndex + 1}` : 'cell';

	if (currentExecutionPhase === 'running') {
		lines.push(`Running ${cellPositionLabel}`);
	} else if (currentExecutionPhase === 'finished') {
		lines.push(finishedCellSucceeded ? `Finished ${cellPositionLabel}` : `Failed: ${cellPositionLabel}`);
	} else {
		lines.push('No cell is currently executing.');
		return lines.join('\n');
	}

	// The full, untruncated label halves.
	if (trackedCellHeader !== undefined) {
		lines.push(`Section: ${trackedCellHeader}`);
	}
	if (trackedCellLastCodeLine !== undefined) {
		lines.push(`Last line: ${trackedCellLastCodeLine}`);
	}

	// Which notebook, and the kernel's execution count if it is known yet.
	if (trackedCell !== undefined) {
		lines.push(`Notebook: ${notebookDisplayName(trackedCell.notebook)}`);
		const executionOrder = trackedCell.executionSummary?.executionOrder;
		if (executionOrder !== undefined) {
			lines.push(`Execution count: [${executionOrder}]`);
		}
		lines.push(trackedCellHasAnyOutput ? 'Has output' : 'No output yet');
	}

	lines.push('Click to jump to the cell.');
	return lines.join('\n');
}

// -----------------------------------------------------------------------------
// Navigation
// -----------------------------------------------------------------------------

// Reveal the tracked cell in a notebook editor (opening one if necessary). Bound
// to the status bar click and the keybinding.
async function revealTrackedCell() {
	if (trackedCell === undefined || safeCellIndex(trackedCell) === undefined) {
		return;
	}

	const notebook = trackedCell.notebook;
	const cellRange = new vscode.NotebookRange(trackedCell.index, trackedCell.index + 1);

	// Prefer an already-visible editor for this notebook; otherwise open it.
	let editor = vscode.window.visibleNotebookEditors.find(
		candidate => candidate.notebook === notebook
	);
	if (editor === undefined) {
		editor = await vscode.window.showNotebookDocument(notebook);
	}
	editor.revealRange(cellRange, vscode.NotebookEditorRevealType.InCenter);
}

// -----------------------------------------------------------------------------
// Lifecycle / visibility helpers
// -----------------------------------------------------------------------------

// Show the readout only while at least one notebook is open.
function refreshStatusBarVisibility() {
	if (vscode.workspace.notebookDocuments.length > 0) {
		executionStatusBarItem.show();
	} else {
		executionStatusBarItem.hide();
	}
}

// When a notebook closes, drop back to idle if it was the one we were tracking.
function handleNotebookClosed(closedNotebook: vscode.NotebookDocument) {
	if (trackedCell !== undefined && trackedCell.notebook === closedNotebook) {
		resetToIdle();
		renderStatusBar();
	}
	refreshStatusBarVisibility();
}

// Clear all live state back to the idle baseline.
function resetToIdle() {
	currentExecutionPhase = 'idle';
	trackedCell = undefined;
	trackedCellLabel = undefined;
	trackedCellHeader = undefined;
	trackedCellLastCodeLine = undefined;
	finishedCellSucceeded = undefined;
	finishedCellDurationMs = undefined;
	trackedCellHasAnyOutput = false;
	stopElapsedTimer();
}

// -----------------------------------------------------------------------------
// Small utilities
// -----------------------------------------------------------------------------

// A cell removed from its notebook reports index -1; treat that as "gone".
function safeCellIndex(cell: vscode.NotebookCell | undefined): number | undefined {
	if (cell === undefined) {
		return undefined;
	}
	const index = cell.index;
	return index >= 0 ? index : undefined;
}

// Compute the tracked cell's label and its two full halves: the nearest Markdown
// header above the cell, and the cell's last non-blank line of code. Called once
// when a cell becomes tracked, so it is not recomputed on every elapsed tick.
function describeTrackedCell(cell: vscode.NotebookCell) {
	trackedCellHeader = nearestMarkdownHeaderAbove(cell);
	trackedCellLastCodeLine = lastNonBlankCodeLine(cell);

	// Join the two halves with "›", each truncated to fit the status bar.
	const labelParts: string[] = [];
	if (trackedCellHeader !== undefined) {
		labelParts.push(truncate(trackedCellHeader, MAX_HEADER_LABEL_CHARS));
	}
	if (trackedCellLastCodeLine !== undefined) {
		labelParts.push(truncate(trackedCellLastCodeLine, MAX_CODE_LINE_LABEL_CHARS));
	}

	// Fall back to the cell position only when neither half exists.
	trackedCellLabel =
		labelParts.length > 0
			? labelParts.join(' › ')
			: `Cell ${(safeCellIndex(cell) ?? 0) + 1}`;
}

// Walk upward from the cell and return the closest Markdown header above it (the
// section the cell belongs to), or undefined if there is none. Markdown cells
// without a header are skipped.
function nearestMarkdownHeaderAbove(cell: vscode.NotebookCell): string | undefined {
	const notebook = cell.notebook;
	for (let candidateIndex = cell.index - 1; candidateIndex >= 0; candidateIndex--) {
		const candidateCell = notebook.cellAt(candidateIndex);
		if (candidateCell.kind !== vscode.NotebookCellKind.Markup) {
			continue;
		}
		const header = lastMarkdownHeaderIn(candidateCell.document.getText());
		if (header !== undefined) {
			return header;
		}
	}
	return undefined;
}

// The last Markdown header line ("# ...") in a block of text, stripped of its
// leading "#"s and any trailing "#"s. Returns the LAST header in the block, since
// that is the one closest to the cell below. Undefined if there is no header.
function lastMarkdownHeaderIn(markdownText: string): string | undefined {
	let mostRecentHeader: string | undefined;
	for (const line of markdownText.split('\n')) {
		const headerMatch = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
		if (headerMatch) {
			mostRecentHeader = headerMatch[1].trim();
		}
	}
	return mostRecentHeader;
}

// The last non-blank line of a cell's source — a quick hint at what it does.
function lastNonBlankCodeLine(cell: vscode.NotebookCell): string | undefined {
	const sourceLines = cell.document.getText().split('\n');
	for (let lineIndex = sourceLines.length - 1; lineIndex >= 0; lineIndex--) {
		const trimmedLine = sourceLines[lineIndex].trim();
		if (trimmedLine.length > 0) {
			return trimmedLine;
		}
	}
	return undefined;
}

// Truncate text to a character budget, appending an ellipsis when it is cut.
function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	return text.slice(0, maxChars - 1).trimEnd() + '…';
}

// Last path segment of the notebook URI, e.g. "analysis.ipynb".
function notebookDisplayName(notebook: vscode.NotebookDocument): string {
	const pathSegments = notebook.uri.path.split('/');
	return pathSegments[pathSegments.length - 1] || notebook.uri.path;
}

// Format a millisecond duration as m:ss, or h:mm:ss once it passes an hour.
function formatDuration(durationMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	const paddedSeconds = String(seconds).padStart(2, '0');

	if (hours > 0) {
		const paddedMinutes = String(minutes).padStart(2, '0');
		return `${hours}:${paddedMinutes}:${paddedSeconds}`;
	}
	return `${minutes}:${paddedSeconds}`;
}

// Append one line per execution-related change, when debug logging is enabled.
// This is the instrument for tuning detection against real run-all behavior.
function logChange(
	cellChange: vscode.NotebookDocumentCellChange,
	outputsChanged: boolean,
	executionSummaryChanged: boolean,
	cellHasFinished: boolean
) {
	const loggingEnabled = vscode.workspace
		.getConfiguration('followNotebookExecution')
		.get<boolean>('debugLogging', false);
	if (!loggingEnabled) {
		return;
	}

	const summary = cellChange.executionSummary;
	const summaryDescription = summary
		? `order=${summary.executionOrder} success=${summary.success} timing=${summary.timing ? 'set' : 'none'}`
		: 'none';

	diagnosticLog.appendLine(
		`${new Date().toISOString()}  cell#${cellChange.cell.index}  ` +
		`outputsΔ=${outputsChanged}  summaryΔ=${executionSummaryChanged}  ` +
		`finished=${cellHasFinished}  phase=${currentExecutionPhase}  [${summaryDescription}]`
	);
}
