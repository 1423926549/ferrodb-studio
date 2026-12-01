import type { Completion, CompletionContext, CompletionSource } from '@codemirror/autocomplete';
import type { DbDriver } from '../types/ferro';

export interface TableColumnInfo {
  name: string;
  dataType?: string;
  comment?: string | null;
}

export interface SqlTableSummary {
  name: string;
  kind: 'table' | 'view';
  comment?: string | null;
}

export interface SqlCompletionData {
  driver: DbDriver;
  currentDatabase?: string;
  databases: string[];
  tablesByDb: Record<string, SqlTableSummary[]>;
  tableColumns: Record<string, TableColumnInfo[]>;
}

export interface StatementTableRef {
  table: string;
  alias?: string;
}

const CLAUSE_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'OUTER',
  'NATURAL',
  'ON',
  'USING',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'SET',
  'VALUES',
  'RETURNING',
  'FOR',
  'WINDOW',
  'AS',
  'AND',
  'OR',
  'NOT',
  'IN',
  'EXISTS',
  'INTO',
  'UPDATE',
  'DELETE',
  'INSERT',
  'WITH',
]);

const COMMA_STOP_KEYWORDS = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'OUTER',
  'NATURAL',
  'ON',
  'USING',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'SET',
  'VALUES',
  'RETURNING',
  'FOR',
  'WINDOW',
]);

const SQL_FUNCTIONS: Array<{ name: string; detail: string }> = [
  { name: 'COUNT', detail: 'COUNT(expr)' },
  { name: 'SUM', detail: 'SUM(expr)' },
  { name: 'AVG', detail: 'AVG(expr)' },
  { name: 'MIN', detail: 'MIN(expr)' },
  { name: 'MAX', detail: 'MAX(expr)' },
  { name: 'COALESCE', detail: 'COALESCE(a, b)' },
  { name: 'IFNULL', detail: 'IFNULL(a, b)' },
  { name: 'NULLIF', detail: 'NULLIF(a, b)' },
  { name: 'CONCAT', detail: 'CONCAT(a, b)' },
  { name: 'SUBSTRING', detail: 'SUBSTRING(str, pos, len)' },
  { name: 'LENGTH', detail: 'LENGTH(str)' },
  { name: 'LOWER', detail: 'LOWER(str)' },
  { name: 'UPPER', detail: 'UPPER(str)' },
  { name: 'TRIM', detail: 'TRIM(str)' },
  { name: 'REPLACE', detail: 'REPLACE(str, from, to)' },
  { name: 'ROUND', detail: 'ROUND(num, decimals)' },
  { name: 'CAST', detail: 'CAST(expr AS type)' },
  { name: 'NOW', detail: 'NOW()' },
  { name: 'CURRENT_TIMESTAMP', detail: 'CURRENT_TIMESTAMP' },
  { name: 'CURRENT_DATE', detail: 'CURRENT_DATE' },
  { name: 'DATE_FORMAT', detail: 'DATE_FORMAT(dt, fmt)' },
  { name: 'ROW_NUMBER', detail: 'ROW_NUMBER() OVER (...)' },
  { name: 'RANK', detail: 'RANK() OVER (...)' },
  { name: 'DENSE_RANK', detail: 'DENSE_RANK() OVER (...)' },
  { name: 'JSON_EXTRACT', detail: 'JSON_EXTRACT(doc, path)' },
];

const SQL_DATA_TYPES: string[] = [
  'INT',
  'BIGINT',
  'SMALLINT',
  'TINYINT',
  'DECIMAL',
  'NUMERIC',
  'FLOAT',
  'DOUBLE',
  'VARCHAR',
  'CHAR',
  'TEXT',
  'LONGTEXT',
  'BOOLEAN',
  'DATE',
  'TIME',
  'DATETIME',
  'TIMESTAMP',
  'JSON',
  'JSONB',
  'UUID',
  'BLOB',
  'BYTEA',
];

const DDL_COLUMN_CONSTRAINTS: string[] = [
  'NOT NULL',
  'NULL',
  'PRIMARY KEY',
  'AUTO_INCREMENT',
  'UNIQUE',
  'DEFAULT',
  'COMMENT',
  'REFERENCES',
  'CHECK',
];

