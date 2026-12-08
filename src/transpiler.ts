import * as ts from 'typescript';
import { LineMap, TranspileOptions, TranspileResult } from './types';

const PYTHON_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

interface EmittedLine {
  text: string;
  sourceLine?: number;
}

class LineEmitter {
  private lines: EmittedLine[] = [];
  private indentLevel = 0;
  private readonly showOriginalLineComments: boolean;

  constructor(showOriginalLineComments: boolean) {
    this.showOriginalLineComments = showOriginalLineComments;
  }

  get currentIndent(): string {
    return '    '.repeat(this.indentLevel);
  }

  indent(): void {
    this.indentLevel += 1;
  }

  dedent(): void {
    if (this.indentLevel > 0) {
      this.indentLevel -= 1;
    }
  }

  emit(text: string, sourceLine?: number): void {
    const lineParts = text.split('\n');
    for (let i = 0; i < lineParts.length; i++) {
      const part = lineParts[i];
      if (part.trim().length === 0) {
        this.lines.push({ text: '', sourceLine });
      } else {
        let formatted = `${this.currentIndent}${part}`;
        if (this.showOriginalLineComments && sourceLine !== undefined && i === 0) {
          formatted += `  # L${sourceLine}`;
        }
        this.lines.push({ text: formatted, sourceLine });
      }
    }
  }

  emitBlank(): void {
    if (this.lines.length === 0) {
      return;
    }
    if (this.lines[this.lines.length - 1].text !== '') {
      this.lines.push({ text: '' });
    }
  }

  get length(): number {
    return this.lines.length;
  }

  /**
   * Insert captured lines right before a given index (used for hoisted callbacks).
   */
  insertBefore(index: number, extra: EmittedLine[]): void {
    this.lines.splice(index, 0, ...extra);
  }

  takeFrom(index: number): EmittedLine[] {
    return this.lines.splice(index);
  }

  build(): TranspileResult {
    // Trim trailing blank lines
    while (this.lines.length > 0 && this.lines[this.lines.length - 1].text === '') {
      this.lines.pop();
    }

    const pyToSource = new Map<number, number>();
    const sourceToPy = new Map<number, number[]>();
    const outLines: string[] = [];

    for (let i = 0; i < this.lines.length; i++) {
      const pyLine = i + 1;
      const entry = this.lines[i];
      outLines.push(entry.text);
      if (entry.sourceLine !== undefined) {
        pyToSource.set(pyLine, entry.sourceLine);
        const existing = sourceToPy.get(entry.sourceLine);
        if (existing) {
          existing.push(pyLine);
        } else {
          sourceToPy.set(entry.sourceLine, [pyLine]);
        }
      }
    }

    const lineMap: LineMap = { pyToSource, sourceToPy };
    return {
      code: outLines.length > 0 ? `${outLines.join('\n')}\n` : '',
      lineMap,
    };
  }
}

interface PendingHoist {
  name: string;
  node: ts.ArrowFunction | ts.FunctionExpression;
  sourceLine: number;
}

function inferScriptKind(fileName: string): ts.ScriptKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.tsx')) {
    return ts.ScriptKind.TSX;
  }
  if (lower.endsWith('.jsx')) {
    return ts.ScriptKind.JSX;
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function escapePyIdent(name: string): string {
  if (name.startsWith('#')) {
    name = `_${name.slice(1)}`;
  }
  if (PYTHON_KEYWORDS.has(name)) {
    return `${name}_`;
  }
  return name;
}

function quotePythonString(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

function formatModulePath(specifier: string): { pyModule: string; needsComment: boolean } {
  const stripped = specifier.replace(/\.(m|c)?(ts|tsx|js|jsx)$/i, '');

  // Handle relative paths like ./foo/bar or ../../utils
  if (stripped.startsWith('.')) {
    let dots = '';
    let rest = stripped;
    if (rest.startsWith('./')) {
      dots = '.';
      rest = rest.slice(2);
    } else {
      while (rest.startsWith('../')) {
        dots += '.';
        rest = rest.slice(3);
      }
      dots += '.';
    }
    const segments = rest
      .split('/')
      .filter((s) => s.length > 0 && s !== '.')
      .map(sanitizeModuleSegment);
    const pyModule = `${dots}${segments.join('.')}`;
    return { pyModule, needsComment: segments.some((s, idx) => s !== rest.split('/').filter(Boolean)[idx]) };
  }

  // Package specifier like @scope/pkg/sub or node:fs
  const cleaned = stripped.replace(/^@/, '').replace(/:/g, '_');
  const rawSegments = cleaned.split('/').filter(Boolean);
  const pySegments = rawSegments.map(sanitizeModuleSegment);
  const pyModule = pySegments.join('.');
  const needsComment = specifier !== pyModule;
  return { pyModule: pyModule || '_module', needsComment };
}

function sanitizeModuleSegment(segment: string): string {
  let out = segment.replace(/[^A-Za-z0-9_]/g, '_');
  if (/^[0-9]/.test(out)) {
    out = `_${out}`;
  }
  if (PYTHON_KEYWORDS.has(out)) {
    out = `${out}_`;
  }
  return out || '_';
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === kind));
}

class TsToPythonTranspiler {
  private readonly sourceFile: ts.SourceFile;
  private readonly sourceText: string;
  private readonly idiomatic: boolean;
  private readonly includeTypeHints: boolean;
  private readonly emitter: LineEmitter;
  private readonly emittedCommentStarts = new Set<number>();
  private hoistCounter = 0;
  private pendingHoists: PendingHoist[] = [];
  private tempCounter = 0;

  constructor(sourceCode: string, options: TranspileOptions) {
    const fileName = options.fileName ?? 'input.ts';
    this.sourceText = sourceCode;
    this.sourceFile = ts.createSourceFile(
      fileName,
      sourceCode,
      ts.ScriptTarget.Latest,
      true,
      inferScriptKind(fileName)
    );
    this.idiomatic = options.idiomaticTransforms ?? true;
    this.includeTypeHints = options.includeTypeHints ?? true;
    this.emitter = new LineEmitter(options.showOriginalLineComments ?? false);
  }

  transpile(): TranspileResult {
    for (let i = 0; i < this.sourceFile.statements.length; i++) {
      const stmt = this.sourceFile.statements[i];
      if (i > 0 && this.shouldAddBlankLine(this.sourceFile.statements[i - 1], stmt)) {
        this.emitter.emitBlank();
      }
      this.visitStatement(stmt);
    }

    // Emit any trailing comments at end of file
    this.emitLeadingComments(this.sourceFile.endOfFileToken);

    return this.emitter.build();
  }

  private getLine(node: ts.Node): number {
    const pos = node.getStart(this.sourceFile);
    return this.sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  }

  private getLineAtPos(pos: number): number {
    return this.sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  }

  private shouldAddBlankLine(prev: ts.Statement, curr: ts.Statement): boolean {
    const blockKinds = new Set<ts.SyntaxKind>([
      ts.SyntaxKind.FunctionDeclaration,
      ts.SyntaxKind.ClassDeclaration,
      ts.SyntaxKind.InterfaceDeclaration,
      ts.SyntaxKind.EnumDeclaration,
      ts.SyntaxKind.TypeAliasDeclaration,
      ts.SyntaxKind.ModuleDeclaration,
    ]);
    if (blockKinds.has(prev.kind) || blockKinds.has(curr.kind)) {
      return true;
    }
    if (ts.isImportDeclaration(prev) && !ts.isImportDeclaration(curr)) {
      return true;
    }
    // Preserve intentional blank lines from original source
    const prevEndLine = this.getLineAtPos(prev.getEnd());
    const currStartLine = this.getLine(curr);
    return currStartLine - prevEndLine >= 2;
  }

