import * as vscode from 'vscode';
import {
	ExecutionPhase,
	ExecutionStateSnapshot,
	FinishedCellSnapshot,
	RunningCellSnapshot,
} from './types';

// -----------------------------------------------------------------------------
// Notebook execution tracker (the detection engine)
//
// VS Code exposes no stable "this cell is executing" event, so we infer activity
// from the stable `workspace.onDidChangeNotebookDocument` event: a cell whose
// `outputs` change is running, and a cell whose `executionSummary` gains a
// `success` or `timing` value has finished.
//
// Failure detection is deliberately ORDER-INDEPENDENT. Earlier versions decided
// pass/fail at the single "finished" event, which is racy: the finish event can
// arrive before the error output is attached (→ a failure misread as success),
// and the kernel can emit the finish more than once (→ duplicate failure toasts).
// Instead we treat failure as a monotonic property of the current execution — an
// error output OR `success === false`, re-checked on every relevant change — and
// fire at most ONE failure event per run episode.
// -----------------------------------------------------------------------------

const NOTEBOOK_ERROR_OUTPUT_MIME = 'application/vnd.code.notebook.error';
const STDOUT_MIME = 'application/vnd.code.notebook.stdout';
const STDERR_MIME = 'application/vnd.code.notebook.stderr';
const PLAIN_TEXT_MIME = 'text/plain';

// A trailing output flush can arrive just after a cell finishes; ignore output
// for a just-finished cell within this window so it does not look like a re-run.
const TRAILING_OUTPUT_GRACE_MS = 750;

// After the last cell of a run finishes, wait this long for another to start
// before declaring the run episode over.
const EPISODE_END_DEBOUNCE_MS = 2000;

const MAX_HEADER_LABEL_CHARS = 30;
const MAX_CODE_LINE_LABEL_CHARS = 45;
const MAX_ERROR_MESSAGE_CHARS = 140;
const MAX_OUTPUT_TAIL_LINES = 12;
const MAX_HISTORY_ENTRIES = 100;

// Emitted once per episode that ends with a failure.
export interface EpisodeFailureEvent {
	cell: vscode.NotebookCell;
	errorSummary: string;
}

// Emitted once per episode that ends cleanly (the consumer applies its own
// duration threshold before deciding whether to notify).
export interface EpisodeCompletionEvent {
	lastCell: vscode.NotebookCell;
	cellCount: number;
	durationMs: number;
}

// The live record of the cell we are currently tracking (running or just done).
interface CurrentExecution {
	cell: vscode.NotebookCell;
	executionId: string;
	startTimestampMs: number;
	finished: boolean;
	failed: boolean;
	header?: string;
	lastCodeLine?: string;
	label: string;
	// The history entry created when this execution finished (so a late error can
	// upgrade it in place).
	historyRecord?: FinishedCellSnapshot;
}

export class NotebookExecutionTracker implements vscode.Disposable {
	// ---- Public events ----
	private readonly stateChangedEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeState = this.stateChangedEmitter.event;

	private readonly episodeFailureEmitter = new vscode.EventEmitter<EpisodeFailureEvent>();
	readonly onEpisodeFailure = this.episodeFailureEmitter.event;

	private readonly episodeCompletionEmitter = new vscode.EventEmitter<EpisodeCompletionEvent>();
	readonly onEpisodeCompletion = this.episodeCompletionEmitter.event;

	// ---- State ----
	private phase: ExecutionPhase = 'idle';
	private currentExecution: CurrentExecution | undefined;
	private mostRecentFinishTimestampMs = 0;
	private readonly history: FinishedCellSnapshot[] = [];

	// Full image data URIs, kept out of the snapshot (they are large) and served
	// to the webview on demand, keyed by executionId.
	private readonly imageByExecutionId = new Map<string, string>();

	// ---- Episode state (drives completion / failure notifications) ----
	private episodeActive = false;
	private episodeStartTimestampMs = 0;
	private episodeLastFinishTimestampMs = 0;
	private episodeCompletedCellCount = 0;
	private episodeFailureNotified = false;
	private episodeEndDebounceHandle: ReturnType<typeof setTimeout> | undefined;

	private executionCounter = 0;
	private readonly disposables: vscode.Disposable[] = [];