function stripIdentifierQuotes(raw: string): string {
  return raw
    .split('.')
    .map((part) => {
      const t = part.trim();
      if (t.length >= 2) {
        if (
          (t.startsWith('`') && t.endsWith('`')) ||
          (t.startsWith('"') && t.endsWith('"')) ||
          (t.startsWith('[') && t.endsWith(']'))
        ) {
          return t.slice(1, -1);
        }
      }
      return t;
    })
    .filter(Boolean)
    .join('.');
}

function getCurrentStatementRange(docText: string, cursorPos: number): [number, number] {
  let stmtStart = 0;
  let stmtEnd = docText.length;

  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < docText.length; i += 1) {
    const ch = docText[i];
    const next = docText[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === "'" && next === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      continue;
    }

    if (ch === ';') {
      if (i < cursorPos) {
        stmtStart = i + 1;
      } else {
        stmtEnd = i;
        break;
      }
    }
  }

  return [stmtStart, stmtEnd];
}

function isInsideStringOrComment(docText: string, cursorPos: number): boolean {
  let inSingle = false;
  let inLineComment = false;
  let inBlockComment = false;

  const limit = Math.min(cursorPos, docText.length);
  for (let i = 0; i < limit; i += 1) {
    const ch = docText[i];
    const next = docText[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === "'" && next === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    }
  }

  return inSingle || inLineComment || inBlockComment;
}

function maskStringsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        out += sql[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < sql.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === "'") {
      out += ' ';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '\\') {
          out += '  ';
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += '  ';
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          out += ' ';
          i += 1;
          break;
        }
        out += sql[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

const IDENT_PART = '(?:`[^`]+`|"[^"]+"|\\[[^\\]]+\\]|[A-Za-z_][\\w$]*)';
const TABLE_NAME_PART = `${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART})*`;

export function extractStatementTableRefs(
  docText: string,
  cursorPos: number,
): StatementTableRef[] {
  const [stmtStart, stmtEnd] = getCurrentStatementRange(docText, cursorPos);
  const cleaned = maskStringsAndComments(docText.slice(stmtStart, stmtEnd));

  const refs: StatementTableRef[] = [];
  const seen = new Set<string>();
  const addRef = (rawTable: string, rawAlias?: string) => {
    const table = stripIdentifierQuotes(rawTable.replace(/\s*\.\s*/g, '.'));
    if (!table || CLAUSE_KEYWORDS.has(table.toUpperCase())) return;
    let alias = rawAlias ? stripIdentifierQuotes(rawAlias) : undefined;
    if (alias && CLAUSE_KEYWORDS.has(alias.toUpperCase())) {
      alias = undefined;
    }
    const key = `${table.toLowerCase()}::${alias?.toLowerCase() ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ table, alias });
  };

  const tokenRe = new RegExp(
    `\\b(FROM|JOIN|UPDATE|INTO)\\b\\s+(${TABLE_NAME_PART})(?:\\s+(?:AS\\s+)?(${IDENT_PART}))?`,
    'gi',
  );

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(cleaned)) !== null) {
    const keyword = match[1].toUpperCase();
    const rawTable = match[2];
    const rawAlias = match[3];
    const cleanAlias =
      rawAlias && !CLAUSE_KEYWORDS.has(stripIdentifierQuotes(rawAlias).toUpperCase())
        ? rawAlias
        : undefined;

    addRef(rawTable, cleanAlias);

    // Handle comma-separated tables after FROM: FROM a t1, b AS t2 WHERE ...
    if (keyword === 'FROM') {
      let restIdx =
        match.index +
        match[0].length -
        (rawAlias && !cleanAlias ? rawAlias.length : 0);
      while (restIdx < cleaned.length) {
        const afterMatch = cleaned.slice(restIdx);
        const commaMatch = afterMatch.match(
          new RegExp(
            `^\\s*,\\s*(${TABLE_NAME_PART})(?:\\s+(?:AS\\s+)?(${IDENT_PART}))?`,
            'i',
          ),
        );
        if (!commaMatch) break;
        const nextWordMatch = commaMatch[1].trim().toUpperCase();
        if (COMMA_STOP_KEYWORDS.has(nextWordMatch)) break;
        const commaAliasRaw = commaMatch[2];
        const commaAlias =
          commaAliasRaw && !CLAUSE_KEYWORDS.has(stripIdentifierQuotes(commaAliasRaw).toUpperCase())
            ? commaAliasRaw
            : undefined;
        addRef(commaMatch[1], commaAlias);
        restIdx +=
          commaMatch[0].length -
          (commaAliasRaw && !commaAlias ? commaAliasRaw.length : 0);
      }
    }
  }

  return refs;
}

export function extractAllDocumentTableRefs(docText: string): StatementTableRef[] {
  const cleaned = maskStringsAndComments(docText);
  const segments = cleaned.split(';');
  const refs: StatementTableRef[] = [];
  const seen = new Set<string>();
  let offset = 0;

  for (const seg of segments) {
    const segRefs = extractStatementTableRefs(docText, offset + seg.length);
    for (const r of segRefs) {
      const key = `${r.table.toLowerCase()}::${r.alias?.toLowerCase() ?? ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(r);
      }
    }
    offset += seg.length + 1;
  }

  return refs;
}

