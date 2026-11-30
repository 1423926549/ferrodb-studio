import type { CellValue, QueryColumnMeta as ColumnMeta } from '../types/ferro';

export interface FilteredResultRow {
  row: CellValue[];
  origIdx: number;
}

type Token =
  | { type: 'ident'; value: string; quoted: boolean }
  | { type: 'string'; value: string }
  | { type: 'number'; value: number }
  | { type: 'op'; value: '=' | '!=' | '<>' | '<' | '<=' | '>' | '>=' }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }
  | { type: 'keyword'; value: string };

const KEYWORDS = new Set([
  'AND',
  'OR',
  'NOT',
  'IS',
  'NULL',
  'IN',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'TRUE',
  'FALSE',
]);

function cellToSearchString(cell: CellValue): string {
  if (cell === null || cell === undefined) return 'null';
  if (typeof cell === 'object') return JSON.stringify(cell);
  return String(cell);
}

function shouldUsePlainKeywordFallback(clause: string): boolean {
  if (/['"`()=<>!]/.test(clause)) return false;
  if (/\b(AND|OR|NOT|IS|IN|LIKE|ILIKE|BETWEEN)\b/i.test(clause)) return false;
  return true;
}

function tokenizeWhere(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i += 1;
      continue;
    }

    if (ch === '!' && input[i + 1] === '=') {
      tokens.push({ type: 'op', value: '!=' });
      i += 2;
      continue;
    }
    if (ch === '<' && input[i + 1] === '>') {
      tokens.push({ type: 'op', value: '<>' });
      i += 2;
      continue;
    }
    if (ch === '<' && input[i + 1] === '=') {
      tokens.push({ type: 'op', value: '<=' });
      i += 2;
      continue;
    }
    if (ch === '>' && input[i + 1] === '=') {
      tokens.push({ type: 'op', value: '>=' });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '<' || ch === '>') {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }

    if (ch === "'") {
      let val = '';
      i += 1;
      let closed = false;
      while (i < len) {
        if (input[i] === '\\' && i + 1 < len) {
          val += input[i + 1];
          i += 2;
          continue;
        }
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        val += input[i];
        i += 1;
      }
      if (!closed) {
        throw new Error('字符串缺少闭合单引号');
      }
      tokens.push({ type: 'string', value: val });
      continue;
    }

    if (ch === '`') {
      let val = '';
      i += 1;
      let closed = false;
      while (i < len) {
        if (input[i] === '`') {
          if (input[i + 1] === '`') {
            val += '`';
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        val += input[i];
        i += 1;
      }
      if (!closed) {
        throw new Error('字段标识符缺少闭合反引号');
      }
      tokens.push({ type: 'ident', value: val, quoted: true });
      continue;
    }

    if (ch === '[') {
      let val = '';
      i += 1;
      let closed = false;
      while (i < len) {
        if (input[i] === ']') {
          closed = true;
          i += 1;
          break;
        }
        val += input[i];
        i += 1;
      }
      if (!closed) {
        throw new Error('字段标识符缺少闭合方括号');
      }
      tokens.push({ type: 'ident', value: val, quoted: true });
      continue;
    }

    if (ch === '"') {
      let val = '';
      i += 1;
      let closed = false;
      while (i < len) {
        if (input[i] === '\\' && i + 1 < len) {
          val += input[i + 1];
          i += 2;
          continue;
        }
        if (input[i] === '"') {
          if (input[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        val += input[i];
        i += 1;
      }
      if (!closed) {
        throw new Error('双引号内容缺少闭合引号');
      }
      tokens.push({ type: 'ident', value: val, quoted: true });
      continue;
    }

    // Numeric literal (including optional leading minus sign)
    if (
      /[0-9]/.test(ch) ||
      (ch === '-' && i + 1 < len && /[0-9]/.test(input[i + 1]))
    ) {
      const start = i;
      if (ch === '-') i += 1;
      let hasDot = false;
      while (i < len) {
        const c = input[i];
        if (/[0-9]/.test(c)) {
          i += 1;
        } else if (c === '.' && !hasDot) {
          hasDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const num = Number(input.slice(start, i));
      if (!Number.isFinite(num)) {
        throw new Error(`无效数字 "${input.slice(start, i)}"`);
      }
      tokens.push({ type: 'number', value: num });
      continue;
    }

    if (/[A-Za-z_\u4e00-\u9fa5]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$.\u4e00-\u9fa5]/.test(input[i])) {
        i += 1;
      }
      const raw = input.slice(start, i);
      const upper = raw.toUpperCase();
      if (KEYWORDS.has(upper)) {
        tokens.push({ type: 'keyword', value: upper });
      } else {
        tokens.push({ type: 'ident', value: raw, quoted: false });
      }
      continue;
    }

    throw new Error(`无法识别的字符 "${ch}"`);
  }

  return tokens;
}

type RowValueGetter = (row: CellValue[]) => CellValue;
type RowPredicate = (row: CellValue[]) => boolean;

function toNumericIfValid(val: CellValue): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
  }
  return null;
}

function compareValues(
  left: CellValue,
  right: CellValue,
  op: '=' | '!=' | '<>' | '<' | '<=' | '>' | '>=',
): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }

  const ln = toNumericIfValid(left);
  const rn = toNumericIfValid(right);
  if (ln !== null && rn !== null) {
    switch (op) {
      case '=':
        return ln === rn;
      case '!=':
      case '<>':
        return ln !== rn;
      case '<':
        return ln < rn;
      case '<=':
        return ln <= rn;
      case '>':
        return ln > rn;
      case '>=':
        return ln >= rn;
    }
  }

  const ls = typeof left === 'object' ? JSON.stringify(left) : String(left);
  const rs = typeof right === 'object' ? JSON.stringify(right) : String(right);
  switch (op) {
    case '=':
      return ls.toLowerCase() === rs.toLowerCase();
    case '!=':
    case '<>':
      return ls.toLowerCase() !== rs.toLowerCase();
    case '<':
      return ls < rs;
    case '<=':
      return ls <= rs;
    case '>':
      return ls > rs;
    case '>=':
      return ls >= rs;
  }
}

function likePatternToRegex(pattern: string): RegExp {
  let regexStr = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '%') {
      regexStr += '.*';
    } else if (ch === '_') {
      regexStr += '.';
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'is');
}