  private emitLeadingComments(node: ts.Node): void {
    const fullStart = node.getFullStart();
    const ranges = ts.getLeadingCommentRanges(this.sourceText, fullStart);
    if (!ranges || ranges.length === 0) {
      return;
    }

    for (const range of ranges) {
      if (this.emittedCommentStarts.has(range.pos)) {
        continue;
      }
      this.emittedCommentStarts.add(range.pos);
      const raw = this.sourceText.slice(range.pos, range.end);
      const line = this.getLineAtPos(range.pos);

      if (range.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
        const body = raw.slice(2).trimEnd();
        this.emitter.emit(body.length > 0 ? `#${body.startsWith(' ') ? body : ` ${body}`}` : '#', line);
      } else {
        // Multi-line or JSDoc comment
        const inner = raw.slice(2, -2);
        const lines = inner.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          let cleaned = lines[idx].trim();
          if (cleaned.startsWith('*')) {
            cleaned = cleaned.slice(1).trim();
          }
          if ((idx === 0 || idx === lines.length - 1) && cleaned.length === 0) {
            continue;
          }
          this.emitter.emit(cleaned.length > 0 ? `# ${cleaned}` : '#', line + idx);
        }
      }
    }
  }

  private withHoistScope(action: () => void): void {
    const savedHoists = this.pendingHoists;
    this.pendingHoists = [];
    const startIdx = this.emitter.length;

    action();

    const collected = this.pendingHoists;
    this.pendingHoists = savedHoists;

    if (collected.length > 0) {
      const statementLines = this.emitter.takeFrom(startIdx);
      for (const hoist of collected) {
        this.emitFunctionLike(hoist.name, hoist.node, hoist.sourceLine);
      }
      this.emitter.insertBefore(this.emitter.length, statementLines);
    }
  }

  // ==================== Statements ====================

  private visitStatement(stmt: ts.Statement): void {
    this.emitLeadingComments(stmt);

    this.withHoistScope(() => {
      if (ts.isImportDeclaration(stmt)) {
        this.visitImportDeclaration(stmt);
      } else if (ts.isExportDeclaration(stmt)) {
        this.visitExportDeclaration(stmt);
      } else if (ts.isExportAssignment(stmt)) {
        this.visitExportAssignment(stmt);
      } else if (ts.isVariableStatement(stmt)) {
        this.visitVariableStatement(stmt);
      } else if (ts.isFunctionDeclaration(stmt)) {
        this.visitFunctionDeclaration(stmt);
      } else if (ts.isClassDeclaration(stmt)) {
        this.visitClassDeclaration(stmt);
      } else if (ts.isInterfaceDeclaration(stmt)) {
        this.visitInterfaceDeclaration(stmt);
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        this.visitTypeAliasDeclaration(stmt);
      } else if (ts.isEnumDeclaration(stmt)) {
        this.visitEnumDeclaration(stmt);
      } else if (ts.isModuleDeclaration(stmt)) {
        this.visitModuleDeclaration(stmt);
      } else if (ts.isIfStatement(stmt)) {
        this.visitIfStatement(stmt);
      } else if (ts.isForOfStatement(stmt)) {
        this.visitForOfStatement(stmt);
      } else if (ts.isForInStatement(stmt)) {
        this.visitForInStatement(stmt);
      } else if (ts.isForStatement(stmt)) {
        this.visitForStatement(stmt);
      } else if (ts.isWhileStatement(stmt)) {
        this.visitWhileStatement(stmt);
      } else if (ts.isDoStatement(stmt)) {
        this.visitDoStatement(stmt);
      } else if (ts.isSwitchStatement(stmt)) {
        this.visitSwitchStatement(stmt);
      } else if (ts.isTryStatement(stmt)) {
        this.visitTryStatement(stmt);
      } else if (ts.isReturnStatement(stmt)) {
        this.visitReturnStatement(stmt);
      } else if (ts.isThrowStatement(stmt)) {
        this.visitThrowStatement(stmt);
      } else if (ts.isBreakStatement(stmt)) {
        this.emitter.emit('break', this.getLine(stmt));
      } else if (ts.isContinueStatement(stmt)) {
        this.emitter.emit('continue', this.getLine(stmt));
      } else if (ts.isExpressionStatement(stmt)) {
        this.visitExpressionStatement(stmt);
      } else if (ts.isBlock(stmt)) {
        this.visitBlockStatements(stmt.statements);
      } else if (ts.isEmptyStatement(stmt)) {
        // Ignore stray semicolons
      } else if (ts.isLabeledStatement(stmt)) {
        this.emitter.emit(`# label: ${stmt.label.text}`, this.getLine(stmt));
        this.visitStatement(stmt.statement);
      } else if (stmt.kind === ts.SyntaxKind.DebuggerStatement) {
        this.emitter.emit('breakpoint()', this.getLine(stmt));
      } else {
        const snippet = stmt.getText(this.sourceFile).split('\n')[0];
        this.emitter.emit(`# [unsupported] ${snippet}`, this.getLine(stmt));
      }
    });
  }

  private visitBlockStatements(statements: ts.NodeArray<ts.Statement> | readonly ts.Statement[]): void {
    if (statements.length === 0) {
      this.emitter.emit('pass');
      return;
    }
    for (let i = 0; i < statements.length; i++) {
      if (i > 0 && this.shouldAddBlankLine(statements[i - 1], statements[i])) {
        this.emitter.emitBlank();
      }
      this.visitStatement(statements[i]);
    }
  }

  private visitImportDeclaration(stmt: ts.ImportDeclaration): void {
    const line = this.getLine(stmt);
    const specifier = ts.isStringLiteral(stmt.moduleSpecifier)
      ? stmt.moduleSpecifier.text
      : stmt.moduleSpecifier.getText(this.sourceFile);
    const { pyModule, needsComment } = formatModulePath(specifier);
    const clause = stmt.importClause;

    if (!clause) {
      this.emitter.emit(`# import ${quotePythonString(specifier)}`, line);
      return;
    }

    const typeSuffix = clause.isTypeOnly ? '  # type-only' : '';
    const originComment = needsComment && !clause.isTypeOnly ? `  # from ${quotePythonString(specifier)}` : '';
    const importedNames: string[] = [];

    if (clause.name) {
      importedNames.push(escapePyIdent(clause.name.text));
    }

    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        const alias = escapePyIdent(clause.namedBindings.name.text);
        if (importedNames.length > 0) {
          this.emitter.emit(`from ${pyModule} import ${importedNames.join(', ')}${typeSuffix}`, line);
        }
        if (pyModule.startsWith('.')) {
          this.emitter.emit(`from ${pyModule} import *  # as ${alias}${typeSuffix}`, line);
        } else {
          this.emitter.emit(`import ${pyModule} as ${alias}${typeSuffix || originComment}`, line);
        }
        return;
      }

      if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const local = escapePyIdent(el.name.text);
          if (el.propertyName) {
            const orig = escapePyIdent(el.propertyName.text);
            importedNames.push(`${orig} as ${local}`);
          } else {
            importedNames.push(local);
          }
        }
      }
    }

    if (importedNames.length === 0) {
      this.emitter.emit(`# import ${quotePythonString(specifier)}`, line);
    } else {
      this.emitter.emit(
        `from ${pyModule} import ${importedNames.join(', ')}${typeSuffix || originComment}`,
        line
      );
    }
  }

  private visitExportDeclaration(stmt: ts.ExportDeclaration): void {
    const line = this.getLine(stmt);
    if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const { pyModule } = formatModulePath(stmt.moduleSpecifier.text);
      if (!stmt.exportClause) {
        this.emitter.emit(`from ${pyModule} import *  # re-export`, line);
      } else if (ts.isNamespaceExport(stmt.exportClause)) {
        const alias = escapePyIdent(stmt.exportClause.name.text);
        this.emitter.emit(`import ${pyModule} as ${alias}  # re-export`, line);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        const items = stmt.exportClause.elements.map((el) => {
          const name = escapePyIdent(el.name.text);
          return el.propertyName ? `${escapePyIdent(el.propertyName.text)} as ${name}` : name;
        });
        this.emitter.emit(`from ${pyModule} import ${items.join(', ')}  # re-export`, line);
      }
      return;
    }

    if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      const names = stmt.exportClause.elements.map((el) => quotePythonString(el.name.text));
      this.emitter.emit(`__all__ = [${names.join(', ')}]`, line);
    }
  }

  private visitExportAssignment(stmt: ts.ExportAssignment): void {
    const line = this.getLine(stmt);
    const expr = this.translateExpression(stmt.expression);
    this.emitter.emit(`__default__ = ${expr}  # export default`, line);
  }

  private visitVariableStatement(stmt: ts.VariableStatement): void {
    const line = this.getLine(stmt);
    for (const decl of stmt.declarationList.declarations) {
      const declLine = this.getLine(decl) || line;

      // Special case: const fn = (...) => { ... } or const fn = function(...) { ... }
      if (
        ts.isIdentifier(decl.name) &&
        decl.initializer &&
        (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
      ) {
        const fnName = escapePyIdent(decl.name.text);
        this.emitFunctionLike(fnName, decl.initializer, declLine);
        continue;
      }

      if (ts.isIdentifier(decl.name)) {
        const name = escapePyIdent(decl.name.text);
        const typeHint = this.includeTypeHints && decl.type ? `: ${this.translateType(decl.type)}` : '';
        if (decl.initializer) {
          const rhs = this.translateExpression(decl.initializer);
          this.emitter.emit(`${name}${typeHint} = ${rhs}`, declLine);
        } else {
          this.emitter.emit(`${name}${typeHint} = None`, declLine);
        }
      } else if (ts.isArrayBindingPattern(decl.name)) {
        const rhs = decl.initializer ? this.translateExpression(decl.initializer) : 'None';
        const targets = decl.name.elements.map((el) => {
          if (ts.isOmittedExpression(el)) {
            return '_';
          }
          const prefix = el.dotDotDotToken ? '*' : '';
          return `${prefix}${this.bindingNameToTarget(el.name)}`;
        });
        this.emitter.emit(`${targets.join(', ')} = ${rhs}`, declLine);
      } else if (ts.isObjectBindingPattern(decl.name)) {
        const rhs = decl.initializer ? this.translateExpression(decl.initializer) : '{}';
        this.emitObjectDestructuring(decl.name, rhs, declLine);
      }
    }
  }

  private emitObjectDestructuring(pattern: ts.ObjectBindingPattern, rhsExpr: string, line: number): void {
    // Use rhs directly if it's a simple identifier/property access; otherwise assign to a temp var
    const isSimple = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(rhsExpr);
    let sourceRef = rhsExpr;
    if (!isSimple) {
      this.tempCounter += 1;
      sourceRef = `_obj_${this.tempCounter}`;
      this.emitter.emit(`${sourceRef} = ${rhsExpr}`, line);
    }

    const usedKeys: string[] = [];
    for (const el of pattern.elements) {
      if (el.dotDotDotToken && ts.isIdentifier(el.name)) {
        const restName = escapePyIdent(el.name.text);
        const excluded = usedKeys.map((k) => quotePythonString(k)).join(', ');
        this.emitter.emit(
          `${restName} = {k: v for k, v in ${sourceRef}.items() if k not in {${excluded}}}`,
          line
        );
        continue;
      }

      const keyName = el.propertyName
        ? this.propertyNameToString(el.propertyName)
        : ts.isIdentifier(el.name)
          ? el.name.text
          : '';
      usedKeys.push(keyName);
      const keyLiteral = quotePythonString(keyName);

      const access = el.initializer
        ? `${sourceRef}.get(${keyLiteral}, ${this.translateExpression(el.initializer)})`
        : `${sourceRef}[${keyLiteral}]`;

      if (ts.isIdentifier(el.name)) {
        this.emitter.emit(`${escapePyIdent(el.name.text)} = ${access}`, line);
      } else if (ts.isObjectBindingPattern(el.name)) {
        this.emitObjectDestructuring(el.name, access, line);
      } else if (ts.isArrayBindingPattern(el.name)) {
        const targets = el.name.elements.map((sub) =>
          ts.isOmittedExpression(sub) ? '_' : `${sub.dotDotDotToken ? '*' : ''}${this.bindingNameToTarget(sub.name)}`
        );
        this.emitter.emit(`${targets.join(', ')} = ${access}`, line);
      }
    }
  }

  private bindingNameToTarget(name: ts.BindingName): string {
    if (ts.isIdentifier(name)) {
      return escapePyIdent(name.text);
    }
    if (ts.isArrayBindingPattern(name)) {
      const inner = name.elements.map((el) =>
        ts.isOmittedExpression(el) ? '_' : `${el.dotDotDotToken ? '*' : ''}${this.bindingNameToTarget(el.name)}`
      );
      return `(${inner.join(', ')})`;
    }
    this.tempCounter += 1;
    return `_arg_${this.tempCounter}`;
  }

  private visitFunctionDeclaration(stmt: ts.FunctionDeclaration): void {
    const line = this.getLine(stmt);
    const name = stmt.name ? escapePyIdent(stmt.name.text) : '_anonymous';
    this.emitFunctionLike(name, stmt, line);
  }

  private emitFunctionLike(
    name: string,
    fn: ts.FunctionLikeDeclaration,
    line: number,
    options?: { isMethod?: boolean; isStatic?: boolean; decorator?: string }
  ): void {
    const isAsync = hasModifier(fn, ts.SyntaxKind.AsyncKeyword);
    const { params, preamble } = this.translateParameters(fn.parameters, Boolean(options?.isMethod && !options?.isStatic));
    const retType = this.includeTypeHints && fn.type ? ` -> ${this.translateType(fn.type)}` : '';

    if (options?.decorator) {
      this.emitter.emit(options.decorator, line);
    } else if (options?.isStatic) {
      this.emitter.emit('@staticmethod', line);
    }

    const prefix = isAsync ? 'async def' : 'def';
    if (!fn.body) {
      this.emitter.emit(`${prefix} ${name}(${params.join(', ')})${retType}: ...`, line);
      return;
    }

    this.emitter.emit(`${prefix} ${name}(${params.join(', ')})${retType}:`, line);
    this.emitter.indent();

    for (const pre of preamble) {
      pre();
    }

    if (ts.isBlock(fn.body)) {
      if (fn.body.statements.length === 0 && preamble.length === 0) {
        this.emitter.emit('pass', line);
      } else {
        for (let i = 0; i < fn.body.statements.length; i++) {
          if (i > 0 && this.shouldAddBlankLine(fn.body.statements[i - 1], fn.body.statements[i])) {
            this.emitter.emitBlank();
          }
          this.visitStatement(fn.body.statements[i]);
        }
      }
    } else {
      // Expression-bodied arrow function
      this.withHoistScope(() => {
        const expr = this.translateExpression(fn.body as ts.Expression);
        this.emitter.emit(`return ${expr}`, this.getLine(fn.body!));
      });
    }

    this.emitter.dedent();
  }

  private translateParameters(
    parameters: ts.NodeArray<ts.ParameterDeclaration>,
    includeSelf: boolean
  ): { params: string[]; preamble: Array<() => void> } {
    const params: string[] = includeSelf ? ['self'] : [];
    const preamble: Array<() => void> = [];

    for (let i = 0; i < parameters.length; i++) {
      const p = parameters[i];
      // Skip TypeScript `this` fake parameter
      if (ts.isIdentifier(p.name) && p.name.text === 'this') {
        continue;
      }

      const isRest = Boolean(p.dotDotDotToken);
      const star = isRest ? '*' : '';
      let paramName: string;

      if (ts.isIdentifier(p.name)) {
        paramName = escapePyIdent(p.name.text);
      } else if (ts.isObjectBindingPattern(p.name)) {
        paramName = parameters.length === 1 ? 'props' : `arg_${i + 1}`;
        const pattern = p.name;
        const pLine = this.getLine(p);
        preamble.push(() => this.emitObjectDestructuring(pattern, paramName, pLine));
      } else {
        paramName = `arg_${i + 1}`;
        const pattern = p.name;
        const pLine = this.getLine(p);
        preamble.push(() => {
          const targets = pattern.elements.map((el) =>
            ts.isOmittedExpression(el) ? '_' : `${el.dotDotDotToken ? '*' : ''}${this.bindingNameToTarget(el.name)}`
          );
          this.emitter.emit(`${targets.join(', ')} = ${paramName}`, pLine);
        });
      }

      let typeStr = '';
      if (this.includeTypeHints && p.type) {
        let t = this.translateType(p.type);
        // For rest params (`...args: number[]`), Python `*args: float` annotates the element type
        if (isRest && t.startsWith('list[') && t.endsWith(']')) {
          t = t.slice(5, -1);
        }
        if (p.questionToken && !p.initializer && !t.includes('None')) {
          t = `${t} | None`;
        }
        typeStr = `: ${t}`;
      }

      let defaultStr = '';
      if (p.initializer) {
        defaultStr = ` = ${this.translateExpression(p.initializer)}`;
      } else if (p.questionToken && !isRest) {
        defaultStr = ' = None';
      }

      params.push(`${star}${paramName}${typeStr}${defaultStr}`);
    }

    return { params, preamble };
  }

  private visitClassDeclaration(stmt: ts.ClassDeclaration): void {
    const line = this.getLine(stmt);
    const name = stmt.name ? escapePyIdent(stmt.name.text) : '_AnonymousClass';
    const bases: string[] = [];
    const impls: string[] = [];

    if (stmt.heritageClauses) {
      for (const clause of stmt.heritageClauses) {
        if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
          for (const t of clause.types) {
            bases.push(this.translateExpression(t.expression));
          }
        } else if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
          for (const t of clause.types) {
            impls.push(t.expression.getText(this.sourceFile));
          }
        }
      }
    }

    const basePart = bases.length > 0 ? `(${bases.join(', ')})` : '';
    const implComment = impls.length > 0 ? `  # implements ${impls.join(', ')}` : '';
    this.emitter.emit(`class ${name}${basePart}:${implComment}`, line);
    this.emitter.indent();

    if (stmt.members.length === 0) {
      this.emitter.emit('pass', line);
      this.emitter.dedent();
      return;
    }

    let emittedAny = false;
    for (let i = 0; i < stmt.members.length; i++) {
      const member = stmt.members[i];
      if (emittedAny && (ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member))) {
        this.emitter.emitBlank();
      }
      this.emitLeadingComments(member);
      const memberLine = this.getLine(member);

      if (ts.isPropertyDeclaration(member)) {
        const propName = this.propertyNameToPyIdent(member.name);
        const typeHint = this.includeTypeHints && member.type ? `: ${this.translateType(member.type)}` : '';
        if (member.initializer) {
          this.emitter.emit(`${propName}${typeHint} = ${this.translateExpression(member.initializer)}`, memberLine);
        } else if (typeHint) {
          this.emitter.emit(`${propName}${typeHint}`, memberLine);
        } else {
          this.emitter.emit(`${propName} = None`, memberLine);
        }
        emittedAny = true;
      } else if (ts.isConstructorDeclaration(member)) {
        this.emitConstructor(member, memberLine);
        emittedAny = true;
      } else if (ts.isMethodDeclaration(member)) {
        const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
        const methodName = this.propertyNameToPyIdent(member.name);
        this.emitFunctionLike(methodName, member, memberLine, { isMethod: true, isStatic });
        emittedAny = true;
      } else if (ts.isGetAccessorDeclaration(member)) {
        const propName = this.propertyNameToPyIdent(member.name);
        this.emitFunctionLike(propName, member, memberLine, { isMethod: true, decorator: '@property' });
        emittedAny = true;
      } else if (ts.isSetAccessorDeclaration(member)) {
        const propName = this.propertyNameToPyIdent(member.name);
        this.emitFunctionLike(propName, member, memberLine, { isMethod: true, decorator: `@${propName}.setter` });
        emittedAny = true;
      } else if (ts.isClassStaticBlockDeclaration(member)) {
        this.emitter.emit('# static block', memberLine);
        this.visitBlockStatements(member.body.statements);
        emittedAny = true;
      }
    }

    if (!emittedAny) {
      this.emitter.emit('pass', line);
    }
    this.emitter.dedent();
  }

  private emitConstructor(ctor: ts.ConstructorDeclaration, line: number): void {
    const { params, preamble } = this.translateParameters(ctor.parameters, true);

    // Handle TypeScript parameter properties (e.g., `constructor(public name: string)`)
    const paramProps: Array<{ propName: string; paramName: string; line: number }> = [];
    for (const p of ctor.parameters) {
      if (
        ts.isIdentifier(p.name) &&
        (hasModifier(p, ts.SyntaxKind.PublicKeyword) ||
          hasModifier(p, ts.SyntaxKind.PrivateKeyword) ||
          hasModifier(p, ts.SyntaxKind.ProtectedKeyword) ||
          hasModifier(p, ts.SyntaxKind.ReadonlyKeyword))
      ) {
        const paramName = escapePyIdent(p.name.text);
        paramProps.push({ propName: paramName, paramName, line: this.getLine(p) });
      }
    }

    const retType = this.includeTypeHints ? ' -> None' : '';
    this.emitter.emit(`def __init__(${params.join(', ')})${retType}:`, line);
    this.emitter.indent();

    for (const pre of preamble) {
      pre();
    }

    for (const pp of paramProps) {
      this.emitter.emit(`self.${pp.propName} = ${pp.paramName}`, pp.line);
    }

    if (!ctor.body) {
      if (preamble.length === 0 && paramProps.length === 0) {
        this.emitter.emit('...', line);
      }
    } else if (ctor.body.statements.length === 0 && preamble.length === 0 && paramProps.length === 0) {
      this.emitter.emit('pass', line);
    } else {
      for (const s of ctor.body.statements) {
        this.visitStatement(s);
      }
    }

    this.emitter.dedent();
  }

  private visitInterfaceDeclaration(stmt: ts.InterfaceDeclaration): void {
    const line = this.getLine(stmt);
    const name = escapePyIdent(stmt.name.text);
    const bases: string[] = [];

    if (stmt.heritageClauses) {
      for (const clause of stmt.heritageClauses) {
        for (const t of clause.types) {
          bases.push(this.translateExpression(t.expression));
        }
      }
    }
    bases.push('Protocol');

    this.emitter.emit(`class ${name}(${bases.join(', ')}):`, line);
    this.emitter.indent();

    if (stmt.members.length === 0) {
      this.emitter.emit('pass', line);
      this.emitter.dedent();
      return;
    }

    for (const member of stmt.members) {
      this.emitLeadingComments(member);
      const mLine = this.getLine(member);

      if (ts.isPropertySignature(member)) {
        const propName = this.propertyNameToPyIdent(member.name);
        let typeStr = member.type ? this.translateType(member.type) : 'Any';
        if (member.questionToken && !typeStr.includes('None')) {
          typeStr = `${typeStr} | None`;
        }
        const optDefault = member.questionToken ? ' = None' : '';
        this.emitter.emit(`${propName}: ${typeStr}${optDefault}`, mLine);
      } else if (ts.isMethodSignature(member)) {
        const mName = this.propertyNameToPyIdent(member.name);
        const { params } = this.translateParameters(member.parameters, true);
        const retType = member.type ? ` -> ${this.translateType(member.type)}` : '';
        this.emitter.emit(`def ${mName}(${params.join(', ')})${retType}: ...`, mLine);
      } else if (ts.isIndexSignatureDeclaration(member)) {
        const keyType = member.parameters[0]?.type ? this.translateType(member.parameters[0].type) : 'str';
        const valType = this.translateType(member.type);
        this.emitter.emit(`def __getitem__(self, key: ${keyType}) -> ${valType}: ...`, mLine);
      } else if (ts.isCallSignatureDeclaration(member)) {
        const { params } = this.translateParameters(member.parameters, true);
        const retType = member.type ? ` -> ${this.translateType(member.type)}` : '';
        this.emitter.emit(`def __call__(${params.join(', ')})${retType}: ...`, mLine);
      }
    }

    this.emitter.dedent();
  }

  private visitTypeAliasDeclaration(stmt: ts.TypeAliasDeclaration): void {
    const line = this.getLine(stmt);
    const name = escapePyIdent(stmt.name.text);

    // Render object-shape type aliases (`type User = { id: number; name: string }`) as TypedDict
    if (ts.isTypeLiteralNode(stmt.type)) {
      this.emitter.emit(`class ${name}(TypedDict):`, line);
      this.emitter.indent();
      if (stmt.type.members.length === 0) {
        this.emitter.emit('pass', line);
      } else {
        for (const member of stmt.type.members) {
          this.emitLeadingComments(member);
          const mLine = this.getLine(member);
          if (ts.isPropertySignature(member)) {
            const propName = this.propertyNameToPyIdent(member.name);
            let t = member.type ? this.translateType(member.type) : 'Any';
            if (member.questionToken && !t.includes('None')) {
              t = `${t} | None`;
            }
            this.emitter.emit(`${propName}: ${t}`, mLine);
          } else if (ts.isMethodSignature(member)) {
            const mName = this.propertyNameToPyIdent(member.name);
            const { params } = this.translateParameters(member.parameters, true);
            const ret = member.type ? ` -> ${this.translateType(member.type)}` : '';
            this.emitter.emit(`def ${mName}(${params.join(', ')})${ret}: ...`, mLine);
          }
        }
      }
      this.emitter.dedent();
      return;
    }

    const translated = this.translateType(stmt.type);
    const hint = this.includeTypeHints ? ': TypeAlias' : '';
    this.emitter.emit(`${name}${hint} = ${translated}`, line);
  }

  private visitEnumDeclaration(stmt: ts.EnumDeclaration): void {
    const line = this.getLine(stmt);
    const name = escapePyIdent(stmt.name.text);
    this.emitter.emit(`class ${name}(Enum):`, line);
    this.emitter.indent();

    if (stmt.members.length === 0) {
      this.emitter.emit('pass', line);
      this.emitter.dedent();
      return;
    }

    let nextNumeric = 0;
    for (const member of stmt.members) {
      this.emitLeadingComments(member);
      const mLine = this.getLine(member);
      const mName = this.propertyNameToPyIdent(member.name);
      if (member.initializer) {
        const val = this.translateExpression(member.initializer);
        this.emitter.emit(`${mName} = ${val}`, mLine);
        const parsed = Number(val);
        if (!Number.isNaN(parsed)) {
          nextNumeric = parsed + 1;
        }
      } else {
        this.emitter.emit(`${mName} = ${nextNumeric}`, mLine);
        nextNumeric += 1;
      }
    }

    this.emitter.dedent();
  }

  private visitModuleDeclaration(stmt: ts.ModuleDeclaration): void {
    const line = this.getLine(stmt);
    const name = ts.isIdentifier(stmt.name) ? escapePyIdent(stmt.name.text) : '_namespace';
    this.emitter.emit(`class ${name}:  # namespace`, line);
    this.emitter.indent();
    if (stmt.body && ts.isModuleBlock(stmt.body)) {
      this.visitBlockStatements(stmt.body.statements);
    } else if (stmt.body && ts.isModuleDeclaration(stmt.body)) {
      this.visitModuleDeclaration(stmt.body);
    } else {
      this.emitter.emit('pass', line);
    }
    this.emitter.dedent();
  }

  private visitIfStatement(stmt: ts.IfStatement, isElif = false): void {
    const line = this.getLine(stmt);
    const keyword = isElif ? 'elif' : 'if';
    const cond = this.translateExpression(stmt.expression);
    this.emitter.emit(`${keyword} ${cond}:`, line);
    this.emitter.indent();
    this.emitBodyOrStatement(stmt.thenStatement);
    this.emitter.dedent();

    if (stmt.elseStatement) {
      if (ts.isIfStatement(stmt.elseStatement)) {
        this.visitIfStatement(stmt.elseStatement, true);
      } else {
        this.emitter.emit('else:', this.getLine(stmt.elseStatement));
        this.emitter.indent();
        this.emitBodyOrStatement(stmt.elseStatement);
        this.emitter.dedent();
      }
    }
  }

  private emitBodyOrStatement(stmt: ts.Statement): void {
    if (ts.isBlock(stmt)) {
      this.visitBlockStatements(stmt.statements);
    } else {
      this.visitStatement(stmt);
    }
  }

  private visitForOfStatement(stmt: ts.ForOfStatement): void {
    const line = this.getLine(stmt);
    const target = this.translateForInitializer(stmt.initializer);
    const iter = this.translateExpression(stmt.expression);
    const prefix = stmt.awaitModifier ? 'async for' : 'for';
    this.emitter.emit(`${prefix} ${target} in ${iter}:`, line);
    this.emitter.indent();
    this.emitBodyOrStatement(stmt.statement);
    this.emitter.dedent();
  }

  private visitForInStatement(stmt: ts.ForInStatement): void {
    const line = this.getLine(stmt);
    const target = this.translateForInitializer(stmt.initializer);
    const obj = this.translateExpression(stmt.expression);
    this.emitter.emit(`for ${target} in ${obj}:`, line);
    this.emitter.indent();
    this.emitBodyOrStatement(stmt.statement);
    this.emitter.dedent();
  }

  private translateForInitializer(init: ts.ForInitializer): string {
    if (ts.isVariableDeclarationList(init) && init.declarations.length > 0) {
      return this.bindingNameToTarget(init.declarations[0].name);
    }
    return this.translateExpression(init as ts.Expression);
  }

  private visitForStatement(stmt: ts.ForStatement): void {
    const line = this.getLine(stmt);

    // Idiomatic range() detection: `for (let i = start; i < end; i++)` etc.
    if (this.idiomatic) {
      const rangeLoop = this.tryMatchRangeForLoop(stmt);
      if (rangeLoop) {
        this.emitter.emit(`for ${rangeLoop.varName} in range(${rangeLoop.rangeArgs}):`, line);
        this.emitter.indent();
        this.emitBodyOrStatement(stmt.statement);
        this.emitter.dedent();
        return;
      }
    }

    // General fallback: emit initializer, then `while cond:` with incrementor at end of loop
    if (stmt.initializer) {
      if (ts.isVariableDeclarationList(stmt.initializer)) {
        for (const decl of stmt.initializer.declarations) {
          if (ts.isIdentifier(decl.name)) {
            const rhs = decl.initializer ? this.translateExpression(decl.initializer) : 'None';
            this.emitter.emit(`${escapePyIdent(decl.name.text)} = ${rhs}`, line);
          }
        }
      } else {
        this.emitter.emit(this.translateExpression(stmt.initializer), line);
      }
    }

    const cond = stmt.condition ? this.translateExpression(stmt.condition) : 'True';
    this.emitter.emit(`while ${cond}:`, line);
    this.emitter.indent();
    this.emitBodyOrStatement(stmt.statement);
    if (stmt.incrementor) {
      this.emitStandaloneExpression(stmt.incrementor, this.getLine(stmt.incrementor));
    }
    this.emitter.dedent();
  }

  private tryMatchRangeForLoop(stmt: ts.ForStatement): { varName: string; rangeArgs: string } | undefined {
    if (!stmt.initializer || !stmt.condition || !stmt.incrementor) {
      return undefined;
    }
    if (!ts.isVariableDeclarationList(stmt.initializer) || stmt.initializer.declarations.length !== 1) {
      return undefined;
    }
    const decl = stmt.initializer.declarations[0];
    if (!ts.isIdentifier(decl.name) || !decl.initializer) {
      return undefined;
    }

    const rawVar = decl.name.text;
    const varName = escapePyIdent(rawVar);
    const startExpr = this.translateExpression(decl.initializer);

    // Condition must be `i < end`, `i <= end`, `i > end`, or `i >= end`
    if (!ts.isBinaryExpression(stmt.condition)) {
      return undefined;
    }
    if (!ts.isIdentifier(stmt.condition.left) || stmt.condition.left.text !== rawVar) {
      return undefined;
    }
    const op = stmt.condition.operatorToken.kind;
    const endExpr = this.translateExpression(stmt.condition.right);

    // Determine step from incrementor
    let step: string | undefined;
    const inc = stmt.incrementor;
    if (
      (ts.isPostfixUnaryExpression(inc) || ts.isPrefixUnaryExpression(inc)) &&
      ts.isIdentifier(inc.operand) &&
      inc.operand.text === rawVar
    ) {
      if (inc.operator === ts.SyntaxKind.PlusPlusToken) {
        step = '1';
      } else if (inc.operator === ts.SyntaxKind.MinusMinusToken) {
        step = '-1';
      }
    } else if (
      ts.isBinaryExpression(inc) &&
      ts.isIdentifier(inc.left) &&
      inc.left.text === rawVar
    ) {
      if (inc.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) {
        step = this.translateExpression(inc.right);
      } else if (inc.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken) {
        step = `-${this.translateExpression(inc.right)}`;
      }
    }

    if (!step) {
      return undefined;
    }

    if (op === ts.SyntaxKind.LessThanToken && !step.startsWith('-')) {
      if (startExpr === '0' && step === '1') {
        return { varName, rangeArgs: endExpr };
      }
      return { varName, rangeArgs: step === '1' ? `${startExpr}, ${endExpr}` : `${startExpr}, ${endExpr}, ${step}` };
    }
    if (op === ts.SyntaxKind.LessThanEqualsToken && !step.startsWith('-')) {
      const inclusiveEnd = `${endExpr} + 1`;
      return {
        varName,
        rangeArgs: step === '1' ? `${startExpr}, ${inclusiveEnd}` : `${startExpr}, ${inclusiveEnd}, ${step}`,
      };
    }
    if (op === ts.SyntaxKind.GreaterThanToken && step.startsWith('-')) {
      return { varName, rangeArgs: `${startExpr}, ${endExpr}, ${step}` };
    }
    if (op === ts.SyntaxKind.GreaterThanEqualsToken && step.startsWith('-')) {
      return { varName, rangeArgs: `${startExpr}, ${endExpr} - 1, ${step}` };
    }

    return undefined;
  }

  private visitWhileStatement(stmt: ts.WhileStatement): void {
    const line = this.getLine(stmt);
    const cond = this.translateExpression(stmt.expression);
    this.emitter.emit(`while ${cond}:`, line);
    this.emitter.indent();
    this.emitBodyOrStatement(stmt.statement);
    this.emitter.dedent();
  }

  private visitDoStatement(stmt: ts.DoStatement): void {
    const line = this.getLine(stmt);
    this.emitter.emit('while True:', line);
    this.emitter.indent();
    this.emitBodyOrStatement(stmt.statement);
    const cond = this.translateExpression(stmt.expression);
    this.emitter.emit(`if not (${cond}):`, this.getLine(stmt.expression));
    this.emitter.indent();
    this.emitter.emit('break', this.getLine(stmt.expression));
    this.emitter.dedent();
    this.emitter.dedent();
  }

  private visitSwitchStatement(stmt: ts.SwitchStatement): void {
    const line = this.getLine(stmt);
    const subject = this.translateExpression(stmt.expression);
    this.emitter.emit(`match ${subject}:`, line);
    this.emitter.indent();

    const clauses = stmt.caseBlock.clauses;
    if (clauses.length === 0) {
      this.emitter.emit('case _:', line);
      this.emitter.indent();
      this.emitter.emit('pass', line);
      this.emitter.dedent();
      this.emitter.dedent();
      return;
    }

    let pendingPatterns: string[] = [];
    for (let i = 0; i < clauses.length; i++) {
      const clause = clauses[i];
      const cLine = this.getLine(clause);

      if (ts.isDefaultClause(clause)) {
        pendingPatterns.push('_');
      } else {
        pendingPatterns.push(this.translateExpression(clause.expression));
      }

      // Combine fallthrough empty cases: `case 1: case 2: ...` -> `case 1 | 2:`
      if (clause.statements.length === 0 && i < clauses.length - 1) {
        continue;
      }

      const pattern = pendingPatterns.includes('_') ? '_' : pendingPatterns.join(' | ');
      pendingPatterns = [];
      this.emitter.emit(`case ${pattern}:`, cLine);
      this.emitter.indent();

      // Strip trailing `break` since Python `match` does not fall through
      const bodyStmts = clause.statements.filter(
        (s, idx) => !(idx === clause.statements.length - 1 && ts.isBreakStatement(s))
      );
      if (bodyStmts.length === 0) {
        this.emitter.emit('pass', cLine);
      } else {
        this.visitBlockStatements(bodyStmts);
      }
      this.emitter.dedent();
    }

    this.emitter.dedent();
  }

  private visitTryStatement(stmt: ts.TryStatement): void {
    const line = this.getLine(stmt);
    this.emitter.emit('try:', line);
    this.emitter.indent();
    this.visitBlockStatements(stmt.tryBlock.statements);
    this.emitter.dedent();

    if (stmt.catchClause) {
      const catchLine = this.getLine(stmt.catchClause);
      if (stmt.catchClause.variableDeclaration) {
        const varTarget = this.bindingNameToTarget(stmt.catchClause.variableDeclaration.name);
        this.emitter.emit(`except Exception as ${varTarget}:`, catchLine);
      } else {
        this.emitter.emit('except Exception:', catchLine);
      }
      this.emitter.indent();
      this.visitBlockStatements(stmt.catchClause.block.statements);
      this.emitter.dedent();
    }

    if (stmt.finallyBlock) {
      this.emitter.emit('finally:', this.getLine(stmt.finallyBlock));
      this.emitter.indent();
      this.visitBlockStatements(stmt.finallyBlock.statements);
      this.emitter.dedent();
    }
  }

  private visitReturnStatement(stmt: ts.ReturnStatement): void {
    const line = this.getLine(stmt);
    if (stmt.expression) {
      this.emitter.emit(`return ${this.translateExpression(stmt.expression)}`, line);
    } else {
      this.emitter.emit('return', line);
    }
  }

  private visitThrowStatement(stmt: ts.ThrowStatement): void {
    const line = this.getLine(stmt);
    if (stmt.expression) {
      this.emitter.emit(`raise ${this.translateExpression(stmt.expression)}`, line);
    } else {
      this.emitter.emit('raise', line);
    }
  }

  private visitExpressionStatement(stmt: ts.ExpressionStatement): void {
    this.emitStandaloneExpression(stmt.expression, this.getLine(stmt));
  }

  private emitStandaloneExpression(expr: ts.Expression, line: number): void {
    // Handle `arr.forEach((x) => { ... })` as a Python `for x in arr:` loop!
    if (this.idiomatic && ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
      if (expr.expression.name.text === 'forEach' && expr.arguments.length >= 1) {
        const cb = expr.arguments[0];
        if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length >= 1) {
          const iter = this.translateExpression(expr.expression.expression);
          const itemVar = this.bindingNameToTarget(cb.parameters[0].name);
          if (cb.parameters.length >= 2) {
            const idxVar = this.bindingNameToTarget(cb.parameters[1].name);
            this.emitter.emit(`for ${idxVar}, ${itemVar} in enumerate(${iter}):`, line);
          } else {
            this.emitter.emit(`for ${itemVar} in ${iter}:`, line);
          }
          this.emitter.indent();
          if (ts.isBlock(cb.body)) {
            this.visitBlockStatements(cb.body.statements);
          } else {
            this.emitStandaloneExpression(cb.body, this.getLine(cb.body));
          }
          this.emitter.dedent();
          return;
        }
      }
    }

    // Handle `x++` / `++x` / `x--` / `--x` as `x += 1` / `x -= 1`
    if (ts.isPostfixUnaryExpression(expr) || ts.isPrefixUnaryExpression(expr)) {
      if (expr.operator === ts.SyntaxKind.PlusPlusToken) {
        this.emitter.emit(`${this.translateExpression(expr.operand)} += 1`, line);
        return;
      }
      if (expr.operator === ts.SyntaxKind.MinusMinusToken) {
        this.emitter.emit(`${this.translateExpression(expr.operand)} -= 1`, line);
        return;
      }
    }

    // Handle `delete obj.prop` -> `del obj.prop`
    if (ts.isDeleteExpression(expr)) {
      this.emitter.emit(`del ${this.translateExpression(expr.expression)}`, line);
      return;
    }

    // Handle logical assignment statements: `a ??= b`, `a ||= b`, `a &&= b`
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (
        op === ts.SyntaxKind.QuestionQuestionEqualsToken ||
        op === ts.SyntaxKind.BarBarEqualsToken ||
        op === ts.SyntaxKind.AmpersandAmpersandEqualsToken
      ) {
        const left = this.translateExpression(expr.left);
        const right = this.translateExpression(expr.right);
        const cond =
          op === ts.SyntaxKind.QuestionQuestionEqualsToken
            ? `${left} is None`
            : op === ts.SyntaxKind.BarBarEqualsToken
              ? `not ${left}`
              : left;
        this.emitter.emit(`if ${cond}:`, line);
        this.emitter.indent();
        this.emitter.emit(`${left} = ${right}`, line);
        this.emitter.dedent();
        return;
      }
    }

    this.emitter.emit(this.translateExpression(expr), line);
  }

  // ==================== Expressions ====================

  private translateExpression(expr: ts.Expression): string {
    if (ts.isIdentifier(expr)) {
      if (expr.text === 'undefined') {
        return 'None';
      }
      return escapePyIdent(expr.text);
    }

    if (expr.kind === ts.SyntaxKind.ThisKeyword) {
      return 'self';
    }
    if (expr.kind === ts.SyntaxKind.SuperKeyword) {
      return 'super()';
    }
    if (expr.kind === ts.SyntaxKind.TrueKeyword) {
      return 'True';
    }
    if (expr.kind === ts.SyntaxKind.FalseKeyword) {
      return 'False';
    }
    if (expr.kind === ts.SyntaxKind.NullKeyword) {
      return 'None';
    }

    if (ts.isNumericLiteral(expr)) {
      return expr.text;
    }
    if (ts.isBigIntLiteral(expr)) {
      return expr.text.replace(/n$/, '');
    }
    if (ts.isStringLiteral(expr)) {
      return quotePythonString(expr.text);
    }
    if (ts.isNoSubstitutionTemplateLiteral(expr)) {
      if (expr.text.includes('\n')) {
        return `"""${expr.text.replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"')}"""`;
      }
      return quotePythonString(expr.text);
    }
    if (ts.isTemplateExpression(expr)) {
      return this.translateTemplateExpression(expr);
    }
    if (ts.isRegularExpressionLiteral(expr)) {
      return this.translateRegexLiteral(expr);
    }

    // TypeScript wrapper expressions
    if (ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr) || ts.isSatisfiesExpression(expr)) {
      return this.translateExpression(expr.expression);
    }
    if (ts.isNonNullExpression(expr)) {
      return this.translateExpression(expr.expression);
    }
    if (ts.isParenthesizedExpression(expr)) {
      return `(${this.translateExpression(expr.expression)})`;
    }

    if (ts.isArrayLiteralExpression(expr)) {
      const elements = expr.elements.map((el) => {
        if (ts.isSpreadElement(el)) {
          return `*${this.translateExpression(el.expression)}`;
        }
        if (ts.isOmittedExpression(el)) {
          return 'None';
        }
        return this.translateExpression(el);
      });
      return `[${elements.join(', ')}]`;
    }

    if (ts.isObjectLiteralExpression(expr)) {
      return this.translateObjectLiteral(expr);
    }

    if (ts.isPropertyAccessExpression(expr)) {
      return this.translatePropertyAccess(expr);
    }

    if (ts.isElementAccessExpression(expr)) {
      const target = this.translateExpression(expr.expression);
      const index = this.translateExpression(expr.argumentExpression);
      if (expr.questionDotToken) {
        return `(${target}[${index}] if ${target} is not None else None)`;
      }
      return `${target}[${index}]`;
    }

    if (ts.isCallExpression(expr)) {
      return this.translateCallExpression(expr);
    }

    if (ts.isNewExpression(expr)) {
      const callee = this.translateExpression(expr.expression);
      const args = (expr.arguments ?? []).map((a) => this.translateCallArg(a));
      return `${callee}(${args.join(', ')})`;
    }

    if (ts.isBinaryExpression(expr)) {
      return this.translateBinaryExpression(expr);
    }

    if (ts.isPrefixUnaryExpression(expr)) {
      return this.translatePrefixUnary(expr);
    }

    if (ts.isPostfixUnaryExpression(expr)) {
      const operand = this.translateExpression(expr.operand);
      return expr.operator === ts.SyntaxKind.PlusPlusToken ? `(${operand} + 1)` : `(${operand} - 1)`;
    }

    if (ts.isTypeOfExpression(expr)) {
      return `type(${this.translateExpression(expr.expression)}).__name__`;
    }

    if (ts.isVoidExpression(expr)) {
      return 'None';
    }

    if (ts.isDeleteExpression(expr)) {
      return `delattr(${this.translateExpression(expr.expression)})`;
    }

    if (ts.isConditionalExpression(expr)) {
      const cond = this.translateExpression(expr.condition);
      const whenTrue = this.translateExpression(expr.whenTrue);
      const whenFalse = this.translateExpression(expr.whenFalse);
      return `(${whenTrue} if ${cond} else ${whenFalse})`;
    }

    if (ts.isAwaitExpression(expr)) {
      return `await ${this.translateExpression(expr.expression)}`;
    }

    if (ts.isYieldExpression(expr)) {
      if (!expr.expression) {
        return 'yield';
      }
      const prefix = expr.asteriskToken ? 'yield from' : 'yield';
      return `${prefix} ${this.translateExpression(expr.expression)}`;
    }

    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      return this.translateInlineFunction(expr);
    }

    if (ts.isSpreadElement(expr)) {
      return `*${this.translateExpression(expr.expression)}`;
    }

    if (ts.isTaggedTemplateExpression(expr)) {
      const tag = this.translateExpression(expr.tag);
      const tmpl = this.translateExpression(expr.template);
      return `${tag}(${tmpl})`;
    }

    if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr) || ts.isJsxFragment(expr)) {
      return this.translateJsx(expr);
    }

    if (ts.isClassExpression(expr)) {
      return expr.name ? escapePyIdent(expr.name.text) : 'object';
    }

    return `...  # ${expr.getText(this.sourceFile).split('\n')[0]}`;
  }

  private translateTemplateExpression(expr: ts.TemplateExpression): string {
    const innerExprs = expr.templateSpans.map((span) => this.translateExpression(span.expression));
    const useSingleQuote = innerExprs.some((s) => s.includes('"') && !s.includes("'"));
    const quote = useSingleQuote ? "'" : '"';

    const escapeChunk = (s: string) => {
      let out = s
        .replace(/\\/g, '\\\\')
        .replace(/\{/g, '{{')
        .replace(/\}/g, '}}')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t');
      out = useSingleQuote ? out.replace(/'/g, "\\'") : out.replace(/"/g, '\\"');
      return out;
    };

    let result = `f${quote}${escapeChunk(expr.head.text)}`;
    for (let i = 0; i < expr.templateSpans.length; i++) {
      result += `{${innerExprs[i]}}${escapeChunk(expr.templateSpans[i].literal.text)}`;
    }
    result += quote;
    return result;
  }

  private translateRegexLiteral(expr: ts.RegularExpressionLiteral): string {
    const text = expr.text;
    const lastSlash = text.lastIndexOf('/');
    const pattern = text.slice(1, lastSlash);
    const flagsStr = text.slice(lastSlash + 1);
    const pyFlags: string[] = [];
    if (flagsStr.includes('i')) {
      pyFlags.push('re.IGNORECASE');
    }
    if (flagsStr.includes('m')) {
      pyFlags.push('re.MULTILINE');
    }
    if (flagsStr.includes('s')) {
      pyFlags.push('re.DOTALL');
    }
    const escapedPattern = pattern.replace(/"/g, '\\"');
    if (pyFlags.length > 0) {
      return `re.compile(r"${escapedPattern}", ${pyFlags.join(' | ')})`;
    }
    return `re.compile(r"${escapedPattern}")`;
  }

  private translateObjectLiteral(expr: ts.ObjectLiteralExpression): string {
    const entries: string[] = [];
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = this.propertyNameToDictKey(prop.name);
        const val = this.translateExpression(prop.initializer);
        entries.push(`${key}: ${val}`);
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        const key = quotePythonString(prop.name.text);
        const val = escapePyIdent(prop.name.text);
        entries.push(`${key}: ${val}`);
      } else if (ts.isSpreadAssignment(prop)) {
        entries.push(`**${this.translateExpression(prop.expression)}`);
      } else if (ts.isMethodDeclaration(prop)) {
        const key = this.propertyNameToDictKey(prop.name);
        this.hoistCounter += 1;
        const fnName = `_method_${this.hoistCounter}`;
        this.pendingHoists.push({
          name: fnName,
          node: ts.factory.createFunctionExpression(
            ts.getModifiers(prop),
            prop.asteriskToken,
            undefined,
            prop.typeParameters,
            prop.parameters,
            prop.type,
            prop.body ?? ts.factory.createBlock([])
          ),
          sourceLine: this.getLine(prop),
        });
        entries.push(`${key}: ${fnName}`);
      }
    }
    return `{${entries.join(', ')}}`;
  }

  private translatePropertyAccess(expr: ts.PropertyAccessExpression): string {
    const obj = this.translateExpression(expr.expression);
    const rawProp = expr.name.text;
    const prop = escapePyIdent(rawProp);

    if (expr.questionDotToken) {
      return `getattr(${obj}, ${quotePythonString(prop)}, None)`;
    }

    if (this.idiomatic && rawProp === 'length') {
      return `len(${obj})`;
    }

    return `${obj}.${prop}`;
  }

  private translateCallArg(arg: ts.Expression): string {
    if (ts.isSpreadElement(arg)) {
      return `*${this.translateExpression(arg.expression)}`;
    }
    return this.translateExpression(arg);
  }

  private translateCallExpression(expr: ts.CallExpression): string {
    // Handle `super(...)` -> `super().__init__(...)`
    if (expr.expression.kind === ts.SyntaxKind.SuperKeyword) {
      const args = expr.arguments.map((a) => this.translateCallArg(a));
      return `super().__init__(${args.join(', ')})`;
    }

    // Optional call `fn?.(a, b)`
    if (expr.questionDotToken) {
      const callee = this.translateExpression(expr.expression);
      const args = expr.arguments.map((a) => this.translateCallArg(a));
      return `(${callee}(${args.join(', ')}) if callable(${callee}) else None)`;
    }

    if (this.idiomatic) {
      const idiomaticResult = this.tryTranslateIdiomaticCall(expr);
      if (idiomaticResult !== undefined) {
        return idiomaticResult;
      }
    }

    const callee = this.translateExpression(expr.expression);
    const args = expr.arguments.map((a) => this.translateCallArg(a));
    return `${callee}(${args.join(', ')})`;
  }

  private tryTranslateIdiomaticCall(expr: ts.CallExpression): string | undefined {
    const args = expr.arguments;

    // Global function calls
    if (ts.isIdentifier(expr.expression)) {
      const fn = expr.expression.text;
      if (fn === 'parseInt' && args.length >= 1) {
        return args.length >= 2
          ? `int(${this.translateExpression(args[0])}, ${this.translateExpression(args[1])})`
          : `int(${this.translateExpression(args[0])})`;
      }
      if (fn === 'parseFloat' && args.length === 1) {
        return `float(${this.translateExpression(args[0])})`;
      }
      if (fn === 'Number' && args.length === 1) {
        return `float(${this.translateExpression(args[0])})`;
      }
      if (fn === 'String' && args.length === 1) {
        return `str(${this.translateExpression(args[0])})`;
      }
      if (fn === 'Boolean' && args.length === 1) {
        return `bool(${this.translateExpression(args[0])})`;
      }
      return undefined;
    }

    if (!ts.isPropertyAccessExpression(expr.expression)) {
      return undefined;
    }

    const receiverNode = expr.expression.expression;
    const method = expr.expression.name.text;
    const receiverText = ts.isIdentifier(receiverNode) ? receiverNode.text : undefined;

    // console.*
    if (receiverText === 'console') {
      const pyArgs = args.map((a) => this.translateCallArg(a)).join(', ');
      if (method === 'log' || method === 'info' || method === 'debug') {
        return `print(${pyArgs})`;
      }
      if (method === 'error' || method === 'warn') {
        return pyArgs.length > 0 ? `print(${pyArgs}, file=sys.stderr)` : 'print(file=sys.stderr)';
      }
    }

    // Object.*
    if (receiverText === 'Object' && args.length === 1) {
      const arg = this.translateExpression(args[0]);
      if (method === 'keys') {
        return `list(${arg}.keys())`;
      }
      if (method === 'values') {
        return `list(${arg}.values())`;
      }
      if (method === 'entries') {
        return `list(${arg}.items())`;
      }
    }

    // JSON.*
    if (receiverText === 'JSON' && args.length >= 1) {
      const arg = this.translateExpression(args[0]);
      if (method === 'stringify') {
        return `json.dumps(${arg})`;
      }
      if (method === 'parse') {
        return `json.loads(${arg})`;
      }
    }

    // Array.isArray
    if (receiverText === 'Array' && method === 'isArray' && args.length === 1) {
      return `isinstance(${this.translateExpression(args[0])}, list)`;
    }

    // Math.*
    if (receiverText === 'Math') {
      const pyArgs = args.map((a) => this.translateCallArg(a)).join(', ');
      if (method === 'abs') {
        return `abs(${pyArgs})`;
      }
      if (method === 'max') {
        return `max(${pyArgs})`;
      }
      if (method === 'min') {
        return `min(${pyArgs})`;
      }
      if (method === 'round') {
        return `round(${pyArgs})`;
      }
      if (method === 'floor' || method === 'ceil' || method === 'sqrt' || method === 'pow') {
        return `math.${method}(${pyArgs})`;
      }
    }

    // Array / String instance methods
    const target = this.translateExpression(receiverNode);

    if (method === 'push') {
      if (args.length === 1 && !ts.isSpreadElement(args[0])) {
        return `${target}.append(${this.translateExpression(args[0])})`;
      }
      const pyArgs = args.map((a) => this.translateCallArg(a)).join(', ');
      return `${target}.extend([${pyArgs}])`;
    }

    if (method === 'includes' && args.length === 1) {
      return `(${this.translateExpression(args[0])} in ${target})`;
    }

    if (method === 'join' && args.length <= 1) {
      const sep = args.length === 1 ? this.translateExpression(args[0]) : '","';
      return `${sep}.join(${target})`;
    }

    if (method === 'startsWith' && args.length === 1) {
      return `${target}.startswith(${this.translateExpression(args[0])})`;
    }
    if (method === 'endsWith' && args.length === 1) {
      return `${target}.endswith(${this.translateExpression(args[0])})`;
    }
    if (method === 'trim' && args.length === 0) {
      return `${target}.strip()`;
    }
    if (method === 'toLowerCase' && args.length === 0) {
      return `${target}.lower()`;
    }
    if (method === 'toUpperCase' && args.length === 0) {
      return `${target}.upper()`;
    }

    // Higher-order single-expression arrow callbacks -> Python comprehensions / generators
    if (args.length === 1 && ts.isArrowFunction(args[0])) {
      const cb = args[0];
      if (!ts.isBlock(cb.body) && cb.parameters.length === 1) {
        const item = this.bindingNameToTarget(cb.parameters[0].name);
        const bodyExpr = this.translateExpression(cb.body);
        if (method === 'map') {
          return `[${bodyExpr} for ${item} in ${target}]`;
        }
        if (method === 'filter') {
          return `[${item} for ${item} in ${target} if ${bodyExpr}]`;
        }
        if (method === 'some') {
          return `any(${bodyExpr} for ${item} in ${target})`;
        }
        if (method === 'every') {
          return `all(${bodyExpr} for ${item} in ${target})`;
        }
      }
    }

    return undefined;
  }

  private translateBinaryExpression(expr: ts.BinaryExpression): string {
    const op = expr.operatorToken.kind;
    const left = this.translateExpression(expr.left);
    const right = this.translateExpression(expr.right);

    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
      if (right === 'None') {
        return `${left} is None`;
      }
      if (left === 'None') {
        return `${right} is None`;
      }
      return `${left} == ${right}`;
    }

    if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) {
      if (right === 'None') {
        return `${left} is not None`;
      }
      if (left === 'None') {
        return `${right} is not None`;
      }
      return `${left} != ${right}`;
    }

    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return `${left} and ${right}`;
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      return `${left} or ${right}`;
    }
    if (op === ts.SyntaxKind.QuestionQuestionToken) {
      return `(${left} if ${left} is not None else ${right})`;
    }
    if (op === ts.SyntaxKind.InstanceOfKeyword) {
      return `isinstance(${left}, ${right})`;
    }
    if (op === ts.SyntaxKind.InKeyword) {
      return `${left} in ${right}`;
    }
    if (op === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken) {
      return `${left} >> ${right}`;
    }
    if (op === ts.SyntaxKind.CommaToken) {
      return `(${left}, ${right})`;
    }

    const opText = expr.operatorToken.getText(this.sourceFile);
    return `${left} ${opText} ${right}`;
  }

  private translatePrefixUnary(expr: ts.PrefixUnaryExpression): string {
    const operand = this.translateExpression(expr.operand);
    switch (expr.operator) {
      case ts.SyntaxKind.ExclamationToken:
        return `not ${operand}`;
      case ts.SyntaxKind.MinusToken:
        return `-${operand}`;
      case ts.SyntaxKind.PlusToken:
        return `+${operand}`;
      case ts.SyntaxKind.TildeToken:
        return `~${operand}`;
      case ts.SyntaxKind.PlusPlusToken:
        return `(${operand} + 1)`;
      case ts.SyntaxKind.MinusMinusToken:
        return `(${operand} - 1)`;
      default:
        return operand;
    }
  }

  private translateInlineFunction(fn: ts.ArrowFunction | ts.FunctionExpression): string {
    // Single-expression non-async arrow without destructuring -> clean Python `lambda`
    const isAsync = hasModifier(fn, ts.SyntaxKind.AsyncKeyword);
    const hasPatternParam = fn.parameters.some((p) => !ts.isIdentifier(p.name));

    if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body) && !isAsync && !hasPatternParam) {
      const paramStrs = fn.parameters.map((p) => {
        const star = p.dotDotDotToken ? '*' : '';
        const name = escapePyIdent((p.name as ts.Identifier).text);
        const defVal = p.initializer
          ? `=${this.translateExpression(p.initializer)}`
          : p.questionToken
            ? '=None'
            : '';
        return `${star}${name}${defVal}`;
      });
      const body = this.translateExpression(fn.body);
      return paramStrs.length > 0 ? `lambda ${paramStrs.join(', ')}: ${body}` : `lambda: ${body}`;
    }

    // Multi-statement or async inline function -> hoist as local `def _fn_N(...):` before enclosing statement
    this.hoistCounter += 1;
    const hoistedName =
      ts.isFunctionExpression(fn) && fn.name ? escapePyIdent(fn.name.text) : `_fn_${this.hoistCounter}`;
    this.pendingHoists.push({
      name: hoistedName,
      node: fn,
      sourceLine: this.getLine(fn),
    });
    return hoistedName;
  }

  private translateJsx(node: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment): string {
    if (ts.isJsxFragment(node)) {
      const children = this.translateJsxChildren(node.children);
      return `jsx_fragment([${children.join(', ')}])`;
    }

    const opening = ts.isJsxElement(node) ? node.openingElement : node;
    const tagName = opening.tagName.getText(this.sourceFile);
    const tagExpr = /^[A-Z]/.test(tagName) ? tagName : quotePythonString(tagName);
    const props = this.translateJsxAttributes(opening.attributes);
    const children = ts.isJsxElement(node) ? this.translateJsxChildren(node.children) : [];

    if (children.length === 0) {
      return props === '{}' ? `jsx(${tagExpr})` : `jsx(${tagExpr}, ${props})`;
    }
    return `jsx(${tagExpr}, ${props}, [${children.join(', ')}])`;
  }

  private translateJsxAttributes(attrs: ts.JsxAttributes): string {
    const entries: string[] = [];
    for (const prop of attrs.properties) {
      if (ts.isJsxSpreadAttribute(prop)) {
        entries.push(`**${this.translateExpression(prop.expression)}`);
      } else if (ts.isJsxAttribute(prop)) {
        const key = quotePythonString(prop.name.getText(this.sourceFile));
        if (!prop.initializer) {
          entries.push(`${key}: True`);
        } else if (ts.isStringLiteral(prop.initializer)) {
          entries.push(`${key}: ${quotePythonString(prop.initializer.text)}`);
        } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
          entries.push(`${key}: ${this.translateExpression(prop.initializer.expression)}`);
        }
      }
    }
    return `{${entries.join(', ')}}`;
  }

  private translateJsxChildren(children: ts.NodeArray<ts.JsxChild>): string[] {
    const out: string[] = [];
    for (const child of children) {
      if (ts.isJsxText(child)) {
        const trimmed = child.text.replace(/\s+/g, ' ').trim();
        if (trimmed.length > 0) {
          out.push(quotePythonString(trimmed));
        }
      } else if (ts.isJsxExpression(child)) {
        if (child.expression) {
          out.push(this.translateExpression(child.expression));
        }
      } else {
        out.push(this.translateJsx(child));
      }
    }
    return out;
  }

  // ==================== Property Names ====================

  private propertyNameToString(name: ts.PropertyName): string {
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      return name.text;
    }
    if (ts.isComputedPropertyName(name)) {
      return this.translateExpression(name.expression);
    }
    return name.getText(this.sourceFile);
  }

  private propertyNameToPyIdent(name: ts.PropertyName): string {
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) {
      return escapePyIdent(name.text);
    }
    const raw = this.propertyNameToString(name);
    return sanitizeModuleSegment(raw);
  }

  private propertyNameToDictKey(name: ts.PropertyName): string {
    if (ts.isComputedPropertyName(name)) {
      return this.translateExpression(name.expression);
    }
    if (ts.isNumericLiteral(name)) {
      return name.text;
    }
    return quotePythonString(this.propertyNameToString(name));
  }

  // ==================== TypeScript Types -> Python Type Hints ====================

  private translateType(typeNode: ts.TypeNode): string {
    switch (typeNode.kind) {
      case ts.SyntaxKind.StringKeyword:
        return 'str';
      case ts.SyntaxKind.NumberKeyword:
        return 'float';
      case ts.SyntaxKind.BigIntKeyword:
        return 'int';
      case ts.SyntaxKind.BooleanKeyword:
        return 'bool';
      case ts.SyntaxKind.VoidKeyword:
      case ts.SyntaxKind.UndefinedKeyword:
      case ts.SyntaxKind.NullKeyword:
        return 'None';
      case ts.SyntaxKind.AnyKeyword:
        return 'Any';
      case ts.SyntaxKind.UnknownKeyword:
      case ts.SyntaxKind.ObjectKeyword:
      case ts.SyntaxKind.SymbolKeyword:
        return 'object';
      case ts.SyntaxKind.NeverKeyword:
        return 'NoReturn';
      default:
        break;
    }

    if (ts.isArrayTypeNode(typeNode)) {
      return `list[${this.translateType(typeNode.elementType)}]`;
    }

    if (ts.isTypeReferenceNode(typeNode)) {
      const refName = typeNode.typeName.getText(this.sourceFile);
      const typeArgs = typeNode.typeArguments?.map((t) => this.translateType(t)) ?? [];

      if (refName === 'Array' && typeArgs.length === 1) {
        return `list[${typeArgs[0]}]`;
      }
      if (refName === 'ReadonlyArray' && typeArgs.length === 1) {
        return `Sequence[${typeArgs[0]}]`;
      }
      if ((refName === 'Record' || refName === 'Map') && typeArgs.length === 2) {
        return `dict[${typeArgs[0]}, ${typeArgs[1]}]`;
      }
      if (refName === 'Set' && typeArgs.length === 1) {
        return `set[${typeArgs[0]}]`;
      }
      if (refName === 'Promise' && typeArgs.length === 1) {
        return `Awaitable[${typeArgs[0]}]`;
      }
      if (refName === 'RegExp') {
        return 're.Pattern';
      }

      const pyName = refName.split('.').map(escapePyIdent).join('.');
      return typeArgs.length > 0 ? `${pyName}[${typeArgs.join(', ')}]` : pyName;
    }

    if (ts.isUnionTypeNode(typeNode)) {
      const parts = Array.from(new Set(typeNode.types.map((t) => this.translateType(t))));
      return parts.join(' | ');
    }

    if (ts.isIntersectionTypeNode(typeNode)) {
      return typeNode.types.map((t) => this.translateType(t)).join(' & ');
    }

    if (ts.isTupleTypeNode(typeNode)) {
      if (typeNode.elements.length === 0) {
        return 'tuple[()]';
      }
      const items = typeNode.elements.map((el) => {
        if (ts.isNamedTupleMember(el)) {
          return this.translateType(el.type);
        }
        if (ts.isRestTypeNode(el)) {
          return `${this.translateType(el.type)}, ...`;
        }
        if (ts.isOptionalTypeNode(el)) {
          return `${this.translateType(el.type)} | None`;
        }
        return this.translateType(el);
      });
      return `tuple[${items.join(', ')}]`;
    }

    if (ts.isFunctionTypeNode(typeNode)) {
      const paramTypes = typeNode.parameters.map((p) => (p.type ? this.translateType(p.type) : 'Any'));
      const retType = this.translateType(typeNode.type);
      return `Callable[[${paramTypes.join(', ')}], ${retType}]`;
    }

    if (ts.isLiteralTypeNode(typeNode)) {
      if (typeNode.literal.kind === ts.SyntaxKind.NullKeyword) {
        return 'None';
      }
      if (typeNode.literal.kind === ts.SyntaxKind.TrueKeyword) {
        return 'Literal[True]';
      }
      if (typeNode.literal.kind === ts.SyntaxKind.FalseKeyword) {
        return 'Literal[False]';
      }
      if (ts.isStringLiteral(typeNode.literal)) {
        return `Literal[${quotePythonString(typeNode.literal.text)}]`;
      }
      if (ts.isNumericLiteral(typeNode.literal) || ts.isPrefixUnaryExpression(typeNode.literal)) {
        return `Literal[${typeNode.literal.getText(this.sourceFile)}]`;
      }
      return 'Any';
    }

    if (ts.isParenthesizedTypeNode(typeNode)) {
      return this.translateType(typeNode.type);
    }

    if (ts.isTypeLiteralNode(typeNode)) {
      return 'dict[str, Any]';
    }

    if (ts.isTypeOperatorNode(typeNode) && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword) {
      return this.translateType(typeNode.type);
    }

    return 'Any';
  }
}

export function transpileToPython(sourceCode: string, options: TranspileOptions = {}): TranspileResult {
  const transpiler = new TsToPythonTranspiler(sourceCode, options);
  return transpiler.transpile();
}
