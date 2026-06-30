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
	// The latest NotebookCell object for this cell. VS Code hands out a *fresh*
	// object on each change event, so this reference is refreshed every event; it
	// must never be used for identity (use `cellUri` for that).
	cell: vscode.NotebookCell;
	// The cell's stable document URI — its identity across change events.
	cellUri: string;
	executionId: string;
	startTimestampMs: number;
	finished: boolean;
	failed: boolean;
	header?: string;
	lastCodeLine?: string;
	codeSample?: string;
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
	private readonly logChannel = vscode.window.createOutputChannel('Notebook Execution Status');

	constructor() {
		this.disposables.push(
			this.logChannel,
			vscode.workspace.onDidChangeNotebookDocument(event => this.handleNotebookChange(event)),
			vscode.workspace.onDidCloseNotebookDocument(notebook => this.handleNotebookClosed(notebook))
		);
	}

	// Append a diagnostic line when `debugLogging` is enabled. Lets us inspect the
	// real change-event stream (which cell, what changed, whether we treated it as
	// a new execution, the executionId + start time) instead of guessing.
	private log(message: string) {
		const enabled = vscode.workspace
			.getConfiguration('followNotebookExecution')
			.get<boolean>('debugLogging', false);
		if (enabled) {
			this.logChannel.appendLine(`${new Date().toISOString()}  ${message}`);
		}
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
			codeSample: execution.codeSample,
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

			this.log(
				`cell#${safeCellIndex(cellChange.cell)} out=${outputsChanged} sum=${summaryChanged} ` +
					`fin=${finishedSignal} -> phase=${this.phase} ` +
					`exec=${this.currentExecution?.executionId} start=${this.currentExecution?.startTimestampMs}`
			);
		}
		if (changed) {
			this.stateChangedEmitter.fire();
		}
	}

	// A cell is producing output (or had a non-finishing summary change) — running.
	private handleActivity(cell: vscode.NotebookCell) {
		const isSameTrackedCell = this.currentExecution?.cellUri === cellIdentity(cell);

		// Ignore a trailing output flush from the cell that just finished.
		const isTrailingOutput =
			this.phase === 'finished' &&
			isSameTrackedCell &&
			cell.outputs.length > 0 &&
			Date.now() - this.mostRecentFinishTimestampMs < TRAILING_OUTPUT_GRACE_MS;
		if (isTrailingOutput) {
			return;
		}

		// A newly-running cell: a different cell, or the same cell re-run after it
		// finished. (A re-run clears outputs first, slipping past the guard above.)
		// Identity is by stable cell URI, NOT object reference — VS Code hands out a
		// fresh NotebookCell object per event, so reference equality would treat
		// every output as a new execution and reset the elapsed clock.
		const isNewlyRunning = !isSameTrackedCell || this.phase !== 'running';
		if (isNewlyRunning) {
			this.beginOrContinueEpisode();
			this.startTrackingCell(cell);
		} else {
			// Same running cell: just refresh the (newly-issued) object reference so
			// snapshots read current outputs/index, without restarting the clock.
			this.currentExecution!.cell = cell;
		}
	}

	// Begin tracking a freshly-running cell. The display settings are read once
	// here (not per snapshot) since the cell's source is fixed for the run.
	private startTrackingCell(cell: vscode.NotebookCell) {
		const config = vscode.workspace.getConfiguration('followNotebookExecution');
		const headerHierarchyDepth = config.get<number>('headerHierarchyDepth', 1);
		const sampleHeadLines = config.get<number>('cellCodeSampleHeadLines', 3);
		const sampleTailLines = config.get<number>('cellCodeSampleTailLines', 2);

		const header = markdownHeaderHierarchyAbove(cell, headerHierarchyDepth);
		const lastCodeLine = lastNonBlankCodeLine(cell);
		const codeSample = buildCodeSample(cell, sampleHeadLines, sampleTailLines);
		this.currentExecution = {
			cell,
			cellUri: cellIdentity(cell),
			executionId: `exec-${++this.executionCounter}`,
			startTimestampMs: Date.now(),
			finished: false,
			failed: false,
			header,
			lastCodeLine,
			codeSample,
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
		if (this.currentExecution?.cellUri !== cellIdentity(cell)) {
			this.beginOrContinueEpisode();
			this.startTrackingCell(cell);
		}
		const execution = this.currentExecution!;
		execution.cell = cell; // refresh to the latest object reference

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
			codeSample: execution.codeSample,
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
		if (execution?.cellUri !== cellIdentity(cell)) {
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
		const trackedNotebookUri = this.currentExecution?.cell.notebook.uri.toString();
		if (trackedNotebookUri === closedNotebook.uri.toString()) {
			this.phase = 'idle';
			this.currentExecution = undefined;
			this.resetEpisode();
			this.stateChangedEmitter.fire();
		}
	}
}

// The stable identity of a cell across change events: its document URI. VS Code
// reissues the NotebookCell object on every event, so object identity is useless.
function cellIdentity(cell: vscode.NotebookCell): string {
	return cell.document.uri.toString();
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
		// `header` is already a (per-level truncated) breadcrumb; use it verbatim.
		parts.push(header);
	}
	if (lastCodeLine !== undefined) {
		parts.push(truncate(lastCodeLine, MAX_CODE_LINE_LABEL_CHARS));
	}
	return parts.length > 0 ? parts.join(' › ') : `Cell ${(safeCellIndex(cell) ?? 0) + 1}`;
}

