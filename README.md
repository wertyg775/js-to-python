# TS/JS -> Python viewer

A deterministic, AST-based VS Code extension that acts as a **read-only translation layer**, letting you view TypeScript and JavaScript files (`.ts`, `.tsx`, `.js`, `.jsx`) as clean Python syntax. Motivation behind this extension is because I am more familiar to reading Python code than JS/TS code.

## Features

- **Instant Deterministic AST Translation:** Uses the TypeScript Compiler API. q
- **Live Sync:** Editing the original TS/JS file automatically updates the Python view.
- **Bidirectional Cursor Highlight & Scroll Sync:** Moving your cursor in the TS/JS file highlights the matching Python line, and vice versa.
- **Hover to Inspect Original TS/JS:** Hover any line in the Python view to see the exact original TypeScript/JavaScript source line.
- **Idiomatic Python Output:**
  - Interfaces → `Protocol` classes, object `type` aliases → `TypedDict`, `enum` → `Enum`
  - Functions, arrow functions, `async`/`await`, type hints, parameter destructuring
  - Classes, constructors with TS parameter properties, `@property`, `@staticmethod`, `super().__init__()`
  - `switch` → `match`/`case`, C-style `for` → `for i in range(...)`, `forEach` → `for` loops
  - `console.log` → `print`, `.map`/`.filter`/`.some`/`.every` → comprehensions / `any` / `all`
  - Multi-statement inline callbacks hoisted into local `def _fn_N(...)` helpers
  - Basic JSX/TSX rendering (`jsx("div", {...}, [...])`)

## Usage

1. Open any `.ts`, `.tsx`, `.js`, or `.jsx` file (e.g. `examples/sample.ts`).
2. Click the **Open Preview** icon in the editor title bar, press `Ctrl+Alt+P` (`Cmd+Alt+P` on macOS), or run **`TS/JS Python Lens: Open Python View Beside`** from the Command Palette.
3. Hover lines in the Python view to inspect the original TS/JS line, or click the **Go to File** icon to jump back to the exact source line.

## Settings

| Setting                               | Default   | Description                                                                                                |
| ------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------- |
| `tsPyLens.idiomaticTransforms`      | `true`  | Convert JS idioms (`console.log`, `.map`/`.filter`, C-style `for`, `.length`) into Python idioms |
| `tsPyLens.includeTypeHints`         | `true`  | Emit Python type annotations from TypeScript types                                                         |
| `tsPyLens.showOriginalLineComments` | `false` | Append `# L<num>` comments referencing original TS/JS line numbers                                       |
| `tsPyLens.syncSelection`            | `true`  | Sync cursor highlight & scroll between original and Python views                                           |

## Development

```bash
npm install
npm test
```

Press **F5** in VS Code to launch an Extension Development Host with the extension loaded.

## Compile & Install in VS Code

1. Compile and package the extension into a `.vsix` file:

```bash
npm install
npm run compile
npm run package
```

2. Install the generated `.vsix` package in VS Code:

```bash
code --install-extension ts-py-lens-0.1.0.vsix
```

Alternatively, open the **Extensions** view in VS Code, click the **`...`** menu, select **Install from VSIX...**, and choose `ts-py-lens-0.1.0.vsix`.

3. Open the Command Palette (`Ctrl+Shift+P`, or `Cmd+Shift+P` on macOS) and run **`Developer: Reload Window`** to activate the installed extension.
