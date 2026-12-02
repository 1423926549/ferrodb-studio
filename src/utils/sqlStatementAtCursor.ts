import type { DbDriver } from '../types/ferro';

export interface SqlStatementRange {
  from: number;
  to: number;
  sql: string;
}

type BlockKind = 'begin' | 'case';

function stripLeadingComments(src: string): string {
  let s = src.replace(/^\uFEFF/, '');
  while (true) {
    s = s.trimStart();
    if (s.startsWith('--')) {
      const idx = s.indexOf('\n');
      if (idx < 0) return '';
      s = s.slice(idx + 1);
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/', 2);
      if (end < 0) return '';
      s = s.slice(end + 2);
      continue;
    }
    return s;
  }
}

function parseDollarTag(doc: string, idx: number): { end: number; tag: string } | null {
  if (doc[idx] !== '$') return null;
  let j = idx + 1;
  while (j < doc.length) {
    const ch = doc[j];
    if (ch === '$') {
      return { end: j + 1, tag: doc.slice(idx, j + 1) };
    }
    if (!/[A-Za-z0-9_]/.test(ch)) {
      return null;
    }
    j += 1;
  }
  return null;
}

function peekNextWord(doc: string, idx: number): string | null {
  let i = idx;
  while (i < doc.length) {
    const ch = doc[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && doc[i + 1] === '-') {
      const nl = doc.indexOf('\n', i + 2);
      if (nl < 0) return null;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && doc[i + 1] === '*') {
      const end = doc.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < doc.length && /[A-Za-z0-9_$]/.test(doc[i])) {
        i += 1;
      }
      return doc.slice(start, i).toUpperCase();
    }
    return null;
  }
  return null;
}

function parseDelimiterLine(line: string): string | null {
  const m = line.match(/^\s*DELIMITER\s+(\S+)\s*$/i);
  return m ? m[1] : null;
}

/**
 * Splits a SQL document into non-empty top-level statements with exact character offsets.
 */
