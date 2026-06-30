// -----------------------------------------------------------------------------
// Shared view model
//
// The execution engine (executionTracker.ts) produces these plain, serialisable
// shapes; the views (status bar, webview panel) only ever read them. Keeping the
// model free of `vscode.*` types means the webview can receive it verbatim over
// postMessage, and new views can be added without touching the engine.
// -----------------------------------------------------------------------------

export type ExecutionPhase = 'idle' | 'running' | 'finished';

// The cell that is executing right now.
export interface RunningCellSnapshot {
	executionId: string; // matches the engine's execution (for image lookup)
	notebookUri: string;
	cellIndex: number; // 0-based position in the notebook
	label: string; // "<nearest header> › <last code line>"
	header?: string; // full section header (untruncated)
	lastCodeLine?: string; // full last line of source (untruncated)
	executionOrder?: number; // the kernel's In[N], once known
	startTimestampMs: number; // views compute live elapsed from this themselves
	hasOutput: boolean;
	outputTailLines: string[]; // last few lines of text output, for preview
	hasImageOutput: boolean; // whether an image output exists (fetched on demand)
	imageByteSize?: number; // raw byte size of the latest image, for the auto/click threshold
	codeSample?: string; // head…tail excerpt of the cell source, for the panel
}

// A cell that has finished, retained in the run history.
export interface FinishedCellSnapshot {
	executionId: string; // unique per execution (for history keys + image lookup)
	notebookUri: string;
	cellIndex: number;
	label: string;
	succeeded: boolean;
	durationMs: number;
	hasOutput: boolean;
	finishedAtMs: number;
	errorSummary?: string; // "ExceptionName: message" when failed
	errorTraceback?: string; // full, ANSI-stripped traceback when failed
	outputTailLines: string[];
	hasImageOutput: boolean;
	imageByteSize?: number; // raw byte size of the latest image, for the auto/click threshold
	codeSample?: string; // head…tail excerpt of the cell source, for the panel
}

// Everything a view needs to render, in one snapshot.
export interface ExecutionStateSnapshot {
	phase: ExecutionPhase;
	notebookName?: string;
	running?: RunningCellSnapshot;
	history: FinishedCellSnapshot[]; // newest first
}

// -------------------------------------------------------------------------
// Messages exchanged with the webview
// -------------------------------------------------------------------------

// Extension → webview.
export type ExtensionToWebviewMessage =
	| { type: 'state'; snapshot: ExecutionStateSnapshot; autoThumbnailMaxBytes: number }
	| { type: 'image'; executionId: string; dataUri: string | undefined };

// Webview → extension.
export type WebviewToExtensionMessage =
	| { type: 'ready' }
	| { type: 'jumpToCell'; notebookUri: string; cellIndex: number }
	| { type: 'requestImage'; executionId: string };
