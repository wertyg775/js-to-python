import * as vscode from 'vscode';
import {
  LENS_SCHEME,
  PythonLensProvider,
  SUPPORTED_LANGUAGES,
  buildVirtualUri,
  extractSourceUri,
} from './provider';
import { SyncManager } from './sync';
import { findNearestPyLine, findNearestSourceLine } from './types';

async function openPythonView(
  provider: PythonLensProvider,
  viewColumn: vscode.ViewColumn
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Open a TypeScript or JavaScript file first.');
    return;
  }

  if (editor.document.uri.scheme === LENS_SCHEME) {
    vscode.window.showInformationMessage('Already viewing the Python translation.');
    return;
  }

  if (!SUPPORTED_LANGUAGES.has(editor.document.languageId)) {
    vscode.window.showWarningMessage(
      `TS/JS Python Lens supports TypeScript and JavaScript files (current: ${editor.document.languageId}).`
    );
    return;
  }

  const sourceLine = editor.selection.active.line + 1;
  const virtualUri = buildVirtualUri(editor.document.uri);
  const doc = await vscode.workspace.openTextDocument(virtualUri);
  await vscode.languages.setTextDocumentLanguage(doc, 'python');

  const pyEditor = await vscode.window.showTextDocument(doc, {
    viewColumn,
    preview: false,
    preserveFocus: viewColumn === vscode.ViewColumn.Beside,
  });

  // Scroll the opened Python view to match the current cursor line
  const cached = provider.getCachedByVirtualUri(virtualUri);
  if (cached) {
    const pyLine = findNearestPyLine(cached.result.lineMap, sourceLine);
    if (pyLine !== undefined) {
      const zeroLine = Math.max(0, Math.min(pyLine - 1, pyEditor.document.lineCount - 1));
      const pos = new vscode.Position(zeroLine, 0);
      pyEditor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }
  }
}

async function jumpToSource(provider: PythonLensProvider): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== LENS_SCHEME) {
    vscode.window.showInformationMessage('Focus a TS/JS Python Lens view to jump to its source.');
    return;
  }

  const sourceUri = extractSourceUri(editor.document.uri);
  if (!sourceUri) {
    return;
  }

  const pyLine = editor.selection.active.line + 1;
  const cached = provider.getCachedByVirtualUri(editor.document.uri);
  const sourceLine = cached ? findNearestSourceLine(cached.result.lineMap, pyLine) : 1;

  const sourceDoc = await vscode.workspace.openTextDocument(sourceUri);
  const targetEditor = await vscode.window.showTextDocument(sourceDoc, {
    viewColumn: vscode.ViewColumn.One,
    preserveFocus: false,
  });

  if (sourceLine !== undefined) {
    const zeroLine = Math.max(0, Math.min(sourceLine - 1, targetEditor.document.lineCount - 1));
    const pos = new vscode.Position(zeroLine, 0);
    targetEditor.selection = new vscode.Selection(pos, pos);
    targetEditor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new PythonLensProvider();
  const syncManager = new SyncManager(provider);

  context.subscriptions.push(
    provider,
    syncManager,
    vscode.workspace.registerTextDocumentContentProvider(LENS_SCHEME, provider),
    vscode.commands.registerCommand('tsPyLens.openBeside', () =>
      openPythonView(provider, vscode.ViewColumn.Beside)
    ),
    vscode.commands.registerCommand('tsPyLens.openInPlace', () =>
      openPythonView(provider, vscode.ViewColumn.Active)
    ),
    vscode.commands.registerCommand('tsPyLens.jumpToSource', () => jumpToSource(provider))
  );
}

export function deactivate(): void {
  // Handled by context.subscriptions
}