export function resolveSchemaTableKey(
  rawTable: string,
  availableKeys: string[],
): string | null {
  const normalized = stripIdentifierQuotes(rawTable);
  if (!normalized) return null;

  if (availableKeys.includes(normalized)) return normalized;

  const lower = normalized.toLowerCase();
  const ciExact = availableKeys.find((k) => k.toLowerCase() === lower);
  if (ciExact) return ciExact;

  const shortName = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : lower;
  const suffixMatches = availableKeys.filter((k) => {
    const kl = k.toLowerCase();
    const kShort = kl.includes('.') ? kl.slice(kl.lastIndexOf('.') + 1) : kl;
    return kShort === shortName;
  });

  if (suffixMatches.length === 1) return suffixMatches[0];
  return suffixMatches[0] ?? null;
}

type MajorClause =
  | 'NONE'
  | 'SELECT'
  | 'FROM'
  | 'JOIN'
  | 'WHERE'
  | 'GROUP BY'
  | 'HAVING'
  | 'ORDER BY'
  | 'LIMIT'
  | 'OFFSET'
  | 'ON'
  | 'USING'
  | 'INSERT INTO'
  | 'VALUES'
  | 'UPDATE'
  | 'SET'
  | 'DELETE FROM'
  | 'CREATE TABLE'
  | 'ALTER TABLE'
  | 'WITH'
  | 'RETURNING';

function findLastMajorClause(sqlBeforeWord: string): {
  clause: MajorClause;
  clauseTail: string;
} {
  // Mask content inside parentheses at depth > 0? Not completely, because we also want subqueries!
  // Better: find the innermost unclosed '(' slice so subquery clauses (SELECT/FROM/WHERE) take precedence.
  let unclosedStart = 0;
  let depth = 0;
  const openStack: number[] = [];
  for (let i = 0; i < sqlBeforeWord.length; i += 1) {
    const ch = sqlBeforeWord[i];
    if (ch === '(') {
      depth += 1;
      openStack.push(i);
    } else if (ch === ')' && depth > 0) {
      depth -= 1;
      openStack.pop();
    }
  }
  if (openStack.length > 0) {
    unclosedStart = openStack[openStack.length - 1] + 1;
  }

  const scopeSql = sqlBeforeWord.slice(unclosedStart);
  const clauseRegex =
    /\b(GROUP\s+BY|ORDER\s+BY|INSERT\s+INTO|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|SELECT|FROM|JOIN|WHERE|HAVING|LIMIT|OFFSET|ON|USING|VALUES|UPDATE|SET|WITH|RETURNING)\b/gi;

  let lastClause: MajorClause = 'NONE';
  let lastAfterIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = clauseRegex.exec(scopeSql)) !== null) {
    const norm = m[1].toUpperCase().replace(/\s+/g, ' ') as MajorClause;
    lastClause = norm;
    lastAfterIndex = m.index + m[0].length;
  }

  return {
    clause: lastClause,
    clauseTail: scopeSql.slice(lastAfterIndex),
  };
}

function addOption(
  bag: Map<string, Completion>,
  opt: Completion,
): void {
  const key = `${opt.type ?? 'text'}::${opt.label.toLowerCase()}`;
  const existing = bag.get(key);
  if (!existing || (opt.boost ?? 0) > (existing.boost ?? 0)) {
    bag.set(key, opt);
  }
}

function addKeywords(bag: Map<string, Completion>, labels: string[], boost: number, detail?: string): void {
  for (const label of labels) {
    addOption(bag, {
      label,
      type: 'keyword',
      detail,
      boost,
    });
  }
}