	constructor() {
		this.disposables.push(
			vscode.workspace.onDidChangeNotebookDocument(event => this.handleNotebookChange(event)),
			vscode.workspace.onDidCloseNotebookDocument(notebook => this.handleNotebookClosed(notebook))
		);
	}

	dispose() {
		this.clearEpisodeDebounce();
		vscode.Disposable.from(...this.disposables).dispose();
		this.stateChangedEmitter.dispose();
		this.episodeFailureEmitter.dispose();
		this.episodeCompletionEmitter.dispose();
	}

	// -------------------------------------------------------------------------
	// Snapshot building (what views render)
	// -------------------------------------------------------------------------

	getSnapshot(): ExecutionStateSnapshot {
		const trackedNotebook = this.currentExecution?.cell.notebook;
		return {
			phase: this.phase,
			notebookName: trackedNotebook ? notebookDisplayName(trackedNotebook) : undefined,
			running: this.phase === 'running' ? this.buildRunningSnapshot() : undefined,
			history: this.history.slice(0, MAX_HISTORY_ENTRIES),
		};
	}

	// The full image data URI for a finished execution (or the live running cell),
	// fetched lazily so snapshots stay small. Returns undefined if there is none.
	getImageForExecution(executionId: string): string | undefined {
		if (this.currentExecution && this.currentExecution.executionId === executionId) {
			return extractLatestImageDataUri(this.currentExecution.cell);
		}
		return this.imageByExecutionId.get(executionId);
	}

	private buildRunningSnapshot(): RunningCellSnapshot | undefined {
		const execution = this.currentExecution;
		if (execution === undefined || safeCellIndex(execution.cell) === undefined) {
			return undefined;
		}
		const cell = execution.cell;
		return {
			executionId: execution.executionId,
			notebookUri: cell.notebook.uri.toString(),
			cellIndex: cell.index,
			label: execution.label,
			header: execution.header,
			lastCodeLine: execution.lastCodeLine,
			executionOrder: cell.executionSummary?.executionOrder,
			startTimestampMs: execution.startTimestampMs,
			hasOutput: cell.outputs.length > 0,
			outputTailLines: extractOutputTail(cell),
			hasImageOutput: hasImageOutput(cell),
			imageByteSize: latestImageByteSize(cell),
		};
	}

	// -------------------------------------------------------------------------
	// Change handling
	// -------------------------------------------------------------------------

	private handleNotebookChange(event: vscode.NotebookDocumentChangeEvent) {
		let changed = false;
		for (const cellChange of event.cellChanges) {
			const outputsChanged = cellChange.outputs !== undefined;
			const summary = cellChange.executionSummary;
			const summaryChanged = summary !== undefined;
			if (!outputsChanged && !summaryChanged) {
				continue;
			}

			// A summary with a `success` or `timing` value means the cell finished.
			const finishedSignal =
				summary !== undefined &&
				(summary.success !== undefined || summary.timing !== undefined);

			if (finishedSignal) {
				this.handleFinish(cellChange.cell, summary);
			} else {
				this.handleActivity(cellChange.cell);
			}

			// Re-evaluate failure on EVERY change for the tracked cell — this is what
			// catches an error output that arrives after the finish event.
			this.evaluateFailure(cellChange.cell);
			changed = true;
		}
		if (changed) {
			this.stateChangedEmitter.fire();
		}
	}

	// A cell is producing output (or had a non-finishing summary change) — running.
	private handleActivity(cell: vscode.NotebookCell) {
		// Ignore a trailing output flush from the cell that just finished.
		const isTrailingOutput =
			this.phase === 'finished' &&
			this.currentExecution?.cell === cell &&
			cell.outputs.length > 0 &&
			Date.now() - this.mostRecentFinishTimestampMs < TRAILING_OUTPUT_GRACE_MS;
		if (isTrailingOutput) {
			return;
		}

		// A newly-running cell: a different cell, or the same cell re-run after it
		// finished. (A re-run clears outputs first, slipping past the guard above.)
		const isNewlyRunning =
			this.currentExecution?.cell !== cell || this.phase !== 'running';
		if (isNewlyRunning) {
			this.beginOrContinueEpisode();
			this.startTrackingCell(cell);
		}
	}

