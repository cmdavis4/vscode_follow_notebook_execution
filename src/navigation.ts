import * as vscode from 'vscode';

// Reveal a cell (by notebook URI + index) in a notebook editor, opening the
// notebook if it is not already showing. Shared by the status bar click, the
// keybinding, and the webview panel's "jump" actions.
export async function revealNotebookCell(notebookUri: string, cellIndex: number) {
	const targetUri = vscode.Uri.parse(notebookUri);

	// Find the already-open notebook document, if any.
	const notebook = vscode.workspace.notebookDocuments.find(
		candidate => candidate.uri.toString() === notebookUri
	);
	if (notebook === undefined || cellIndex < 0 || cellIndex >= notebook.cellCount) {
		// Best effort: open the document; we can't reveal a cell we can't resolve.
		await vscode.window.showNotebookDocument(await vscode.workspace.openNotebookDocument(targetUri));
		return;
	}

	const cellRange = new vscode.NotebookRange(cellIndex, cellIndex + 1);
	let editor = vscode.window.visibleNotebookEditors.find(
		candidate => candidate.notebook === notebook
	);
	if (editor === undefined) {
		editor = await vscode.window.showNotebookDocument(notebook);
	}
	editor.revealRange(cellRange, vscode.NotebookEditorRevealType.InCenter);
}
