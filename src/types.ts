export interface TranspileOptions {
  /** Translate common JS/TS idioms into Python equivalents (default: true). */
  idiomaticTransforms?: boolean;
  /** Emit translated TypeScript type annotations as Python type hints (default: true). */
  includeTypeHints?: boolean;
  /** Append trailing `# L<line>` comments referencing the original TS/JS line (default: false). */
  showOriginalLineComments?: boolean;
  /** File name used to infer TS/JS/TSX/JSX ScriptKind (default: "input.ts"). */
  fileName?: string;
}

export interface LineMap {
  /** 1-based generated Python line -> 1-based original TS/JS source line. */
  pyToSource: Map<number, number>;
  /** 1-based original TS/JS source line -> list of 1-based generated Python lines. */
  sourceToPy: Map<number, number[]>;
}

export interface TranspileResult {
  code: string;
  lineMap: LineMap;
}

/**
 * Find the closest 1-based TS/JS source line corresponding to a 1-based Python line.
 */
export function findNearestSourceLine(lineMap: LineMap, pyLine: number): number | undefined {
  const direct = lineMap.pyToSource.get(pyLine);
  if (direct !== undefined) {
    return direct;
  }

  let bestLine: number | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const [pLine, sLine] of lineMap.pyToSource.entries()) {
    const dist = Math.abs(pLine - pyLine);
    if (dist < bestDist || (dist === bestDist && pLine < pyLine)) {
      bestDist = dist;
      bestLine = sLine;
    }
  }
  return bestLine;
}

/**
 * Find the closest 1-based Python line corresponding to a 1-based TS/JS source line.
 */
export function findNearestPyLine(lineMap: LineMap, sourceLine: number): number | undefined {
  const direct = lineMap.sourceToPy.get(sourceLine);
  if (direct && direct.length > 0) {
    return direct[0];
  }

  let bestPyLine: number | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const [sLine, pyLines] of lineMap.sourceToPy.entries()) {
    if (pyLines.length === 0) {
      continue;
    }
    const dist = Math.abs(sLine - sourceLine);
    if (dist < bestDist || (dist === bestDist && sLine < sourceLine)) {
      bestDist = dist;
      bestPyLine = pyLines[0];
    }
  }
  return bestPyLine;
}
