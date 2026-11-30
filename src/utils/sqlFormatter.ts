import { formatSqlLiteralFrontend } from '../api/tauri';
import type { CellValue, DbDriver, QueryColumnMeta } from '../types/ferro';

interface SqlToken {
  type: 'ws' | 'comment' | 'string' | 'ident' | 'punct' | 'word' | 'other';
  text: string;
}

const SQL_KEYWORDS = new Set([
  'SELECT',
  'DISTINCT',
  'FROM',
  'WHERE',
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'AS',
  'ON',
  'USING',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'OUTER',
  'JOIN',
  'GROUP',
  'BY',
  'HAVING',
  'ORDER',
  'ASC',
  'DESC',
  'LIMIT',
  'OFFSET',
  'UNION',
  'ALL',
  'EXCEPT',
  'INTERSECT',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE',
  'ALTER',
  'DROP',
  'TABLE',
  'INDEX',
  'VIEW',
  'DATABASE',
  'IF',
  'EXISTS',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'EXISTS',
  'PRIMARY',
  'KEY',
  'DEFAULT',
  'TOP',
  'WITH',
  'RECURSIVE',
  'RETURNING',
  'EXPLAIN',
  'SHOW',
  'DESCRIBE',
  'PRAGMA',
]);

function tokenizeSql(input: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];

    // Whitespace
    if (/\s/.test(ch)) {
      const start = i;
      while (i < n && /\s/.test(input[i])) i += 1;
      tokens.push({ type: 'ws', text: input.slice(start, i) });
      continue;
    }

    // -- line comment
    if (ch === '-' && input[i + 1] === '-') {
      const start = i;
      while (i < n && input[i] !== '\n') i += 1;
      tokens.push({ type: 'comment', text: input.slice(start, i) });
      continue;
    }

    // /* block comment */
    if (ch === '/' && input[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      tokens.push({ type: 'comment', text: input.slice(start, i) });
      continue;
    }

    // 'string literal'
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < n) {
        if (input[i] === '\\' && i + 1 < n) {
          i += 2;
        } else if (input[i] === "'" && input[i + 1] === "'") {
          i += 2;
        } else if (input[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      tokens.push({ type: 'string', text: input.slice(start, i) });
      continue;
    }

    // Quoted identifiers: "...", `...`, [...]
    if (ch === '"' || ch === '`' || ch === '[') {
      const closeChar = ch === '[' ? ']' : ch;
      const start = i;
      i += 1;
      while (i < n) {
        if (input[i] === closeChar) {
          if (closeChar !== ']' && input[i + 1] === closeChar) {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      tokens.push({ type: 'ident', text: input.slice(start, i) });
      continue;
    }

    // Punctuation
    if (ch === ',' || ch === ';' || ch === '(' || ch === ')' || ch === '.') {
      tokens.push({ type: 'punct', text: ch });
      i += 1;
      continue;
    }

    // Word / number
    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(input[i])) i += 1;
      tokens.push({ type: 'word', text: input.slice(start, i) });
      continue;
    }

    // Operators & symbols (keep multi-char <=, >=, <>, !=, || intact)
    if (
      (ch === '<' && (input[i + 1] === '=' || input[i + 1] === '>')) ||
      ((ch === '>' || ch === '!') && input[i + 1] === '=') ||
      (ch === '|' && input[i + 1] === '|')
    ) {
      tokens.push({ type: 'other', text: input.slice(i, i + 2) });
      i += 2;
      continue;
    }

    tokens.push({ type: 'other', text: ch });
    i += 1;
  }

  return tokens;
}

export function formatSql(sql: string): string {
  const tokens = tokenizeSql(sql).filter((t) => t.type !== 'ws');
  if (tokens.length === 0) return '';

  const out: string[] = [];
  let indent = 0;
  let lineStart = true;

  const pushNewline = (extraIndent = indent) => {
    while (out.length > 0 && out[out.length - 1] === ' ') out.pop();
    if (out.length > 0 && !out[out.length - 1].endsWith('\n')) {
      out.push('\n');
    }
    if (extraIndent > 0) {
      out.push('  '.repeat(extraIndent));
    }
    lineStart = true;
  };

  const peekWord = (idx: number): string | null => {
    const t = tokens[idx];
    return t && t.type === 'word' ? t.text.toUpperCase() : null;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const upper = tok.type === 'word' ? tok.text.toUpperCase() : '';

    if (tok.type === 'comment') {
      if (!lineStart) out.push(' ');
      out.push(tok.text);
      pushNewline();
      continue;
    }

    if (tok.type === 'punct' && tok.text === ';') {
      while (out.length > 0 && out[out.length - 1] === ' ') out.pop();
      out.push(';');
      if (i < tokens.length - 1) {
        pushNewline(0);
        out.push('\n');
      }
      indent = 0;
      continue;
    }

    if (tok.type === 'punct' && tok.text === ',') {
      while (out.length > 0 && out[out.length - 1] === ' ') out.pop();
      out.push(',');
      if (indent === 0) {
        // Put top-level SELECT / SET items nicely on new lines if already multi-clause
        pushNewline(1);
      } else {
        out.push(' ');
        lineStart = false;
      }
      continue;
    }

    if (tok.type === 'punct' && tok.text === '(') {
      const needSpace =
        !lineStart &&
        prev &&
        prev.type !== 'punct' &&
        // Keep function calls tight like COUNT(*), SUM(a)
        !(prev.type === 'word' && !SQL_KEYWORDS.has(prev.text.toUpperCase()));
      if (needSpace) out.push(' ');
      out.push('(');
      lineStart = false;
      const nextUpper = peekWord(i + 1);
      if (nextUpper === 'SELECT') {
        indent += 1;
        pushNewline();
      }
      continue;
    }

    if (tok.type === 'punct' && tok.text === ')') {
      while (out.length > 0 && out[out.length - 1] === ' ') out.pop();
      if (indent > 0 && prev && prev.type !== 'punct') {
        // Only decrease indent if we entered a subquery indent block; safe clamp
        indent = Math.max(0, indent - 1);
      }
      out.push(')');
      lineStart = false;
      continue;
    }

    if (tok.type === 'punct' && tok.text === '.') {
      while (out.length > 0 && out[out.length - 1] === ' ') out.pop();
      out.push('.');
      lineStart = false;
      continue;
    }

    if (tok.type === 'word' && SQL_KEYWORDS.has(upper)) {
      // Multi-word clause starts
      const twoWord = `${upper} ${peekWord(i + 1) ?? ''}`;
      if (
        twoWord === 'LEFT JOIN' ||
        twoWord === 'RIGHT JOIN' ||
        twoWord === 'INNER JOIN' ||
        twoWord === 'FULL JOIN' ||
        twoWord === 'CROSS JOIN' ||
        twoWord === 'GROUP BY' ||
        twoWord === 'ORDER BY' ||
        twoWord === 'UNION ALL'
      ) {
        if (!lineStart) pushNewline(indent);
        out.push(twoWord);
        i += 1;
        lineStart = false;
        continue;
      }

      if (
        upper === 'SELECT' ||
        upper === 'FROM' ||
        upper === 'WHERE' ||
        upper === 'HAVING' ||
        upper === 'LIMIT' ||
        upper === 'OFFSET' ||
        upper === 'UNION' ||
        upper === 'VALUES' ||
        upper === 'SET' ||
        upper === 'JOIN' ||
        upper === 'RETURNING'
      ) {
        if (!lineStart) pushNewline(indent);
        out.push(upper);
        lineStart = false;
        continue;
      }

      if (upper === 'AND' || upper === 'OR' || upper === 'ON') {
        if (!lineStart) pushNewline(indent + 1);
        out.push(upper);
        lineStart = false;
        continue;
      }

      if (!lineStart && !(prev?.type === 'punct' && (prev.text === '(' || prev.text === '.'))) {
        out.push(' ');
      }
      out.push(upper);
      lineStart = false;
      continue;
    }

    // Normal word, string, ident, operator
    const noLeadingSpace =
      lineStart ||
      (prev?.type === 'punct' && (prev.text === '(' || prev.text === '.'));
    if (!noLeadingSpace) {
      out.push(' ');
    }
    out.push(tok.text);
    lineStart = false;
  }

  return out.join('').trim();
}

export function extractStatementAtCursor(sql: string, cursorOffset: number): string {
  const n = sql.length;
  if (n === 0) return '';

  const splitPoints: number[] = [];
  let i = 0;

  while (i < n) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const closeChar = ch === '[' ? ']' : ch;
      i += 1;
      while (i < n) {
        if (sql[i] === closeChar) {
          if (closeChar !== ']' && sql[i + 1] === closeChar) i += 2;
          else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === ';') {
      splitPoints.push(i);
    }
    i += 1;
  }

  let start = 0;
  for (const semiIdx of splitPoints) {
    if (cursorOffset <= semiIdx) {
      const candidate = sql.slice(start, semiIdx).trim();
      if (candidate) return candidate;
      // If cursor sits right after an empty segment before semicolon, keep scanning
      start = semiIdx + 1;
      continue;
    }
    start = semiIdx + 1;
  }

  const tail = sql.slice(start).trim();
  if (tail) return tail;

  // Cursor was past trailing semicolon: return the last non-empty statement
  let prevStart = 0;
  let lastNonEmpty = '';
  for (const semiIdx of splitPoints) {
    const seg = sql.slice(prevStart, semiIdx).trim();
    if (seg) lastNonEmpty = seg;
    prevStart = semiIdx + 1;
  }
  return lastNonEmpty || sql.trim();
}

export function inferTableNameFromSql(sql: string): string {
  const m = sql.match(/\bFROM\s+([`"\[\]\w.]+)/i);
  if (m && m[1]) {
    return m[1].replace(/[`"\[\]]/g, '');
  }
  return 'target_table';
}

function cellToPlainString(val: CellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

export function formatRowsAsTsv(columns: QueryColumnMeta[], rows: CellValue[][]): string {
  const header = columns.map((c) => c.name).join('\t');
  const body = rows.map((row) =>
    row.map((cell) => cellToPlainString(cell).replace(/[\t\r\n]+/g, ' ')).join('\t'),
  );
  return [header, ...body].join('\n');
}

export function formatRowsAsJson(columns: QueryColumnMeta[], rows: CellValue[][]): string {
  const objs = rows.map((row) => {
    const rec: Record<string, CellValue> = {};
    columns.forEach((col, idx) => {
      rec[col.name] = row[idx] ?? null;
    });
    return rec;
  });
  return JSON.stringify(objs, null, 2);
}

export function formatRowsAsMarkdown(columns: QueryColumnMeta[], rows: CellValue[][]): string {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const header = `| ${columns.map((c) => esc(c.name)).join(' | ')} |`;
  const sep = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map(
    (row) => `| ${columns.map((_, idx) => esc(cellToPlainString(row[idx] ?? null))).join(' | ')} |`,
  );
  return [header, sep, ...body].join('\n');
}

function quoteIdentByDriver(driver: DbDriver, ident: string): string {
  if (driver === 'mysql') return `\`${ident.replace(/`/g, '``')}\``;
  if (driver === 'mssql') {
    return ident
      .split('.')
      .map((p) => `[${p.replace(/]/g, ']]')}]`)
      .join('.');
  }
  return ident
    .split('.')
    .map((p) => `"${p.replace(/"/g, '""')}"`)
    .join('.');
}

export function formatRowsAsInsertSql(
  driver: DbDriver,
  tableName: string,
  columns: QueryColumnMeta[],
  rows: CellValue[][],
): string {
  const qTable = quoteIdentByDriver(driver, tableName || 'target_table');
  const qCols = columns.map((c) => quoteIdentByDriver(driver, c.name)).join(', ');
  return rows
    .map((row) => {
      const vals = columns
        .map((_, idx) => formatSqlLiteralFrontend(driver, row[idx] ?? null))
        .join(', ');
      return `INSERT INTO ${qTable} (${qCols}) VALUES (${vals});`;
    })
    .join('\n');
}