function addFunctions(bag: Map<string, Completion>, boost: number): void {
  for (const fn of SQL_FUNCTIONS) {
    addOption(bag, {
      label: fn.name,
      type: 'function',
      detail: fn.detail,
      boost,
    });
  }
}

function addTablesAndViews(
  bag: Map<string, Completion>,
  tables: SqlTableSummary[],
  boost: number,
): void {
  for (const t of tables) {
    const kindLabel = t.kind === 'view' ? 'VIEW' : 'TABLE';
    addOption(bag, {
      label: t.name,
      type: 'class',
      detail: t.comment ? `${kindLabel} · ${t.comment}` : kindLabel,
      info: t.comment || undefined,
      boost,
    });
  }
}

function addDatabases(
  bag: Map<string, Completion>,
  databases: string[],
  boost: number,
): void {
  for (const db of databases) {
    addOption(bag, {
      label: db,
      type: 'namespace',
      detail: 'DATABASE',
      boost,
    });
  }
}

function addReferencedColumns(
  bag: Map<string, Completion>,
  refs: StatementTableRef[],
  tableColumns: Record<string, TableColumnInfo[]>,
  boost: number,
): boolean {
  const availableKeys = Object.keys(tableColumns);
  let added = false;
  for (const ref of refs) {
    const resolvedKey = resolveSchemaTableKey(ref.table, availableKeys);
    if (!resolvedKey) continue;
    const cols = tableColumns[resolvedKey] ?? [];
    for (const col of cols) {
      added = true;
      addOption(bag, {
        label: col.name,
        type: 'property',
        detail: col.dataType ? `${resolvedKey} · ${col.dataType}` : resolvedKey,
        info: col.comment || undefined,
        boost,
      });
    }
  }
  return added;
}

function addReferencedAliasesAndTables(
  bag: Map<string, Completion>,
  refs: StatementTableRef[],
  boost: number,
): void {
  for (const ref of refs) {
    const label = ref.alias || ref.table;
    addOption(bag, {
      label,
      type: 'variable',
      detail: ref.alias ? `别名 · ${ref.table}` : '已引用表',
      boost,
    });
  }
}

function addColumnsForTableName(
  bag: Map<string, Completion>,
  tableName: string,
  tableColumns: Record<string, TableColumnInfo[]>,
  boost: number,
): boolean {
  const availableKeys = Object.keys(tableColumns);
  const resolved = resolveSchemaTableKey(tableName, availableKeys);
  if (!resolved) return false;
  const cols = tableColumns[resolved] ?? [];
  if (cols.length === 0) return false;
  for (const col of cols) {
    addOption(bag, {
      label: col.name,
      type: 'property',
      detail: col.dataType ? `${resolved} · ${col.dataType}` : resolved,
      info: col.comment || undefined,
      boost,
    });
  }
  return true;
}