	// Begin tracking a freshly-running cell.
	private startTrackingCell(cell: vscode.NotebookCell) {
		const header = nearestMarkdownHeaderAbove(cell);
		const lastCodeLine = lastNonBlankCodeLine(cell);
		this.currentExecution = {
			cell,
			executionId: `exec-${++this.executionCounter}`,
			startTimestampMs: Date.now(),
			finished: false,
			failed: false,
			header,
			lastCodeLine,
			label: buildCellLabel(header, lastCodeLine, cell),
		};
		this.phase = 'running';
	}

	// A cell reported completion. Transition running → finished exactly once per
	// execution; duplicate finish events are folded into the same record.
	private handleFinish(
		cell: vscode.NotebookCell,
		summary: vscode.NotebookCellExecutionSummary | undefined
	) {
		// If we never saw this cell start (e.g. a silent first run), start tracking
		// it now so it still produces a record and counts toward the episode.
		if (this.currentExecution?.cell !== cell) {
			this.beginOrContinueEpisode();
			this.startTrackingCell(cell);
		}
		const execution = this.currentExecution!;

		// Duplicate finish for an already-finished execution: nothing new to record
		// (failure is still re-checked separately by evaluateFailure).
		if (execution.finished) {
			return;
		}

		const durationMs = this.measureDuration(execution, summary);
		const succeeded = summary?.success !== false && !cellHasErrorOutput(cell);
		const error = succeeded ? {} : extractError(cell);

		const record: FinishedCellSnapshot = {
			executionId: execution.executionId,
			notebookUri: cell.notebook.uri.toString(),
			cellIndex: safeCellIndex(cell) ?? 0,
			label: execution.label,
			succeeded,
			durationMs,
			hasOutput: cell.outputs.length > 0,
			finishedAtMs: Date.now(),
			errorSummary: error.summary,
			errorTraceback: error.traceback,
			outputTailLines: extractOutputTail(cell),
			hasImageOutput: hasImageOutput(cell),
			imageByteSize: latestImageByteSize(cell),
		};

		execution.finished = true;
		execution.failed = !succeeded;
		execution.historyRecord = record;
		this.phase = 'finished';
		this.mostRecentFinishTimestampMs = Date.now();

		// Keep this execution's image available for on-demand fetch.
		const imageDataUri = extractLatestImageDataUri(cell);
		if (imageDataUri !== undefined) {
			this.imageByExecutionId.set(execution.executionId, imageDataUri);
		}

		this.history.unshift(record);
		this.trimHistory();
		this.recordEpisodeFinish(durationMs);

		if (succeeded) {
			this.scheduleEpisodeEndCheck(cell);
		}
		// Failure handling is left entirely to evaluateFailure (called by the
		// dispatcher), so it works identically whether the error signal arrives
		// with, before, or after this finish event.
	}

	// Order-independent failure detection: if the tracked cell shows an error
	// signal and we have not yet flagged a failure this episode, do so once.
	private evaluateFailure(cell: vscode.NotebookCell) {
		const execution = this.currentExecution;
		if (execution?.cell !== cell) {
			return;
		}
		// Failure = an error output OR an explicit success===false (the latter covers
		// failures with no traceback output, e.g. a dead kernel).
		const failed = cellHasErrorOutput(cell) || cell.executionSummary?.success === false;
		if (!failed) {
			return;
		}

		// Make sure the history record for this execution reflects the failure
		// (it may have been created as a "success" before the error output landed).
		if (execution.historyRecord && execution.historyRecord.succeeded) {
			const error = extractError(cell);
			execution.historyRecord.succeeded = false;
			execution.historyRecord.errorSummary = error.summary;
			execution.historyRecord.errorTraceback = error.traceback;
		}
		execution.failed = true;

		if (this.episodeFailureNotified) {
			return;
		}
		this.episodeFailureNotified = true;
		const error = extractError(cell);
		this.episodeFailureEmitter.fire({
			cell,
			errorSummary: error.summary ?? 'execution failed',
		});
	}

	private measureDuration(
		execution: CurrentExecution,
		summary: vscode.NotebookCellExecutionSummary | undefined
	): number {
		if (summary?.timing !== undefined) {
			return summary.timing.endTime - summary.timing.startTime;
		}
		return Date.now() - execution.startTimestampMs;
	}

