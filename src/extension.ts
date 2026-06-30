import * as vscode from 'vscode';
import * as childProcess from 'child_process';
import { NotebookExecutionTracker, EpisodeCompletionEvent, EpisodeFailureEvent } from './executionTracker';
import { StatusBarView } from './statusBarView';
import { ExecutionPanelView, PANEL_VIEW_ID } from './panelView';
import { revealNotebookCell } from './navigation';

// -----------------------------------------------------------------------------
// Activation / wiring
//
// This file owns no detection or rendering logic. It creates the execution
// engine, attaches the two views (status bar + webview panel), wires the
// engine's episode events to notifications, and registers the navigation
// command. Everything substantive lives in the modules it imports.
// -----------------------------------------------------------------------------

const GO_TO_CELL_COMMAND_ID = 'followNotebookExecution.goToExecutingCell';

let tracker: NotebookExecutionTracker;

export function activate(context: vscode.ExtensionContext) {
	tracker = new NotebookExecutionTracker();
	context.subscriptions.push(tracker);

	// Views.
	context.subscriptions.push(new StatusBarView(tracker, GO_TO_CELL_COMMAND_ID));

	const panel = new ExecutionPanelView(tracker, context.extensionUri);
	context.subscriptions.push(
		panel,
		vscode.window.registerWebviewViewProvider(PANEL_VIEW_ID, panel)
	);

	// Notifications.
	context.subscriptions.push(
		tracker.onEpisodeFailure(event => void notifyFailure(event)),
		tracker.onEpisodeCompletion(event => void notifyCompletion(event))
	);

	// Navigation command: jump to whatever cell the status bar is showing.
	context.subscriptions.push(
		vscode.commands.registerCommand(GO_TO_CELL_COMMAND_ID, () => {
			const snapshot = tracker.getSnapshot();
			const target = snapshot.running ?? snapshot.history[0];
			if (target) {
				void revealNotebookCell(target.notebookUri, target.cellIndex);
			}
		})
	);
}

export function deactivate() {
	// Disposed via context.subscriptions.
}

// -----------------------------------------------------------------------------
// Notifications
// -----------------------------------------------------------------------------

async function notifyFailure(event: EpisodeFailureEvent) {
	if (!getSetting<boolean>('notifyOnFailure', true)) {
		return;
	}
	const cellNumber = event.cell.index + 1;
	const message = `Cell ${cellNumber} failed — ${event.errorSummary}`;
	fireDesktopNotification(`Notebook cell ${cellNumber} failed`, event.errorSummary, true);

	const dismissSeconds = getSetting<number>('failureNotificationDismissSeconds', 8);
	await showStickyOrTimedNotification('error', message, event.cell.notebook.uri.toString(), event.cell.index, dismissSeconds);
}

async function notifyCompletion(event: EpisodeCompletionEvent) {
	if (!getSetting<boolean>('notifyOnCompletion', true)) {
		return;
	}
	const thresholdMs = getSetting<number>('notificationThresholdSeconds', 30) * 1000;
	if (event.durationMs < thresholdMs) {
		return;
	}

	const durationText = formatDuration(event.durationMs);
	const summary =
		event.cellCount > 1
			? `Run finished — ${event.cellCount} cells · ${durationText}`
			: `Cell ${event.lastCell.index + 1} finished · ${durationText}`;
	fireDesktopNotification('Notebook run finished', summary, false);

	const dismissSeconds = getSetting<number>('completionNotificationDismissSeconds', 8);
	await showStickyOrTimedNotification('info', summary, event.lastCell.notebook.uri.toString(), event.lastCell.index, dismissSeconds);
}

// Show a notification that stays until dismissed (dismissSeconds <= 0, with a
// "Go to cell" button) or auto-dismisses after a fixed time (a progress
// notification, which cannot carry a button — the status bar/panel cover jump).
async function showStickyOrTimedNotification(
	severity: 'info' | 'error',
	message: string,
	notebookUri: string,
	cellIndex: number,
	dismissSeconds: number
) {
	if (dismissSeconds <= 0) {
		const goToCellAction = 'Go to cell';
		const choice =
			severity === 'error'
				? await vscode.window.showErrorMessage(message, goToCellAction)
				: await vscode.window.showInformationMessage(message, goToCellAction);
		if (choice === goToCellAction) {
			await revealNotebookCell(notebookUri, cellIndex);
		}
		return;
	}

	const iconPrefix = severity === 'error' ? '$(error) ' : '$(check) ';
	await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: `${iconPrefix}${message}` },
		() => new Promise<void>(resolve => setTimeout(resolve, dismissSeconds * 1000))
	);
}

// Fire an OS-level desktop notification (opt-in) via `notify-send` on Linux.
function fireDesktopNotification(title: string, body: string, isError: boolean) {
	if (!getSetting<boolean>('desktopNotifications', false)) {
		return;
	}
	if (process.platform !== 'linux') {
		return;
	}
	const urgency = isError ? 'critical' : 'normal';
	childProcess.execFile(
		'notify-send',
		['--app-name=VS Code', `--urgency=${urgency}`, title, body],
		() => {
			/* best effort; ignore errors (e.g. notify-send not installed) */
		}
	);
}

// -----------------------------------------------------------------------------
// Small helpers
// -----------------------------------------------------------------------------

function getSetting<T>(key: string, fallback: T): T {
	return vscode.workspace.getConfiguration('followNotebookExecution').get<T>(key, fallback);
}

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