function compileWherePredicate(columns: ColumnMeta[], tokens: Token[]): RowPredicate {
  const colIndexMap = new Map<string, number>();
  columns.forEach((col, idx) => {
    colIndexMap.set(col.name.toLowerCase(), idx);
  });

  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token | undefined => tokens[pos++];

  const matchKeyword = (kw: string): boolean => {
    const t = peek();
    if (t?.type === 'keyword' && t.value === kw) {
      pos += 1;
      return true;
    }
    return false;
  };

  const resolveColumnIndex = (rawName: string): number | undefined => {
    const lower = rawName.toLowerCase();
    if (colIndexMap.has(lower)) return colIndexMap.get(lower);
    const dotIdx = lower.lastIndexOf('.');
    if (dotIdx >= 0) {
      const suffix = lower.slice(dotIdx + 1);
      if (colIndexMap.has(suffix)) return colIndexMap.get(suffix);
    }
    return undefined;
  };

  const parseValueExpr = (allowColumn: boolean): RowValueGetter => {
    const t = consume();
    if (!t) {
      throw new Error('条件表达式不完整');
    }
    if (t.type === 'string' || t.type === 'number') {
      const literal = t.value;
      return () => literal;
    }
    if (t.type === 'keyword') {
      if (t.value === 'NULL') return () => null;
      if (t.value === 'TRUE') return () => true;
      if (t.value === 'FALSE') return () => false;
      throw new Error(`意外的关键字 "${t.value}"`);
    }
    if (t.type === 'ident') {
      const colIdx = resolveColumnIndex(t.value);
      if (colIdx !== undefined) {
        return (row) => row[colIdx] ?? null;
      }
      if (t.quoted && !allowColumn) {
        const strLit = t.value;
        return () => strLit;
      }
      if (allowColumn) {
        throw new Error(`未找到字段 "${t.value}"`);
      }
      // If RHS has double-quoted value not matching a column, treat as string literal
      if (t.quoted) {
        const strLit = t.value;
        return () => strLit;
      }
      throw new Error(`未找到字段 "${t.value}"`);
    }
    throw new Error('条件格式有误');
  };

  const parsePredicate = (): RowPredicate => {
    const lhs = parseValueExpr(true);

    if (matchKeyword('IS')) {
      const negated = matchKeyword('NOT');
      if (!matchKeyword('NULL')) {
        throw new Error('IS 后面应为 NULL 或 NOT NULL');
      }
      return (row) => {
        const val = lhs(row);
        const isNull = val === null || val === undefined;
        return negated ? !isNull : isNull;
      };
    }

    const hasNot = matchKeyword('NOT');

    if (matchKeyword('IN')) {
      if (peek()?.type !== 'lparen') {
        throw new Error('IN 后面缺少 "("');
      }
      consume();
      const getters: RowValueGetter[] = [];
      if (peek()?.type !== 'rparen') {
        getters.push(parseValueExpr(false));
        while (peek()?.type === 'comma') {
          consume();
          getters.push(parseValueExpr(false));
        }
      }
      if (peek()?.type !== 'rparen') {
        throw new Error('IN 列表缺少闭合 ")"');
      }
      consume();
      return (row) => {
        const leftVal = lhs(row);
        if (leftVal === null || leftVal === undefined) return false;
        const matched = getters.some((g) => compareValues(leftVal, g(row), '='));
        return hasNot ? !matched : matched;
      };
    }

    if (matchKeyword('BETWEEN')) {
      const lowGetter = parseValueExpr(false);
      if (!matchKeyword('AND')) {
        throw new Error('BETWEEN 语法缺少 AND');
      }
      const highGetter = parseValueExpr(false);
      return (row) => {
        const leftVal = lhs(row);
        if (leftVal === null || leftVal === undefined) return false;
        const inRange =
          compareValues(leftVal, lowGetter(row), '>=') &&
          compareValues(leftVal, highGetter(row), '<=');
        return hasNot ? !inRange : inRange;
      };
    }

    if (matchKeyword('LIKE') || matchKeyword('ILIKE')) {
      const patternGetter = parseValueExpr(false);
      return (row) => {
        const leftVal = lhs(row);
        const patVal = patternGetter(row);
        if (leftVal === null || leftVal === undefined || patVal === null || patVal === undefined) {
          return false;
        }
        const regex = likePatternToRegex(String(patVal));
        const matched = regex.test(cellToSearchString(leftVal));
        return hasNot ? !matched : matched;
      };
    }

    if (hasNot) {
      throw new Error('NOT 后面应为 IN / BETWEEN / LIKE');
    }

    const opTok = consume();
    if (!opTok || opTok.type !== 'op') {
      throw new Error('缺少比较运算符（如 =、!=、>、<、LIKE、IN、IS NULL）');
    }
    const rhs = parseValueExpr(false);
    const op = opTok.value;
    return (row) => compareValues(lhs(row), rhs(row), op);
  };

  const parsePrimary = (): RowPredicate => {
    if (peek()?.type === 'lparen') {
      consume();
      const inner = parseOrExpr();
      if (peek()?.type !== 'rparen') {
        throw new Error('括号缺少闭合 ")"');
      }
      consume();
      return inner;
    }
    return parsePredicate();
  };

  const parseNotExpr = (): RowPredicate => {
    if (matchKeyword('NOT')) {
      const inner = parseNotExpr();
      return (row) => !inner(row);
    }
    return parsePrimary();
  };

  const parseAndExpr = (): RowPredicate => {
    let left = parseNotExpr();
    while (matchKeyword('AND')) {
      const right = parseNotExpr();
      const prev = left;
      left = (row) => prev(row) && right(row);
    }
    return left;
  };

  const parseOrExpr = (): RowPredicate => {
    let left = parseAndExpr();
    while (matchKeyword('OR')) {
      const right = parseAndExpr();
      const prev = left;
      left = (row) => prev(row) || right(row);
    }
    return left;
  };

  const pred = parseOrExpr();
  if (pos < tokens.length) {
    throw new Error('条件末尾存在无法解析的多余内容');
  }
  return pred;
}

