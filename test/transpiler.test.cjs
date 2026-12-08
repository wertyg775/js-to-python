const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const { transpileToPython } = require('../dist/transpiler.js');
const { findNearestPyLine, findNearestSourceLine } = require('../dist/types.js');

function assertValidPythonSyntax(pyCode) {
  execFileSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], {
    input: pyCode,
    encoding: 'utf8',
  });
}

test('translates functions, type hints, async/await, and optional/rest params', () => {
  const tsCode = `
export async function fetchUsers(limit: number, active?: boolean, ...tags: string[]): Promise<User[]> {
  const query = active ?? true;
  const res = await get("/users", { limit, query, tags });
  return res.items;
}
`;
  const { code } = transpileToPython(tsCode);
  assert.match(code, /async def fetchUsers\(limit: float, active: bool \| None = None, \*tags: str\) -> Awaitable\[list\[User\]\]:/);
  assert.match(code, /query = \(active if active is not None else True\)/);
  assert.match(code, /res = await get\("\/users", \{"limit": limit, "query": query, "tags": tags\}\)/);
  assert.match(code, /return res\.items/);
  assertValidPythonSyntax(code);
});

test('translates interfaces, type aliases, TypedDict, and enums', () => {
  const tsCode = `
interface Animal {
  name: string;
  age?: number;
  speak(volume: number): string;
}

type Point = {
  x: number;
  y: number;
};

type ID = string | number;

enum Status {
  Pending = "pending",
  Active = "active",
  Closed = 0,
  Archived,
}
`;
  const { code } = transpileToPython(tsCode);
  assert.match(code, /class Animal\(Protocol\):/);
  assert.match(code, /age: float \| None = None/);
  assert.match(code, /def speak\(self, volume: float\) -> str: \.\.\./);
  assert.match(code, /class Point\(TypedDict\):/);
  assert.match(code, /ID: TypeAlias = str \| float/);
  assert.match(code, /class Status\(Enum\):/);
  assert.match(code, /Pending = "pending"/);
  assert.match(code, /Archived = 1/);
  assertValidPythonSyntax(code);
});