export function splitSqlRanges(doc: string): SqlStatementRange[] {
  const out: SqlStatementRange[] = [];
  const len = doc.length;
  let i = 0;
  let stmtStart = 0;
  let activeDelim = ';';

  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | null = null;

  let firstKw: string | null = null;
  let prevKw: string | null = null;
  let isRoutineStmt = false;
  let parenDepth = 0;
  const blockStack: BlockKind[] = [];

  const resetMeta = () => {
    firstKw = null;
    prevKw = null;
    isRoutineStmt = false;
    parenDepth = 0;
    blockStack.length = 0;
  };

  const pushSegment = (rawEnd: number) => {
    const slice = doc.slice(stmtStart, rawEnd);
    const trimmed = slice.trim();
    if (!trimmed || !stripLeadingComments(trimmed)) return;
    const leadOffset = slice.indexOf(trimmed);
    const from = stmtStart + Math.max(0, leadOffset);
    const to = from + trimmed.length;
    out.push({ from, to, sql: trimmed });
  };

  while (i < len) {
    if (dollarTag !== null) {
      if (doc.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      i += 1;
      continue;
    }

    if (
      !inSingle &&
      !inDouble &&
      !inBacktick &&
      !inLineComment &&
      !inBlockComment &&
      (i === 0 || doc[i - 1] === '\n') &&
      !stripLeadingComments(doc.slice(stmtStart, i)).trim()
    ) {
      const nl = doc.indexOf('\n', i);
      const lineEnd = nl >= 0 ? nl : len;
      const delim = parseDelimiterLine(doc.slice(i, lineEnd));
      if (delim) {
        activeDelim = delim;
        resetMeta();
        i = nl >= 0 ? lineEnd + 1 : len;
        stmtStart = i;
        continue;
      }
    }

    if (
      !inSingle &&
      !inDouble &&
      !inBacktick &&
      !inLineComment &&
      !inBlockComment &&
      doc.startsWith(activeDelim, i)
    ) {
      const canSplit = activeDelim !== ';' || blockStack.length === 0;
      if (canSplit) {
        pushSegment(i);
        resetMeta();
        i += activeDelim.length;
        stmtStart = i;
        continue;
      }
    }

    const ch = doc[i];
    const next = doc[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '-' && next === '-') {
        inLineComment = true;
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === '$') {
        const dt = parseDollarTag(doc, i);
        if (dt) {
          dollarTag = dt.tag;
          i = dt.end;
          continue;
        }
      }
    }

    if (ch === "'" && !inDouble && !inBacktick) {
      if (inSingle && next === "'") {
        i += 2;
        continue;
      }
      inSingle = !inSingle;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
      i += 1;
      continue;
    }
    if (ch === '`' && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
      i += 1;
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '(') {
        parenDepth += 1;
        prevKw = null;
        i += 1;
        continue;
      }
      if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        prevKw = null;
        i += 1;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const start = i;
        while (i < len && /[A-Za-z0-9_$]/.test(doc[i])) {
          i += 1;
        }
        const tokUpper = doc.slice(start, i).toUpperCase();
        if (!firstKw) firstKw = tokUpper;
        if (
          parenDepth === 0 &&
          (firstKw === 'CREATE' || firstKw === 'ALTER') &&
          blockStack.length === 0 &&
          (tokUpper === 'PROCEDURE' ||
            tokUpper === 'FUNCTION' ||
            tokUpper === 'TRIGGER' ||
            tokUpper === 'EVENT')
        ) {
          isRoutineStmt = true;
        }
        if (isRoutineStmt) {
          if (tokUpper === 'BEGIN') {
            const nw = peekNextWord(doc, i);
            if (nw !== 'TRANSACTION' && nw !== 'TRAN' && nw !== 'WORK') {
              blockStack.push('begin');
            }
          } else if (tokUpper === 'CASE') {
            if (prevKw !== 'END') blockStack.push('case');
          } else if (tokUpper === 'END') {
            const nw = peekNextWord(doc, i);
            if (nw === 'CASE') {
              if (blockStack[blockStack.length - 1] === 'case') {
                blockStack.pop();
              }
            } else if (
              nw !== 'IF' &&
              nw !== 'LOOP' &&
              nw !== 'WHILE' &&
              nw !== 'REPEAT' &&
              nw !== 'FOR'
            ) {
              blockStack.pop();
            }
          }
        }
        prevKw = tokUpper;
        continue;
      }
      if (!/\s/.test(ch)) {
        prevKw = null;
      }
    }

    i += 1;
  }

  pushSegment(len);
  return out;
}

/**
 * Extracts the SQL statement enclosing `cursorOffset`, or the closest preceding statement
 * if the cursor sits right after a semicolon / trailing whitespace.
 */
export function extractStatementAtCursor(
  doc: string,
  cursorOffset: number,
): SqlStatementRange | null {
  const ranges = splitSqlRanges(doc);
  if (ranges.length === 0) return null;

  for (const r of ranges) {
    if (cursorOffset >= r.from && cursorOffset <= r.to + 1) {
      return r;
    }
  }

  // If cursor is in whitespace after a statement (before the next), prefer preceding statement
  let preceding: SqlStatementRange | null = null;
  for (const r of ranges) {
    if (r.to < cursorOffset) {
      preceding = r;
    } else {
      break;
    }
  }
  return preceding ?? ranges[0];
}

export function buildExplainSql(driver: DbDriver, rawSql: string): string {
  const clean = rawSql.trim().replace(/;+\s*$/, '');
  if (!clean) return '';

  const stripped = stripLeadingComments(clean).toUpperCase();
  if (stripped.startsWith('EXPLAIN')) {
    return `${clean};`;
  }

  switch (driver) {
    case 'mysql':
      return `EXPLAIN ${clean};`;
    case 'postgres':
      return `EXPLAIN (VERBOSE, COSTS) ${clean};`;
    case 'sqlite':
      return `EXPLAIN QUERY PLAN ${clean};`;
    case 'mssql':
      return `SET SHOWPLAN_TEXT ON;\n${clean};\nSET SHOWPLAN_TEXT OFF;`;
    case 'oracle':
      return `EXPLAIN PLAN FOR ${clean};\nSELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY());`;
    default:
      return `${clean};`;
  }
}
