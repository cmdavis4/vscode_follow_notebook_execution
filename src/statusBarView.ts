import * as vscode from 'vscode';
import { NotebookExecutionTracker } from './executionTracker';
import { ExecutionStateSnapshot } from './types';

const ELAPSED_TIMER_REFRESH_INTERVAL_MS = 1000;

// -----------------------------------------------------------------------------
// Status bar view
//
// A thin view over the execution engine: it renders the engine's snapshot into a
// single always-visible status bar item, and keeps a 1s timer running while a
// cell executes so the elapsed time ticks. It owns no detection logic.
// -----------------------------------------------------------------------------

export class StatusBarView implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private elapsedTimer: ReturnType<typeof setInterval> | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly tracker: NotebookExecutionTracker, goToCellCommandId: string) {
		this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.item.name = 'Notebook Execution Status';
		this.item.command = goToCellCommandId;

		this.disposables.push(
			this.item,
			this.tracker.onDidChangeState(() => this.render()),
			// Show the item only while at least one notebook is open.
			vscode.workspace.onDidOpenNotebookDocument(() => this.refreshVisibility()),
			vscode.workspace.onDidCloseNotebookDocument(() => this.refreshVisibility())
		);

		this.refreshVisibility();
		this.render();
	}

	dispose() {
		this.stopElapsedTimer();
		vscode.Disposable.from(...this.disposables).dispose();
	}

	private refreshVisibility() {
		if (vscode.workspace.notebookDocuments.length > 0) {
			this.item.show();
		} else {
			this.item.hide();
		}
	}

	private render() {
		const snapshot = this.tracker.getSnapshot();
		this.syncElapsedTimer(snapshot);

		if (snapshot.phase === 'running' && snapshot.running) {
			const elapsedMs = Date.now() - snapshot.running.startTimestampMs;
			const outputMarker = snapshot.running.hasOutput ? ' $(output)' : '';
			this.item.text = `$(sync~spin) ${snapshot.running.label} · ${formatDuration(elapsedMs)}${outputMarker}`;
			this.item.backgroundColor = undefined;
			this.item.tooltip = this.buildTooltip(snapshot);
			return;
		}

		// In 'finished' / 'idle' the freshest finished cell drives the display.
		const lastFinished = snapshot.history[0];
		if (snapshot.phase === 'finished' && lastFinished) {
			const durationText = formatDuration(lastFinished.durationMs);
			if (lastFinished.succeeded) {
				const outputMarker = lastFinished.hasOutput ? ' $(output)' : '';
				this.item.text = `$(check) ${lastFinished.label} · ${durationText}${outputMarker}`;
				this.item.backgroundColor = undefined;
			} else {
				this.item.text = `$(error) ${lastFinished.label} failed · ${durationText}`;
				this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
			}
			this.item.tooltip = this.buildTooltip(snapshot);
			return;
		}

		this.item.text = '$(book) Notebook idle';
		this.item.backgroundColor = undefined;
		this.item.tooltip = this.buildTooltip(snapshot);
	}

	private buildTooltip(snapshot: ExecutionStateSnapshot): string {
		const lines: string[] = [];
		if (snapshot.phase === 'running' && snapshot.running) {
			lines.push(`Running cell ${snapshot.running.cellIndex + 1}`);
			if (snapshot.running.header) {
				lines.push(`Section: ${snapshot.running.header}`);
			}
			if (snapshot.running.lastCodeLine) {
				lines.push(`Last line: ${snapshot.running.lastCodeLine}`);
			}
			if (snapshot.running.executionOrder !== undefined) {
				lines.push(`Execution count: [${snapshot.running.executionOrder}]`);
			}
			lines.push(snapshot.running.hasOutput ? 'Has output' : 'No output yet');
		} else if (snapshot.phase === 'finished' && snapshot.history[0]) {
			const finished = snapshot.history[0];
			lines.push(finished.succeeded ? `Finished cell ${finished.cellIndex + 1}` : `Failed: cell ${finished.cellIndex + 1}`);
			if (finished.errorSummary) {
				lines.push(finished.errorSummary);
			}
		} else {
			lines.push('No cell is currently executing.');
		}
		if (snapshot.notebookName) {
			lines.push(`Notebook: ${snapshot.notebookName}`);
		}
		if (snapshot.phase !== 'idle') {
			lines.push('Click to jump to the cell.');
		}
		return lines.join('\n');
	}

	// Keep a 1s repaint going only while a cell is actually running.
	private syncElapsedTimer(snapshot: ExecutionStateSnapshot) {
		if (snapshot.phase === 'running') {
			this.startElapsedTimer();
		} else {
			this.stopElapsedTimer();
		}
	}

	private startElapsedTimer() {
		if (this.elapsedTimer !== undefined) {
			return;
		}
		this.elapsedTimer = setInterval(() => this.render(), ELAPSED_TIMER_REFRESH_INTERVAL_MS);
	}

	private stopElapsedTimer() {
		if (this.elapsedTimer !== undefined) {
			clearInterval(this.elapsedTimer);
			this.elapsedTimer = undefined;
		}
	}
}

// Format a millisecond duration as m:ss, or h:mm:ss past an hour.
function formatDuration(durationMs: number): string {
	const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	const paddedSeconds = String(seconds).padStart(2, '0');
	if (hours > 0) {
		return `${hours}:${String(minutes).padStart(2, '0')}:${paddedSeconds}`;
	}
	return `${minutes}:${paddedSeconds}`;
}