export function filterResultRowsByWhere(
  columns: ColumnMeta[],
  rows: CellValue[][],
  whereClause: string,
): { rows: FilteredResultRow[]; error: string | null } {
  const trimmed = whereClause.trim();
  if (!trimmed) {
    return {
      rows: rows.map((row, origIdx) => ({ row, origIdx })),
      error: null,
    };
  }

  const normalized = trimmed.replace(/^where\s+/i, '').trim();
  if (!normalized) {
    return {
      rows: rows.map((row, origIdx) => ({ row, origIdx })),
      error: null,
    };
  }

  if (shouldUsePlainKeywordFallback(normalized)) {
    const q = normalized.toLowerCase();
    return {
      rows: rows
        .map((row, origIdx) => ({ row, origIdx }))
        .filter(({ row }) => row.some((cell) => cellToSearchString(cell).toLowerCase().includes(q))),
      error: null,
    };
  }

  try {
    const tokens = tokenizeWhere(normalized);
    if (tokens.length === 0) {
      return {
        rows: rows.map((row, origIdx) => ({ row, origIdx })),
        error: null,
      };
    }
    const predicate = compileWherePredicate(columns, tokens);
    const matched: FilteredResultRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (predicate(rows[i])) {
        matched.push({ row: rows[i], origIdx: i });
      }
    }
    return { rows: matched, error: null };
  } catch (err) {
    return {
      rows: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