export function createContextualSqlCompletionSource(
  getData: () => SqlCompletionData,
): CompletionSource {
  return (context: CompletionContext) => {
    const docText = context.state.doc.toString();
    if (isInsideStringOrComment(docText, context.pos)) {
      return null;
    }

    const data = getData();
    const activeDb = data.currentDatabase || data.databases[0];
    const currentDbTables =
      (activeDb && data.tablesByDb[activeDb]) ||
      Object.values(data.tablesByDb)[0] ||
      [];
    const availableColKeys = Object.keys(data.tableColumns);

    const [stmtStart] = getCurrentStatementRange(docText, context.pos);
    const stmtPrefix = maskStringsAndComments(docText.slice(stmtStart, context.pos));

    // Case A: Dot-qualified completion (`alias.`, `table.`, or `database.`)
    const qualifiedMatch = context.matchBefore(
      /(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[\w$]+)\s*\.\s*[\w$]*$/,
    );
    if (qualifiedMatch) {
      const dotIdx = qualifiedMatch.text.lastIndexOf('.');
      const rawPrefix = stripIdentifierQuotes(qualifiedMatch.text.slice(0, dotIdx));
      const partialWordStart = qualifiedMatch.from + dotIdx + 1;
      const wsAfterDot = qualifiedMatch.text.slice(dotIdx + 1).match(/^\s*/)?.[0].length ?? 0;
      const from = partialWordStart + wsAfterDot;

      const bag = new Map<string, Completion>();

      // 1) Alias or table referenced in current statement
      const refs = extractStatementTableRefs(docText, context.pos);
      const matchedRef = refs.find(
        (r) =>
          (r.alias && r.alias.toLowerCase() === rawPrefix.toLowerCase()) ||
          r.table.toLowerCase() === rawPrefix.toLowerCase() ||
          r.table.toLowerCase().endsWith(`.${rawPrefix.toLowerCase()}`),
      );
      if (matchedRef) {
        addColumnsForTableName(bag, matchedRef.table, data.tableColumns, 98);
      }

      // 2) Direct table name in loaded tableColumns
      if (bag.size === 0 && availableColKeys.length > 0) {
        addColumnsForTableName(bag, rawPrefix, data.tableColumns, 96);
      }

      // 3) Database / schema prefix -> suggest tables & views inside that database
      const matchedDb = data.databases.find(
        (db) => db.toLowerCase() === rawPrefix.toLowerCase(),
      );
      if (matchedDb) {
        const dbTables = data.tablesByDb[matchedDb] ?? [];
        addTablesAndViews(bag, dbTables, 95);
      }

      if (bag.size === 0) return null;
      return {
        from,
        validFor: /^[\w$]*$/,
        options: Array.from(bag.values()),
      };
    }

    // Case B: Word / context-aware clause completion
    const word = context.matchBefore(/[\w$]+/);
    if (!word && !context.explicit) return null;
    const from = word ? word.from : context.pos;

    const beforeWord = stmtPrefix.slice(0, Math.max(0, from - stmtStart)).trimEnd();
    if (/\.\s*$/.test(beforeWord)) return null;

    // Right after AS alias keyword, do not intrude unless user explicitly pressed Ctrl+Space
    if (/\bAS$/i.test(beforeWord) && !context.explicit) {
      return null;
    }

    const bag = new Map<string, Completion>();
    const refs = extractStatementTableRefs(docText, context.pos);
    const { clause, clauseTail } = findLastMajorClause(beforeWord);
    const trimmedTail = clauseTail.trim();

    // 1. Statement Start (or opening of UNION / subquery / CTE)
    if (
      beforeWord === '' ||
      /\($/.test(beforeWord) ||
      /\b(?:UNION(?:\s+ALL)?|INTERSECT|EXCEPT)\s*$/i.test(beforeWord)
    ) {
      const starters = [
        'SELECT',
        'INSERT INTO',
        'UPDATE',
        'DELETE FROM',
        'WITH',
        'CREATE TABLE',
        'ALTER TABLE',
        'DROP TABLE',
        'TRUNCATE TABLE',
        'DESCRIBE',
        'EXPLAIN',
        'USE',
        'BEGIN',
        'COMMIT',
        'ROLLBACK',
      ];
      if (data.driver === 'mysql') {
        starters.push('SHOW TABLES', 'SHOW DATABASES', 'SHOW CREATE TABLE');
      } else if (data.driver === 'sqlite') {
        starters.push('PRAGMA');
      } else if (data.driver === 'oracle') {
        starters.push('FETCH FIRST', 'OFFSET', 'FROM DUAL', 'COMMENT ON COLUMN', 'MERGE INTO');
      }
      addKeywords(bag, starters, 95);
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 2. Database-Expecting Context
    if (
      /\b(?:USE|DROP\s+DATABASE(?:\s+IF\s+EXISTS)?|CREATE\s+DATABASE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+DATABASE|SHOW\s+TABLES\s+(?:FROM|IN))$/i.test(
        beforeWord,
      )
    ) {
      addDatabases(bag, data.databases, 98);
      if (bag.size === 0) return null;
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 3. INSERT INTO table (col1, col2, ...) column-list context
    const insertColMatch = beforeWord.match(
      new RegExp(`\\bINSERT\\s+INTO\\s+(${TABLE_NAME_PART})\\s*\\([^)]*$`, 'i'),
    );
    if (insertColMatch) {
      addColumnsForTableName(
        bag,
        insertColMatch[1].replace(/\s*\.\s*/g, '.'),
        data.tableColumns,
        98,
      );
      if (bag.size === 0) return null;
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 4. Table-Expecting Context (FROM / JOIN / INTO / UPDATE / DDL / SHOW)
    const isCommaTableList =
      (clause === 'FROM' || clause === 'JOIN') && trimmedTail.endsWith(',');
    if (
      isCommaTableList ||
      /\b(?:FROM|JOIN|INTO|UPDATE|TRUNCATE(?:\s+TABLE)?|DESCRIBE|DESC|ALTER\s+TABLE|DROP\s+(?:TABLE|VIEW)(?:\s+IF\s+EXISTS)?|SHOW\s+(?:COLUMNS|INDEX|CREATE\s+TABLE)(?:\s+(?:FROM|IN))?)$/i.test(
        beforeWord,
      )
    ) {
      addTablesAndViews(bag, currentDbTables, 98);
      addDatabases(bag, data.databases, 60);
      if (bag.size === 0) return null;
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 5. DDL Data Type & Constraint Context (CREATE TABLE ... ( or ALTER TABLE ... ADD/MODIFY/CHANGE)
    const inCreateTableParens =
      clause === 'CREATE TABLE' && /\([^)]*$/.test(trimmedTail);
    const inAlterColumnSpec =
      clause === 'ALTER TABLE' &&
      /\b(?:ADD|MODIFY|CHANGE)(?:\s+COLUMN)?\s+[\w$`"\[\]]+$/i.test(trimmedTail);
    if (inCreateTableParens || inAlterColumnSpec) {
      const parenContent = inCreateTableParens
        ? trimmedTail.slice(trimmedTail.lastIndexOf('(') + 1).trim()
        : trimmedTail;
      const lastItem = parenContent.split(',').pop()?.trim() ?? '';
      const hasTypeAlready =
        /\b(?:INT|BIGINT|SMALLINT|TINYINT|DECIMAL|NUMERIC|FLOAT|DOUBLE|VARCHAR|CHAR|TEXT|LONGTEXT|BOOLEAN|DATE|TIME|DATETIME|TIMESTAMP|JSON|JSONB|UUID|BLOB|BYTEA)\b/i.test(
          lastItem,
        ) || inAlterColumnSpec;

      if (!hasTypeAlready && lastItem !== '') {
        for (const dt of SQL_DATA_TYPES) {
          addOption(bag, { label: dt, type: 'type', detail: 'DATA TYPE', boost: 95 });
        }
        addKeywords(bag, DDL_COLUMN_CONSTRAINTS, 70);
      } else {
        addKeywords(bag, DDL_COLUMN_CONSTRAINTS, 95);
        for (const dt of SQL_DATA_TYPES) {
          addOption(bag, { label: dt, type: 'type', detail: 'DATA TYPE', boost: 65 });
        }
      }
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 6. Right after table name (+ optional alias) inside FROM / JOIN
    if ((clause === 'FROM' || clause === 'JOIN') && trimmedTail !== '' && !trimmedTail.endsWith(',')) {
      const nextClauses =
        clause === 'JOIN'
          ? [
              'ON',
              'USING',
              'WHERE',
              'LEFT JOIN',
              'INNER JOIN',
              'RIGHT JOIN',
              'JOIN',
              'CROSS JOIN',
              'GROUP BY',
              'ORDER BY',
              'HAVING',
              'LIMIT',
              'UNION',
              'UNION ALL',
              'AS',
            ]
          : [
              'WHERE',
              'LEFT JOIN',
              'INNER JOIN',
              'RIGHT JOIN',
              'JOIN',
              'CROSS JOIN',
              'GROUP BY',
              'ORDER BY',
              'HAVING',
              'LIMIT',
              'OFFSET',
              'UNION',
              'UNION ALL',
              'FOR UPDATE',
              'AS',
            ];
      addKeywords(bag, nextClauses, 95);
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 7. After UPDATE tbl (expecting SET) or INSERT INTO tbl (...) (expecting VALUES/SELECT)
    if (clause === 'UPDATE' && trimmedTail !== '') {
      addKeywords(bag, ['SET', 'WHERE', 'JOIN', 'LEFT JOIN', 'INNER JOIN', 'AS'], 95);
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }
    if (clause === 'INSERT INTO' && trimmedTail !== '') {
      addKeywords(bag, ['VALUES', 'SELECT', 'ON DUPLICATE KEY UPDATE', 'ON CONFLICT'], 95);
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 8. ORDER BY / GROUP BY Context
    if (clause === 'ORDER BY' || clause === 'GROUP BY') {
      const expectingOrderModifier =
        clause === 'ORDER BY' &&
        trimmedTail !== '' &&
        !trimmedTail.endsWith(',') &&
        !/\b(?:ASC|DESC|NULLS\s+FIRST|NULLS\s+LAST)$/i.test(trimmedTail);

      if (expectingOrderModifier) {
        addKeywords(bag, ['ASC', 'DESC', 'LIMIT', 'OFFSET'], 95);
        addKeywords(bag, ['NULLS FIRST', 'NULLS LAST'], 75);
        addReferencedColumns(bag, refs, data.tableColumns, 55);
      } else {
        addReferencedColumns(bag, refs, data.tableColumns, 95);
        addReferencedAliasesAndTables(bag, refs, 75);
        addKeywords(
          bag,
          clause === 'GROUP BY'
            ? ['HAVING', 'ORDER BY', 'LIMIT', 'OFFSET']
            : ['LIMIT', 'OFFSET', 'ASC', 'DESC'],
          60,
        );
      }
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 9. WHERE / HAVING / ON Context
    if (clause === 'WHERE' || clause === 'HAVING' || clause === 'ON') {
      const expectingOperatorOrNext =
        trimmedTail !== '' &&
        !/\b(?:AND|OR|NOT|IN|LIKE|ILIKE|BETWEEN|IS|CASE|WHEN|THEN|ELSE)$/i.test(trimmedTail) &&
        !/[(=<>!+\-*/,]$/.test(trimmedTail);

      if (expectingOperatorOrNext) {
        addKeywords(
          bag,
          [
            'AND',
            'OR',
            'LIKE',
            'NOT LIKE',
            'IN',
            'NOT IN',
            'IS NULL',
            'IS NOT NULL',
            'BETWEEN',
            'ORDER BY',
            'GROUP BY',
            'LIMIT',
            'HAVING',
          ],
          94,
        );
        addReferencedColumns(bag, refs, data.tableColumns, 55);
      } else {
        addReferencedColumns(bag, refs, data.tableColumns, 95);
        addReferencedAliasesAndTables(bag, refs, 80);
        addFunctions(bag, 65);
        addKeywords(bag, ['NOT', 'EXISTS', 'NULL', 'TRUE', 'FALSE', 'CASE', 'WHEN'], 60);
      }
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 10. UPDATE ... SET Context
    if (clause === 'SET') {
      const lastAssignSegment = trimmedTail.split(',').pop() ?? '';
      const afterEquals = lastAssignSegment.includes('=');
      if (afterEquals) {
        addReferencedColumns(bag, refs, data.tableColumns, 85);
        addFunctions(bag, 70);
        addKeywords(bag, ['NULL', 'DEFAULT', 'TRUE', 'FALSE', 'WHERE'], 68);
      } else {
        addReferencedColumns(bag, refs, data.tableColumns, 98);
        addKeywords(bag, ['WHERE'], 60);
      }
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 11. LIMIT / OFFSET Context
    if (clause === 'LIMIT' || clause === 'OFFSET') {
      addKeywords(
        bag,
        clause === 'LIMIT' ? ['OFFSET', 'UNION', 'FOR UPDATE'] : ['UNION', 'FOR UPDATE'],
        85,
      );
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 12. SELECT Projection List Context
    if (clause === 'SELECT') {
      addReferencedColumns(bag, refs, data.tableColumns, 95);
      addReferencedAliasesAndTables(bag, refs, 82);
      addFunctions(bag, 72);
      addKeywords(
        bag,
        ['FROM', 'AS', 'DISTINCT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'NULL', 'TRUE', 'FALSE', 'OVER', 'PARTITION BY'],
        65,
      );
      return { from, validFor: /^[\w$]*$/, options: Array.from(bag.values()) };
    }

    // 13. Fallback
    addReferencedColumns(bag, refs, data.tableColumns, 88);
    addTablesAndViews(bag, currentDbTables, 80);
    addKeywords(
      bag,
      [
        'SELECT',
        'FROM',
        'WHERE',
        'JOIN',
        'LEFT JOIN',
        'INNER JOIN',
        'ON',
        'GROUP BY',
        'ORDER BY',
        'HAVING',
        'LIMIT',
        'OFFSET',
        'AS',
        'AND',
        'OR',
        'NOT',
        'IN',
        'LIKE',
        'IS NULL',
        'IS NOT NULL',
        'BETWEEN',
        'DISTINCT',
        'UNION',
        'VALUES',
        'SET',
      ],
      60,
    );
    addFunctions(bag, 50);

    if (bag.size === 0) return null;
    return {
      from,
      validFor: /^[\w$]*$/,
      options: Array.from(bag.values()),
    };
  };
}