// The Markdown header breadcrumb above the cell: up to `maxDepth` enclosing
// headers, deepest last (e.g. "Analysis › Modeling › Train model"). Walks upward
// collecting each strictly-shallower header level, so it follows the section
// hierarchy rather than just listing nearby headers. Each level is truncated so a
// single long heading can't blow out the label.
function markdownHeaderHierarchyAbove(
	cell: vscode.NotebookCell,
	maxDepth: number
): string | undefined {
	const depthLimit = Math.max(1, maxDepth);
	const notebook = cell.notebook;
	const breadcrumbDeepestFirst: string[] = [];
	let shallowestLevelSeen = Number.POSITIVE_INFINITY;

	for (
		let candidateIndex = cell.index - 1;
		candidateIndex >= 0 && breadcrumbDeepestFirst.length < depthLimit;
		candidateIndex--
	) {
		const candidate = notebook.cellAt(candidateIndex);
		if (candidate.kind !== vscode.NotebookCellKind.Markup) {
			continue;
		}
		// Walk this cell's headers bottom-to-top (closest to our cell first).
		const headers = markdownHeadersIn(candidate.document.getText());
		for (
			let headerIndex = headers.length - 1;
			headerIndex >= 0 && breadcrumbDeepestFirst.length < depthLimit;
			headerIndex--
		) {
			if (headers[headerIndex].level < shallowestLevelSeen) {
				breadcrumbDeepestFirst.push(truncate(headers[headerIndex].text, MAX_HEADER_LABEL_CHARS));
				shallowestLevelSeen = headers[headerIndex].level;
			}
		}
	}

	if (breadcrumbDeepestFirst.length === 0) {
		return undefined;
	}
	return breadcrumbDeepestFirst.reverse().join(' › ');
}

// Every "# ..." header line in a block of Markdown, in order, with its level.
function markdownHeadersIn(markdownText: string): { level: number; text: string }[] {
	const headers: { level: number; text: string }[] = [];
	for (const line of markdownText.split('\n')) {
		const headerMatch = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
		if (headerMatch) {
			headers.push({ level: headerMatch[1].length, text: headerMatch[2].trim() });
		}
	}
	return headers;
}

// A "head…tail" excerpt of the cell's source: the first `headLines` and last
// `tailLines` non-blank-trimmed lines, joined by an ellipsis. Returns the whole
// source when it is short enough, or undefined when both counts are 0 or the cell
// is empty.
function buildCodeSample(
	cell: vscode.NotebookCell,
	headLines: number,
	tailLines: number
): string | undefined {
	const head = Math.max(0, headLines);
	const tail = Math.max(0, tailLines);
	if (head + tail === 0) {
		return undefined;
	}

	const lines = cell.document.getText().split('\n');
	// Trim leading and trailing blank lines so the excerpt starts on real code.
	while (lines.length > 0 && lines[0].trim() === '') {
		lines.shift();
	}
	while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
		lines.pop();
	}
	if (lines.length === 0) {
		return undefined;
	}
	if (lines.length <= head + tail) {
		return lines.join('\n');
	}
	const headPart = lines.slice(0, head);
	const tailPart = lines.slice(lines.length - tail);
	return [...headPart, '…', ...tailPart].join('\n');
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
