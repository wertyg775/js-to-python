import * as path from 'path';
import * as vscode from 'vscode';
import { LENS_SCHEME, PythonLensProvider, extractSourceUri } from './provider';
import { findNearestPyLine, findNearestSourceLine } from './types';

export class SyncManager implements vscode.Disposable {
  private readonly provider: PythonLensProvider;
  private readonly highlightDecoration: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];
  private isSyncing = false;

  constructor(provider: PythonLensProvider) {
    this.provider = provider;
    this.highlightDecoration = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
    });

    this.disposables.push(
      this.highlightDecoration,
      vscode.languages.registerHoverProvider({ scheme: LENS_SCHEME }, {
        provideHover: (doc, position) => this.provideHover(doc, position),
      }),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        this.handleSelectionChange(event);
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => {
        // Clear stale highlights when editors change
        for (const editor of vscode.window.visibleTextEditors) {
          editor.setDecorations(this.highlightDecoration, []);
        }
      })
    );
  }

  private async provideHover(
    doc: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Hover | undefined> {
    const cached = this.provider.getCachedByVirtualUri(doc.uri);
    if (!cached) {
      return undefined;
    }

    const pyLine = position.line + 1;
    const sourceLine = findNearestSourceLine(cached.result.lineMap, pyLine);
    if (sourceLine === undefined) {
      return undefined;
    }

    let sourceDoc = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === cached.sourceUri.toString()
    );
    if (!sourceDoc) {
      try {
        sourceDoc = await vscode.workspace.openTextDocument(cached.sourceUri);
      } catch {
        return undefined;
      }
    }

    const zeroLine = Math.max(0, Math.min(sourceLine - 1, sourceDoc.lineCount - 1));
    const snippet = sourceDoc.lineAt(zeroLine).text.trim();
    const langId = sourceDoc.languageId || 'typescript';
    const fileName = path.basename(cached.sourceUri.path);

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**Original TS/JS** (\`${fileName}:${sourceLine}\`)\n`);
    md.appendCodeblock(snippet || '(blank line)', langId);
    return new vscode.Hover(md);
  }

  private handleSelectionChange(event: vscode.TextEditorSelectionChangeEvent): void {
    if (this.isSyncing) {
      return;
    }

    const cfg = vscode.workspace.getConfiguration('tsPyLens');
    if (!cfg.get<boolean>('syncSelection', true)) {
      return;
    }

    const activeEditor = event.textEditor;
    const activeLine = activeEditor.selection.active.line + 1;

    this.isSyncing = true;
    try {
      if (activeEditor.document.uri.scheme === LENS_SCHEME) {
        // Sync Python view -> TS/JS source editor(s)
        const cached = this.provider.getCachedByVirtualUri(activeEditor.document.uri);
        if (!cached) {
          return;
        }
        const sourceLine = findNearestSourceLine(cached.result.lineMap, activeLine);
        if (sourceLine === undefined) {
          return;
        }
        const targetKey = cached.sourceUri.toString();
        for (const editor of vscode.window.visibleTextEditors) {
          if (editor.document.uri.toString() === targetKey) {
            this.highlightLine(editor, sourceLine - 1);
          }
        }
      } else {
        // Sync TS/JS source editor -> Python view editor(s)
        const cached = this.provider.getCachedBySourceUri(activeEditor.document.uri);
        if (!cached) {
          return;
        }
        const pyLine = findNearestPyLine(cached.result.lineMap, activeLine);
        if (pyLine === undefined) {
          return;
        }
        const sourceKey = activeEditor.document.uri.toString();
        for (const editor of vscode.window.visibleTextEditors) {
          if (editor.document.uri.scheme === LENS_SCHEME) {
            const linked = extractSourceUri(editor.document.uri);
            if (linked && linked.toString() === sourceKey) {
              this.highlightLine(editor, pyLine - 1);
            }
          }
        }
      }
    } finally {
      this.isSyncing = false;
    }
  }

  private highlightLine(editor: vscode.TextEditor, zeroBasedLine: number): void {
    const clamped = Math.max(0, Math.min(zeroBasedLine, editor.document.lineCount - 1));
    const range = new vscode.Range(clamped, 0, clamped, 0);
    editor.setDecorations(this.highlightDecoration, [range]);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
