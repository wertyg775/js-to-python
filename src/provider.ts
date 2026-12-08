import * as path from 'path';
import * as vscode from 'vscode';
import { transpileToPython } from './transpiler';
import { TranspileOptions, TranspileResult } from './types';

export const LENS_SCHEME = 'ts-py-lens';

export const SUPPORTED_LANGUAGES = new Set([
  'typescript',
  'javascript',
  'typescriptreact',
  'javascriptreact',
]);

export function buildVirtualUri(sourceUri: vscode.Uri): vscode.Uri {
  const virtualPath = `${sourceUri.path}.py`;
  return vscode.Uri.from({
    scheme: LENS_SCHEME,
    path: virtualPath,
    query: encodeURIComponent(sourceUri.toString()),
  });
}

export function extractSourceUri(virtualUri: vscode.Uri): vscode.Uri | undefined {
  if (virtualUri.scheme !== LENS_SCHEME || !virtualUri.query) {
    return undefined;
  }
  try {
    return vscode.Uri.parse(decodeURIComponent(virtualUri.query));
  } catch {
    return undefined;
  }
}

export interface CachedTranslation {
  sourceUri: vscode.Uri;
  virtualUri: vscode.Uri;
  result: TranspileResult;
}

export class PythonLensProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  private readonly cache = new Map<string, CachedTranslation>();
  private readonly trackedVirtualUris = new Map<string, vscode.Uri>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.disposables.push(
      this._onDidChange,
      vscode.workspace.onDidChangeTextDocument((event) => {
        const key = event.document.uri.toString();
        const virtualUri = this.trackedVirtualUris.get(key);
        if (!virtualUri) {
          return;
        }
        this.scheduleRefresh(key, virtualUri);
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        const key = doc.uri.toString();
        const virtualUri = this.trackedVirtualUris.get(key);
        if (!virtualUri) {
          return;
        }
        this.clearTimer(key);
        this._onDidChange.fire(virtualUri);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (doc.uri.scheme === LENS_SCHEME) {
          const sourceUri = extractSourceUri(doc.uri);
          if (sourceUri) {
            const key = sourceUri.toString();
            this.clearTimer(key);
            this.trackedVirtualUris.delete(key);
            this.cache.delete(key);
          }
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('tsPyLens')) {
          this.refreshAll();
        }
      })
    );
  }

  private getTranspileOptions(fileName: string): TranspileOptions {
    const cfg = vscode.workspace.getConfiguration('tsPyLens');
    return {
      idiomaticTransforms: cfg.get<boolean>('idiomaticTransforms', true),
      includeTypeHints: cfg.get<boolean>('includeTypeHints', true),
      showOriginalLineComments: cfg.get<boolean>('showOriginalLineComments', false),
      fileName,
    };
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const sourceUri = extractSourceUri(uri);
    if (!sourceUri) {
      return '# Unable to resolve original TS/JS document URI.\n';
    }

    const key = sourceUri.toString();
    this.trackedVirtualUris.set(key, uri);

    let sourceText: string;
    const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (openDoc) {
      sourceText = openDoc.getText();
    } else {
      try {
        const bytes = await vscode.workspace.fs.readFile(sourceUri);
        sourceText = Buffer.from(bytes).toString('utf8');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return `# Failed to read source file: ${msg}\n`;
      }
    }

    const fileName = path.basename(sourceUri.path) || 'input.ts';
    const options = this.getTranspileOptions(fileName);
    const result = transpileToPython(sourceText, options);

    this.cache.set(key, {
      sourceUri,
      virtualUri: uri,
      result,
    });

    if (!result.code.trim()) {
      return `# Empty TS/JS file: ${fileName}\n`;
    }

    return result.code;
  }

  getCachedByVirtualUri(virtualUri: vscode.Uri): CachedTranslation | undefined {
    const sourceUri = extractSourceUri(virtualUri);
    if (!sourceUri) {
      return undefined;
    }
    return this.cache.get(sourceUri.toString());
  }

  getCachedBySourceUri(sourceUri: vscode.Uri): CachedTranslation | undefined {
    return this.cache.get(sourceUri.toString());
  }

  refreshAll(): void {
    for (const virtualUri of this.trackedVirtualUris.values()) {
      this._onDidChange.fire(virtualUri);
    }
  }

  private scheduleRefresh(key: string, virtualUri: vscode.Uri): void {
    this.clearTimer(key);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      this._onDidChange.fire(virtualUri);
    }, 150);
    this.debounceTimers.set(key, timer);
  }

  private clearTimer(key: string): void {
    const existing = this.debounceTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.debounceTimers.delete(key);
    }
  }

  dispose(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