	private trimHistory() {
		while (this.history.length > MAX_HISTORY_ENTRIES) {
			const removed = this.history.pop();
			if (removed) {
				this.imageByExecutionId.delete(removed.executionId);
			}
		}
	}

	// -------------------------------------------------------------------------
	// Run episodes
	// -------------------------------------------------------------------------

	private beginOrContinueEpisode() {
		this.clearEpisodeDebounce();
		if (!this.episodeActive) {
			this.episodeActive = true;
			this.episodeStartTimestampMs = Date.now();
			this.episodeCompletedCellCount = 0;
			this.episodeFailureNotified = false;
		}
	}

	private recordEpisodeFinish(cellDurationMs: number) {
		if (!this.episodeActive) {
			this.episodeActive = true;
			this.episodeStartTimestampMs = Date.now() - cellDurationMs;
			this.episodeCompletedCellCount = 0;
			this.episodeFailureNotified = false;
		}
		this.episodeCompletedCellCount++;
		this.episodeLastFinishTimestampMs = Date.now();
	}

	private scheduleEpisodeEndCheck(lastFinishedCell: vscode.NotebookCell) {
		this.clearEpisodeDebounce();
		this.episodeEndDebounceHandle = setTimeout(() => {
			this.episodeEndDebounceHandle = undefined;
			this.finalizeEpisode(lastFinishedCell);
		}, EPISODE_END_DEBOUNCE_MS);
	}

	private finalizeEpisode(lastFinishedCell: vscode.NotebookCell) {
		if (!this.episodeActive) {
			return;
		}
		const durationMs = this.episodeLastFinishTimestampMs - this.episodeStartTimestampMs;
		const cellCount = this.episodeCompletedCellCount;
		const hadFailure = this.episodeFailureNotified;
		this.resetEpisode();

		// A failed episode already alerted via onEpisodeFailure; don't also report
		// a "clean" completion for it.
		if (!hadFailure) {
			this.episodeCompletionEmitter.fire({ lastCell: lastFinishedCell, cellCount, durationMs });
		}
	}

	private resetEpisode() {
		this.episodeActive = false;
		this.episodeStartTimestampMs = 0;
		this.episodeLastFinishTimestampMs = 0;
		this.episodeCompletedCellCount = 0;
		this.episodeFailureNotified = false;
		this.clearEpisodeDebounce();
	}

	private clearEpisodeDebounce() {
		if (this.episodeEndDebounceHandle !== undefined) {
			clearTimeout(this.episodeEndDebounceHandle);
			this.episodeEndDebounceHandle = undefined;
		}
	}

	// -------------------------------------------------------------------------
	// Lifecycle
	// -------------------------------------------------------------------------

	private handleNotebookClosed(closedNotebook: vscode.NotebookDocument) {
		if (this.currentExecution?.cell.notebook === closedNotebook) {
			this.phase = 'idle';
			this.currentExecution = undefined;
			this.resetEpisode();
			this.stateChangedEmitter.fire();
		}
	}
}

// -----------------------------------------------------------------------------
// Pure helpers (no engine state)
// -----------------------------------------------------------------------------

// "<header> › <last line>", each truncated; falls back to the cell position.
function buildCellLabel(
	header: string | undefined,
	lastCodeLine: string | undefined,
	cell: vscode.NotebookCell
): string {
	const parts: string[] = [];
	if (header !== undefined) {
		parts.push(truncate(header, MAX_HEADER_LABEL_CHARS));
	}
	if (lastCodeLine !== undefined) {
		parts.push(truncate(lastCodeLine, MAX_CODE_LINE_LABEL_CHARS));
	}
	return parts.length > 0 ? parts.join(' › ') : `Cell ${(safeCellIndex(cell) ?? 0) + 1}`;
}

// Closest Markdown header above the cell (skipping header-less Markdown cells).
function nearestMarkdownHeaderAbove(cell: vscode.NotebookCell): string | undefined {
	const notebook = cell.notebook;
	for (let candidateIndex = cell.index - 1; candidateIndex >= 0; candidateIndex--) {
		const candidate = notebook.cellAt(candidateIndex);
		if (candidate.kind !== vscode.NotebookCellKind.Markup) {
			continue;
		}
		const header = lastMarkdownHeaderIn(candidate.document.getText());
		if (header !== undefined) {
			return header;
		}
	}
	return undefined;
}

