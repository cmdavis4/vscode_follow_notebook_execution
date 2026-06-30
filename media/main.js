// @ts-check
//
// Webview renderer for the Notebook Execution panel. It receives state snapshots
// from the extension and paints them; it computes the live elapsed time itself
// (so the extension need not post once per second); and it asks the extension to
// jump to cells and to fetch cell images on demand. No notebook/detection logic
// lives here — this is purely presentation.

(function () {
	const vscode = acquireVsCodeApi();

	const statusEl = document.getElementById('status');
	const failureEl = document.getElementById('failure');
	const previewEl = document.getElementById('preview');
	const historyEl = document.getElementById('history');

	/** @type {any} */
	let latestSnapshot = { phase: 'idle', history: [] };

	// Images at or below this many bytes auto-render; larger ones show a
	// "Show thumbnail" button instead. Overwritten by each state message.
	let autoThumbnailMaxBytes = 250 * 1024;

	// Which history executionIds the user has expanded (to show traceback/output).
	const expandedExecutionIds = new Set();

	// executionIds whose (large) image the user explicitly chose to load.
	const forcedImageExecutionIds = new Set();

	// Cache of fetched image data URIs, keyed by executionId.
	const imageCache = new Map();

	// ---- Messaging ----------------------------------------------------------

	window.addEventListener('message', (event) => {
		const message = event.data;
		if (message.type === 'state') {
			latestSnapshot = message.snapshot;
			if (typeof message.autoThumbnailMaxBytes === 'number') {
				autoThumbnailMaxBytes = message.autoThumbnailMaxBytes;
			}
			render();
		} else if (message.type === 'image') {
			imageCache.set(message.executionId, message.dataUri || '');
			render();
		}
	});

	function jumpToCell(notebookUri, cellIndex) {
		vscode.postMessage({ type: 'jumpToCell', notebookUri, cellIndex });
	}

	function requestImage(executionId) {
		if (imageCache.has(executionId)) {
			return;
		}
		imageCache.set(executionId, null); // mark in-flight
		vscode.postMessage({ type: 'requestImage', executionId });
	}

	// ---- Helpers ------------------------------------------------------------

	function formatDuration(ms) {
		const totalSeconds = Math.max(0, Math.floor(ms / 1000));
		const hours = Math.floor(totalSeconds / 3600);
		const minutes = Math.floor((totalSeconds % 3600) / 60);
		const seconds = totalSeconds % 60;
		const ss = String(seconds).padStart(2, '0');
		if (hours > 0) {
			return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`;
		}
		return `${minutes}:${ss}`;
	}

	function formatBytes(n) {
		if (typeof n !== 'number') {
			return '';
		}
		if (n >= 1024 * 1024) {
			return (n / (1024 * 1024)).toFixed(1) + ' MB';
		}
		if (n >= 1024) {
			return Math.round(n / 1024) + ' KB';
		}
		return n + ' B';
	}

	/** Create an element with optional class + text. */
	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) {
			node.className = className;
		}
		if (text !== undefined) {
			node.textContent = text;
		}
		return node;
	}

	// ---- Rendering ----------------------------------------------------------

	function render() {
		renderStatus();
		renderFailure();
		renderPreview();
		renderHistory();
	}

	function renderStatus() {
		const snap = latestSnapshot;
		statusEl.className = 'status';
		statusEl.replaceChildren();

		if (snap.notebookName) {
			statusEl.appendChild(el('div', 'notebook-name', snap.notebookName));
		}

		if (snap.phase === 'running' && snap.running) {
			const r = snap.running;
			statusEl.classList.add('running');
			const head = el('div', 'status-line');
			head.appendChild(el('span', 'spinner'));
			head.appendChild(el('span', 'status-state', 'Running'));
			head.appendChild(el('span', 'elapsed', formatDuration(Date.now() - r.startTimestampMs)));
			statusEl.appendChild(head);

			const label = el('div', 'cell-label clickable', r.label);
			label.title = 'Jump to this cell';
			label.onclick = () => jumpToCell(r.notebookUri, r.cellIndex);
			statusEl.appendChild(label);

			const meta = [];
			meta.push(`cell ${r.cellIndex + 1}`);
			if (typeof r.executionOrder === 'number') {
				meta.push(`[${r.executionOrder}]`);
			}
			meta.push(r.hasOutput ? 'has output' : 'no output yet');
			statusEl.appendChild(el('div', 'meta', meta.join(' · ')));
			return;
		}

		const last = snap.history[0];
		if (snap.phase === 'finished' && last) {
			statusEl.classList.add(last.succeeded ? 'succeeded' : 'failed');
			const head = el('div', 'status-line');
			head.appendChild(el('span', 'icon', last.succeeded ? '✓' : '✗'));
			head.appendChild(el('span', 'status-state', last.succeeded ? 'Finished' : 'Failed'));
			head.appendChild(el('span', 'elapsed', formatDuration(last.durationMs)));
			statusEl.appendChild(head);

			const label = el('div', 'cell-label clickable', last.label);
			label.title = 'Jump to this cell';
			label.onclick = () => jumpToCell(last.notebookUri, last.cellIndex);
			statusEl.appendChild(label);
			return;
		}

		statusEl.classList.add('idle');
		statusEl.appendChild(el('div', 'status-line', 'Notebook idle'));
	}

	// A prominent traceback banner for the most recent failure.
	function renderFailure() {
		const last = latestSnapshot.history[0];
		const showing = last && !last.succeeded && latestSnapshot.phase !== 'running';
		failureEl.classList.toggle('hidden', !showing);
		failureEl.replaceChildren();
		if (!showing) {
			return;
		}
		failureEl.appendChild(el('div', 'failure-title', last.errorSummary || 'Execution failed'));
		if (last.errorTraceback) {
			failureEl.appendChild(el('pre', 'traceback', last.errorTraceback));
		}
		const jump = el('button', 'link-button', 'Go to cell');
		jump.onclick = () => jumpToCell(last.notebookUri, last.cellIndex);
		failureEl.appendChild(jump);
	}

	// Output preview for the current/most-recent execution (text tail + thumbnail).
	function renderPreview() {
		const snap = latestSnapshot;
		const current = snap.phase === 'running' ? snap.running : snap.history[0];
		const showing =
			current && ((current.outputTailLines && current.outputTailLines.length > 0) || current.hasImageOutput);
		previewEl.classList.toggle('hidden', !showing);
		previewEl.replaceChildren();
		if (!showing) {
			return;
		}
		previewEl.appendChild(el('div', 'preview-title', 'Output'));
		if (current.outputTailLines && current.outputTailLines.length > 0) {
			previewEl.appendChild(el('pre', 'output-tail', current.outputTailLines.join('\n')));
		}
		if (current.hasImageOutput) {
			appendImageGated(previewEl, current.executionId, current.imageByteSize);
		}
	}

	function renderHistory() {
		historyEl.replaceChildren();
		for (const item of latestSnapshot.history) {
			historyEl.appendChild(renderHistoryItem(item));
		}
	}

	function renderHistoryItem(item) {
		const row = el('div', 'history-item ' + (item.succeeded ? 'ok' : 'err'));

		const header = el('div', 'history-row');
		header.appendChild(el('span', 'icon', item.succeeded ? '✓' : '✗'));
		header.appendChild(el('span', 'history-label', item.label));
		header.appendChild(el('span', 'history-duration', formatDuration(item.durationMs)));
		header.title = 'Click to expand · double-click to jump';
		header.onclick = () => toggleExpanded(item.executionId);
		header.ondblclick = () => jumpToCell(item.notebookUri, item.cellIndex);
		row.appendChild(header);

		if (expandedExecutionIds.has(item.executionId)) {
			const details = el('div', 'history-details');
			if (!item.succeeded && item.errorTraceback) {
				details.appendChild(el('pre', 'traceback', item.errorTraceback));
			}
			if (item.outputTailLines && item.outputTailLines.length > 0) {
				details.appendChild(el('pre', 'output-tail', item.outputTailLines.join('\n')));
			}
			if (item.hasImageOutput) {
				appendImageGated(details, item.executionId, item.imageByteSize);
			}
			const jump = el('button', 'link-button', 'Go to cell');
			jump.onclick = () => jumpToCell(item.notebookUri, item.cellIndex);
			details.appendChild(jump);
			row.appendChild(details);
		}
		return row;
	}

	function toggleExpanded(executionId) {
		if (expandedExecutionIds.has(executionId)) {
			expandedExecutionIds.delete(executionId);
		} else {
			expandedExecutionIds.add(executionId);
			requestImage(executionId);
		}
		render();
	}

	// Show the thumbnail if it's small enough (or the user opted in for this one);
	// otherwise show a button that loads it on click.
	function appendImageGated(parent, executionId, byteSize) {
		const autoOk = typeof byteSize === 'number' && byteSize <= autoThumbnailMaxBytes;
		if (autoOk || forcedImageExecutionIds.has(executionId)) {
			appendImage(parent, executionId);
			return;
		}
		const sizeLabel = formatBytes(byteSize);
		const button = el('button', 'link-button', sizeLabel ? `Show thumbnail (${sizeLabel})` : 'Show thumbnail');
		button.onclick = () => {
			forcedImageExecutionIds.add(executionId);
			requestImage(executionId);
			render();
		};
		parent.appendChild(button);
	}

	// Append an image element, fetching the data URI on demand.
	function appendImage(parent, executionId) {
		requestImage(executionId);
		const dataUri = imageCache.get(executionId);
		if (dataUri) {
			const img = document.createElement('img');
			img.className = 'output-image';
			img.src = dataUri;
			parent.appendChild(img);
		} else if (dataUri === null) {
			parent.appendChild(el('div', 'image-loading', 'Loading image…'));
		}
	}

	// ---- Live elapsed ticking ----------------------------------------------

	// Repaint the status line ~4×/second while running so the elapsed time ticks
	// without the extension having to post anything.
	setInterval(() => {
		if (latestSnapshot.phase === 'running') {
			renderStatus();
		}
	}, 250);

	// Ask for the first snapshot once the script is live.
	vscode.postMessage({ type: 'ready' });
})();
