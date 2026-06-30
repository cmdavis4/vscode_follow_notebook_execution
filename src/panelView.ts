import * as vscode from 'vscode';
import { NotebookExecutionTracker } from './executionTracker';
import { revealNotebookCell } from './navigation';
import { ExtensionToWebviewMessage, WebviewToExtensionMessage } from './types';

// -----------------------------------------------------------------------------
// Webview panel view
//
// Another thin view over the execution engine. It hosts the HTML/CSS/JS in
// `media/`, pushes engine snapshots to it, and handles the messages it sends
// back (jump to a cell, fetch an image on demand). All rendering lives in the
// webview; all detection lives in the engine. This file is just the bridge.
// -----------------------------------------------------------------------------

export const PANEL_VIEW_ID = 'notebookExecution.panel';

export class ExecutionPanelView implements vscode.WebviewViewProvider, vscode.Disposable {
	private view: vscode.WebviewView | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly tracker: NotebookExecutionTracker,
		private readonly extensionUri: vscode.Uri
	) {
		// Push fresh state to the webview whenever the engine changes.
		this.disposables.push(this.tracker.onDidChangeState(() => this.postState()));
	}

	dispose() {
		vscode.Disposable.from(...this.disposables).dispose();
	}

	resolveWebviewView(webviewView: vscode.WebviewView) {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
		};
		webviewView.webview.html = this.buildHtml(webviewView.webview);

		webviewView.webview.onDidReceiveMessage(
			(message: WebviewToExtensionMessage) => this.handleMessage(message),
			undefined,
			this.disposables
		);

		// Repaint when the view becomes visible again (its DOM is reset on hide).
		webviewView.onDidChangeVisibility(
			() => {
				if (webviewView.visible) {
					this.postState();
				}
			},
			undefined,
			this.disposables
		);
	}

	private handleMessage(message: WebviewToExtensionMessage) {
		switch (message.type) {
			case 'ready':
				this.postState();
				break;
			case 'jumpToCell':
				void revealNotebookCell(message.notebookUri, message.cellIndex);
				break;
			case 'requestImage':
				this.postMessage({
					type: 'image',
					executionId: message.executionId,
					dataUri: this.tracker.getImageForExecution(message.executionId),
				});
				break;
		}
	}

	private postState() {
		const maxKilobytes = vscode.workspace
			.getConfiguration('followNotebookExecution')
			.get<number>('panelAutoThumbnailMaxKB', 250);
		this.postMessage({
			type: 'state',
			snapshot: this.tracker.getSnapshot(),
			autoThumbnailMaxBytes: Math.max(0, maxKilobytes) * 1024,
		});
	}

	private postMessage(message: ExtensionToWebviewMessage) {
		void this.view?.webview.postMessage(message);
	}

	private buildHtml(webview: vscode.Webview): string {
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'main.js')
		);
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'main.css')
		);
		const nonce = makeNonce();

		// CSP: only our nonce'd script runs; images may be inline data URIs.
		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<link href="${styleUri}" rel="stylesheet">
	<title>Notebook Execution</title>
</head>
<body>
	<div id="root">
		<div id="status" class="status"></div>
		<div id="failure" class="failure hidden"></div>
		<div id="preview" class="preview hidden"></div>
		<div class="history-header">Recent</div>
		<div id="history" class="history"></div>
	</div>
	<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
	}
}

function makeNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let nonce = '';
	for (let i = 0; i < 32; i++) {
		nonce += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return nonce;
}