// The last "# ..." header line in a block of Markdown, stripped of its hashes.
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

// The last non-blank line of a cell's source.
function lastNonBlankCodeLine(cell: vscode.NotebookCell): string | undefined {
	const lines = cell.document.getText().split('\n');
	for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex--) {
		const trimmed = lines[lineIndex].trim();
		if (trimmed.length > 0) {
			return trimmed;
		}
	}
	return undefined;
}

function cellHasErrorOutput(cell: vscode.NotebookCell): boolean {
	return cell.outputs.some(output =>
		output.items.some(item => item.mime === NOTEBOOK_ERROR_OUTPUT_MIME)
	);
}

// Pull a one-line summary and the full (ANSI-stripped) traceback from a cell's
// error output item.
function extractError(cell: vscode.NotebookCell): { summary?: string; traceback?: string } {
	for (const output of cell.outputs) {
		for (const item of output.items) {
			if (item.mime !== NOTEBOOK_ERROR_OUTPUT_MIME) {
				continue;
			}
			try {
				// The error item's data is JSON: { name, message, stack }.
				const decoded = JSON.parse(new TextDecoder().decode(item.data));
				const name: string = decoded.name ?? 'Error';
				const firstMessageLine: string = (decoded.message ?? '').split('\n')[0].trim();
				const summary = truncate(
					firstMessageLine ? `${name}: ${firstMessageLine}` : name,
					MAX_ERROR_MESSAGE_CHARS
				);
				const rawTraceback =
					typeof decoded.stack === 'string' && decoded.stack.length > 0
						? decoded.stack
						: `${name}: ${decoded.message ?? ''}`;
				return { summary, traceback: stripAnsiCodes(rawTraceback) };
			} catch {
				return {};
			}
		}
	}
	return {};
}

// Last few lines of a cell's text output (stdout / stderr / text-plain).
function extractOutputTail(cell: vscode.NotebookCell): string[] {
	const lines: string[] = [];
	for (const output of cell.outputs) {
		for (const item of output.items) {
			if (item.mime === STDOUT_MIME || item.mime === STDERR_MIME || item.mime === PLAIN_TEXT_MIME) {
				const text = stripAnsiCodes(new TextDecoder().decode(item.data));
				for (const line of text.split('\n')) {
					lines.push(line);
				}
			}
		}
	}
	while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
		lines.pop();
	}
	return lines.slice(-MAX_OUTPUT_TAIL_LINES);
}

function hasImageOutput(cell: vscode.NotebookCell): boolean {
	return cell.outputs.some(output => output.items.some(item => item.mime.startsWith('image/')));
}

// Raw byte size of the latest image output (proxy for the on-disk image size),
// used by the panel to decide whether to auto-render the thumbnail.
function latestImageByteSize(cell: vscode.NotebookCell): number | undefined {
	let size: number | undefined;
	for (const output of cell.outputs) {
		for (const item of output.items) {
			if (item.mime.startsWith('image/')) {
				size = item.data.length;
			}
		}
	}
	return size;
}

// Most recent image output as a `data:` URI, or undefined if there is none.
function extractLatestImageDataUri(cell: vscode.NotebookCell): string | undefined {
	let latest: string | undefined;
	for (const output of cell.outputs) {
		for (const item of output.items) {
			if (item.mime.startsWith('image/')) {
				const base64 = Buffer.from(item.data).toString('base64');
				latest = `data:${item.mime};base64,${base64}`;
			}
		}
	}
	return latest;
}

// Strip terminal colour codes (IPython tracebacks are full of them).
function stripAnsiCodes(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\x1b\[[0-9;]*m/g, '');
}

function safeCellIndex(cell: vscode.NotebookCell | undefined): number | undefined {
	if (cell === undefined) {
		return undefined;
	}
	const index = cell.index;
	return index >= 0 ? index : undefined;
}

function notebookDisplayName(notebook: vscode.NotebookDocument): string {
	const pathSegments = notebook.uri.path.split('/');
	return pathSegments[pathSegments.length - 1] || notebook.uri.path;
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	return text.slice(0, maxChars - 1).trimEnd() + '…';
}