test('translates classes, parameter properties, getters/setters, static methods, and super', () => {
  const tsCode = `
class Dog extends Animal implements Pet {
  static species = "canine";
  #secret = 42;

  constructor(public name: string, private age: number) {
    super(name);
  }

  get label(): string {
    return \`\${this.name} (\${this.age})\`;
  }

  static create(name: string): Dog {
    return new Dog(name, 1);
  }
}
`;
  const { code } = transpileToPython(tsCode);
  assert.match(code, /class Dog\(Animal\):  # implements Pet/);
  assert.match(code, /def __init__\(self, name: str, age: float\) -> None:/);
  assert.match(code, /self\.name = name/);
  assert.match(code, /self\.age = age/);
  assert.match(code, /_secret = 42/);
  assert.match(code, /super\(\)\.__init__\(name\)/);
  assert.match(code, /@property/);
  assert.match(code, /return f"\{self\.name\} \(\{self\.age\}\)"/);
  assert.match(code, /@staticmethod/);
  assertValidPythonSyntax(code);
});

test('translates control flow including range loops, match/case, try/catch, and do/while', () => {
  const tsCode = `
function controlFlow(items: number[], mode: string) {
  for (let i = 0; i < items.length; i++) {
    if (items[i] === null) {
      continue;
    } else if (items[i] > 10) {
      break;
    }
  }

  switch (mode) {
    case "a":
    case "b":
      console.log("ab");
      break;
    default:
      console.error("unknown");
  }

  try {
    doSomething();
  } catch (err) {
    throw new Error("failed");
  } finally {
    cleanup();
  }

  let count = 0;
  do {
    count++;
  } while (count < 3);
}
`;
  const { code } = transpileToPython(tsCode);
  assert.match(code, /for i in range\(len\(items\)\):/);
  assert.match(code, /if items\[i\] is None:/);
  assert.match(code, /match mode:/);
  assert.match(code, /case "a" \| "b":/);
  assert.match(code, /print\("ab"\)/);
  assert.match(code, /print\("unknown", file=sys\.stderr\)/);
  assert.match(code, /except Exception as err:/);
  assert.match(code, /raise Error\("failed"\)/);
  assert.match(code, /while True:/);
  assert.match(code, /count \+= 1/);
  assert.match(code, /if not \(count < 3\):/);
  assertValidPythonSyntax(code);
});

test('translates idiomatic JS array/object operations and hoists multi-line callbacks', () => {
  const tsCode = `
const nums = [1, 2, 3, 4];
const doubled = nums.map(n => n * 2);
const evens = nums.filter(n => n % 2 === 0);
const hasBig = nums.some(n => n > 10);
const keys = Object.keys(user);
const { name, role = "guest", ...rest } = user;

nums.forEach((n, idx) => {
  console.log(idx, n);
});

nums.sort((a, b) => {
  const diff = a - b;
  return diff;
});
`;
  const { code } = transpileToPython(tsCode);
  assert.match(code, /doubled = \[\(n \* 2\) for n in nums\]|doubled = \[n \* 2 for n in nums\]/);
  assert.match(code, /evens = \[n for n in nums if n % 2 == 0\]/);
  assert.match(code, /hasBig = any\(n > 10 for n in nums\)/);
  assert.match(code, /keys = list\(user\.keys\(\)\)/);
  assert.match(code, /role = user\.get\("role", "guest"\)/);
  assert.match(code, /for idx, n in enumerate\(nums\):/);
  assert.match(code, /def _fn_1\(a, b\):/);
  assert.match(code, /nums\.sort\(_fn_1\)/);
  assertValidPythonSyntax(code);
});

test('translates imports, exports, comments, and escapes Python keywords', () => {
  const tsCode = `
// Leading comment
import { readFile as read } from "node:fs";
import type { Config } from "./config";

/**
 * Compute value
 */
export const from = (className: string, inList: boolean) => {
  const lambda = inList ? className.trim() : "none";
  return lambda;
};
`;
  const { code } = transpileToPython(tsCode);
  assert.match(code, /# Leading comment/);
  assert.match(code, /from node_fs import readFile as read/);
  assert.match(code, /from \.config import Config  # type-only/);
  assert.match(code, /# Compute value/);
  assert.match(code, /def from_\(className: str, inList: bool\):/);
  assert.match(code, /lambda_ = \(className\.strip\(\) if inList else "none"\)/);
  assertValidPythonSyntax(code);
});

test('translates TSX/JSX cleanly', () => {
  const tsxCode = `
export function Card({ title, active }: CardProps) {
  return (
    <div className="card" data-active={active}>
      <h1>{title}</h1>
      <Badge active />
    </div>
  );
}
`;
  const { code } = transpileToPython(tsxCode, { fileName: 'Card.tsx' });
  assert.match(code, /def Card\(props: CardProps\):/);
  assert.match(code, /title = props\["title"\]/);
  assert.match(code, /jsx\("div", \{"className": "card", "data-active": active\}/);
  assert.match(code, /jsx\(Badge, \{"active": True\}\)/);
  assertValidPythonSyntax(code);
});

test('maintains accurate bidirectional line mapping', () => {
  const tsCode = [
    'function greet(name: string): string {',
    '  const msg = `Hi ${name}`;',
    '  return msg;',
    '}',
  ].join('\n');

  const { code, lineMap } = transpileToPython(tsCode, { showOriginalLineComments: true });
  const lines = code.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /# L1$/);
  assert.match(lines[1], /# L2$/);
  assert.match(lines[2], /# L3$/);

  assert.equal(findNearestSourceLine(lineMap, 2), 2);
  assert.equal(findNearestPyLine(lineMap, 3), 3);
});

test('transpiles examples/sample.ts to valid Python syntax', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const samplePath = path.join(__dirname, '..', 'examples', 'sample.ts');
  const src = fs.readFileSync(samplePath, 'utf8');
  const { code } = transpileToPython(src, { fileName: 'sample.ts' });
  assert.match(code, /class TaskBoard\(EventEmitter\):/);
  assert.match(code, /f'\{self\.name\}: \{len\(titles\)\} tasks \(\{", "\.join\(titles\)\}\)'/);
  assertValidPythonSyntax(code);
});
