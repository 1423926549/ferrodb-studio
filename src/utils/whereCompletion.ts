import type { DbDriver } from '../types/ferro';

export interface WhereColumnMeta {
  name: string;
  dataType?: string;
  isPrimaryKey?: boolean;
  comment?: string | null;
}

export type WhereCompletionKind = 'pk' | 'column' | 'operator' | 'keyword';
export type ColumnTypeCategory = 'string' | 'date' | 'numeric' | 'boolean' | 'other';

export interface WhereCompletionItem {
  id: string;
  kind: WhereCompletionKind;
  label: string;
  insertText: string;
  cursorOffset?: number;
  detail?: string;
  comment?: string;
  keepOpenAfterAccept?: boolean;
}

export interface WhereCompletionResult {
  replaceFrom: number;
  replaceTo: number;
  query: string;
  context: 'column' | 'operator' | 'logical' | 'value';
  items: WhereCompletionItem[];
  autoSelectFirst: boolean;
}

const SQL_RESERVED_WORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'ORDER',
  'GROUP',
  'BY',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'JOIN',
  'ON',
  'AND',
  'OR',
  'NOT',
  'NULL',
  'TRUE',
  'FALSE',
  'IN',
  'IS',
  'LIKE',
  'ILIKE',
  'BETWEEN',
  'AS',
  'TABLE',
  'INDEX',
  'KEY',
  'VALUES',
  'SET',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'DROP',
  'ALTER',
  'DESC',
  'ASC',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'USER',
  'CHECK',
  'DEFAULT',
  'PRIMARY',
  'FOREIGN',
  'UNIQUE',
]);

interface OperatorTemplate {
  id: string;
  label: string;
  insertText: string;
  cursorOffset?: number;
  detail: string;
  pgOnly?: boolean;
}

const COLUMN_OPERATORS: OperatorTemplate[] = [
  { id: 'op:eq', label: '= ', insertText: '= ', detail: '等于' },
  { id: 'op:ne', label: '!= ', insertText: '!= ', detail: '不等于' },
  { id: 'op:lg', label: '<> ', insertText: '<> ', detail: '不等于' },
  { id: 'op:gt', label: '> ', insertText: '> ', detail: '大于' },
  { id: 'op:gte', label: '>= ', insertText: '>= ', detail: '大于等于' },
  { id: 'op:lt', label: '< ', insertText: '< ', detail: '小于' },
  { id: 'op:lte', label: '<= ', insertText: '<= ', detail: '小于等于' },
  {
    id: 'op:like',
    label: "LIKE '%%'",
    insertText: "LIKE '%%'",
    cursorOffset: 7,
    detail: '模糊匹配',
  },
  {
    id: 'op:not_like',
    label: "NOT LIKE '%%'",
    insertText: "NOT LIKE '%%'",
    cursorOffset: 11,
    detail: '不匹配',
  },
  {
    id: 'op:ilike',
    label: "ILIKE '%%'",
    insertText: "ILIKE '%%'",
    cursorOffset: 8,
    detail: '忽略大小写模糊',
    pgOnly: true,
  },
  { id: 'op:in', label: 'IN ()', insertText: 'IN ()', cursorOffset: 4, detail: '在集合中' },
  {
    id: 'op:not_in',
    label: 'NOT IN ()',
    insertText: 'NOT IN ()',
    cursorOffset: 8,
    detail: '不在集合中',
  },
  { id: 'op:is_null', label: 'IS NULL', insertText: 'IS NULL', detail: '为空' },
  { id: 'op:is_not_null', label: 'IS NOT NULL', insertText: 'IS NOT NULL', detail: '非空' },
  {
    id: 'op:between',
    label: 'BETWEEN  AND ',
    insertText: 'BETWEEN  AND ',
    cursorOffset: 8,
    detail: '范围区间',
  },
];

const STRING_OPERATORS: OperatorTemplate[] = [
  { id: 'op:str:eq', label: "= ''", insertText: "= ''", cursorOffset: 3, detail: '等于文本' },
  { id: 'op:str:ne', label: "!= ''", insertText: "!= ''", cursorOffset: 4, detail: '不等于文本' },
  {
    id: 'op:like',
    label: "LIKE '%%'",
    insertText: "LIKE '%%'",
    cursorOffset: 7,
    detail: '模糊匹配',
  },
  {
    id: 'op:ilike',
    label: "ILIKE '%%'",
    insertText: "ILIKE '%%'",
    cursorOffset: 8,
    detail: '忽略大小写模糊',
    pgOnly: true,
  },
  {
    id: 'op:str:in',
    label: "IN ('')",
    insertText: "IN ('')",
    cursorOffset: 5,
    detail: '在集合中',
  },
  {
    id: 'op:not_like',
    label: "NOT LIKE '%%'",
    insertText: "NOT LIKE '%%'",
    cursorOffset: 11,
    detail: '不匹配',
  },
  {
    id: 'op:str:not_in',
    label: "NOT IN ('')",
    insertText: "NOT IN ('')",
    cursorOffset: 9,
    detail: '不在集合中',
  },
  { id: 'op:is_null', label: 'IS NULL', insertText: 'IS NULL', detail: '为空' },
  { id: 'op:is_not_null', label: 'IS NOT NULL', insertText: 'IS NOT NULL', detail: '非空' },
  { id: 'op:eq', label: '= ', insertText: '= ', detail: '等于 (手输)' },
  { id: 'op:ne', label: '!= ', insertText: '!= ', detail: '不等于 (手输)' },
  { id: 'op:in', label: 'IN ()', insertText: 'IN ()', cursorOffset: 4, detail: '在集合中 (无引号)' },
];

const DATE_OPERATORS: OperatorTemplate[] = [
  { id: 'op:date:gte', label: ">= ''", insertText: ">= ''", cursorOffset: 4, detail: '晚于等于' },
  { id: 'op:date:lte', label: "<= ''", insertText: "<= ''", cursorOffset: 4, detail: '早于等于' },
  {
    id: 'op:date:between',
    label: "BETWEEN '' AND ''",
    insertText: "BETWEEN '' AND ''",
    cursorOffset: 9,
    detail: '日期区间',
  },
  { id: 'op:date:eq', label: "= ''", insertText: "= ''", cursorOffset: 3, detail: '等于日期' },
  { id: 'op:date:gt', label: "> ''", insertText: "> ''", cursorOffset: 3, detail: '晚于' },
  { id: 'op:date:lt', label: "< ''", insertText: "< ''", cursorOffset: 3, detail: '早于' },
  { id: 'op:is_null', label: 'IS NULL', insertText: 'IS NULL', detail: '为空' },
  { id: 'op:is_not_null', label: 'IS NOT NULL', insertText: 'IS NOT NULL', detail: '非空' },
];

const NUMERIC_OPERATORS: OperatorTemplate[] = [
  { id: 'op:eq', label: '= ', insertText: '= ', detail: '等于' },
  { id: 'op:ne', label: '!= ', insertText: '!= ', detail: '不等于' },
  { id: 'op:gt', label: '> ', insertText: '> ', detail: '大于' },
  { id: 'op:gte', label: '>= ', insertText: '>= ', detail: '大于等于' },
  { id: 'op:lt', label: '< ', insertText: '< ', detail: '小于' },
  { id: 'op:lte', label: '<= ', insertText: '<= ', detail: '小于等于' },
  {
    id: 'op:between',
    label: 'BETWEEN  AND ',
    insertText: 'BETWEEN  AND ',
    cursorOffset: 8,
    detail: '范围区间',
  },
  { id: 'op:in', label: 'IN ()', insertText: 'IN ()', cursorOffset: 4, detail: '在集合中' },
  {
    id: 'op:not_in',
    label: 'NOT IN ()',
    insertText: 'NOT IN ()',
    cursorOffset: 8,
    detail: '不在集合中',
  },
  { id: 'op:is_null', label: 'IS NULL', insertText: 'IS NULL', detail: '为空' },
  { id: 'op:is_not_null', label: 'IS NOT NULL', insertText: 'IS NOT NULL', detail: '非空' },
];

const AFTER_NOT_OPERATORS: OperatorTemplate[] = [
  { id: 'op:not:in', label: 'IN ()', insertText: 'IN ()', cursorOffset: 4, detail: '不在集合中' },
  {
    id: 'op:not:like',
    label: "LIKE '%%'",
    insertText: "LIKE '%%'",
    cursorOffset: 7,
    detail: '不匹配',
  },
  {
    id: 'op:not:ilike',
    label: "ILIKE '%%'",
    insertText: "ILIKE '%%'",
    cursorOffset: 8,
    detail: '忽略大小写不匹配',
    pgOnly: true,
  },
  {
    id: 'op:not:between',
    label: 'BETWEEN  AND ',
    insertText: 'BETWEEN  AND ',
    cursorOffset: 8,
    detail: '不在范围内',
  },
  { id: 'op:not:null', label: 'NULL', insertText: 'NULL', detail: '非空' },
];

export function classifyColumnType(dataType?: string): ColumnTypeCategory {
  if (!dataType) return 'other';
  const normalized = dataType.toUpperCase().replace(/\(.*?\)/g, ' ').trim();
  if (!normalized) return 'other';

  if (/\b(?:BOOLEAN|BOOL)\b/.test(normalized)) {
    return 'boolean';
  }
  if (/\b(?:DATETIME|TIMESTAMP|DATE|TIME|YEAR)\b/.test(normalized)) {
    return 'date';
  }
  if (
    /\b(?:TINYINT|SMALLINT|MEDIUMINT|BIGINT|INT\d*|INTEGER|DECIMAL|NUMERIC|FLOAT\d*|DOUBLE|REAL|NUMBER|MONEY|SERIAL|BIGSERIAL|SMALLSERIAL|BIT)\b/.test(
      normalized,
    )
  ) {
    return 'numeric';
  }
  if (
    /\b(?:NVARCHAR|VARCHAR|NCHAR|CHAR|MEDIUMTEXT|LONGTEXT|TINYTEXT|TEXT|CLOB|STRING|JSONB|JSON|UUID|ENUM|SET)\b/.test(
      normalized,
    )
  ) {
    return 'string';
  }
  return 'other';
}

function getOperatorTemplatesForColumn(
  column: WhereColumnMeta,
  driver: DbDriver,
): OperatorTemplate[] {
  const category = classifyColumnType(column.dataType);
  switch (category) {
    case 'string':
      return STRING_OPERATORS;
    case 'date':
      return DATE_OPERATORS;
    case 'numeric':
      return NUMERIC_OPERATORS;
    case 'boolean':
      return [
        ...(driver === 'postgres'
          ? [
              { id: 'op:bool:true', label: '= TRUE', insertText: '= TRUE', detail: '为真' },
              { id: 'op:bool:false', label: '= FALSE', insertText: '= FALSE', detail: '为假' },
            ]
          : [
              { id: 'op:bool:1', label: '= 1', insertText: '= 1', detail: '为真' },
              { id: 'op:bool:0', label: '= 0', insertText: '= 0', detail: '为假' },
            ]),
        { id: 'op:is_null', label: 'IS NULL', insertText: 'IS NULL', detail: '为空' },
        { id: 'op:is_not_null', label: 'IS NOT NULL', insertText: 'IS NOT NULL', detail: '非空' },
      ];
    default:
      return COLUMN_OPERATORS;
  }
}

export function formatWhereColumnIdent(
  driver: DbDriver,
  colName: string,
  forceQuote = false,
): string {
  const needsQuote =
    forceQuote ||
    !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(colName) ||
    SQL_RESERVED_WORDS.has(colName.toUpperCase()) ||
    (driver === 'postgres' && /[A-Z]/.test(colName)) ||
    (driver === 'oracle' && /[a-z]/.test(colName));

  if (!needsQuote) {
    return colName;
  }
  if (driver === 'mysql') {
    return `\`${colName.replace(/`/g, '``')}\``;
  }
  if (driver === 'mssql') {
    return `[${colName.replace(/]/g, ']]')}]`;
  }
  return `"${colName.replace(/"/g, '""')}"`;
}

export function buildCellWhereCondition(
  driver: DbDriver,
  colName: string,
  val: unknown,
  negate = false,
): string {
  const ident = formatWhereColumnIdent(driver, colName);
  if (val === null || val === undefined) {
    return `${ident} ${negate ? 'IS NOT NULL' : 'IS NULL'}`;
  }

  let literal: string;
  if (typeof val === 'boolean') {
    literal = driver === 'postgres' ? (val ? 'TRUE' : 'FALSE') : val ? '1' : '0';
  } else if (typeof val === 'number') {
    literal = String(val);
  } else if (typeof val === 'object') {
    literal = `'${JSON.stringify(val).replace(/'/g, "''")}'`;
  } else {
    const escaped = String(val).replace(/'/g, "''");
    literal = driver === 'mssql' ? `N'${escaped}'` : `'${escaped}'`;
  }

  return `${ident} ${negate ? '!=' : '='} ${literal}`;
}

interface ScanState {
  inSingleQuote: boolean;
  openIdentQuote: { char: '`' | '"' | '['; start: number } | null;
}

function scanQuoteState(text: string): ScanState {
  let inSingleQuote = false;
  let openIdentQuote: { char: '`' | '"' | '['; start: number } | null = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inSingleQuote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === "'" && next === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }

    if (openIdentQuote) {
      if (openIdentQuote.char === '`' && ch === '`') {
        if (next === '`') {
          i += 1;
        } else {
          openIdentQuote = null;
        }
      } else if (openIdentQuote.char === '"' && ch === '"') {
        if (next === '"') {
          i += 1;
        } else {
          openIdentQuote = null;
        }
      } else if (openIdentQuote.char === '[' && ch === ']') {
        if (next === ']') {
          i += 1;
        } else {
          openIdentQuote = null;
        }
      }
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === '`' || ch === '"' || ch === '[') {
      openIdentQuote = { char: ch, start: i };
    }
  }

  return { inSingleQuote, openIdentQuote };
}

function stripTrailingColumnRef(
  text: string,
  columns: WhereColumnMeta[],
): { prefixBeforeCol: string; column: WhereColumnMeta } | null {
  const trimmed = text.trimEnd();
  if (!trimmed || columns.length === 0) return null;

  let rawToken = '';
  let unquoted = '';
  let startIdx = trimmed.length;

  const backtickMatch = trimmed.match(/`((?:[^`]|``)+)`$/);
  const doubleMatch = trimmed.match(/"((?:[^"]|"")+)"$/);
  const bracketMatch = trimmed.match(/\[((?:[^\]]|]])+)\]$/);
  const wordMatch = trimmed.match(/([A-Za-z_][A-Za-z0-9_$]*)$/);

  if (backtickMatch) {
    rawToken = backtickMatch[0];
    unquoted = backtickMatch[1].replace(/``/g, '`');
    startIdx = trimmed.length - rawToken.length;
  } else if (doubleMatch) {
    rawToken = doubleMatch[0];
    unquoted = doubleMatch[1].replace(/""/g, '"');
    startIdx = trimmed.length - rawToken.length;
  } else if (bracketMatch) {
    rawToken = bracketMatch[0];
    unquoted = bracketMatch[1].replace(/]]/g, ']');
    startIdx = trimmed.length - rawToken.length;
  } else if (wordMatch) {
    rawToken = wordMatch[1];
    unquoted = rawToken;
    startIdx = trimmed.length - rawToken.length;
    if (SQL_RESERVED_WORDS.has(unquoted.toUpperCase())) {
      return null;
    }
  } else {
    return null;
  }

  const charBefore = startIdx > 0 ? trimmed[startIdx - 1] : '';
  if (charBefore && !/[\s(,]/.test(charBefore)) {
    return null;
  }

  const matchedCol = columns.find((c) => c.name.toLowerCase() === unquoted.toLowerCase());
  if (!matchedCol) {
    return null;
  }

  const prefixBeforeCol = trimmed.slice(0, startIdx).trimEnd();
  return { prefixBeforeCol, column: matchedCol };
}

function isColumnStartPrefix(prefix: string): boolean {
  if (prefix === '') return true;
  if (prefix.endsWith('(') || prefix.endsWith(',')) return true;
  return /(?:^|[\s(,])(?:AND|OR|NOT|WHERE)$/i.test(prefix);
}

function isValuePositionPrefix(prefix: string): boolean {
  if (!prefix) return false;
  if (/(?:!=|<>|>=|<=|[=><+\-*/])$/.test(prefix)) return true;
  return /(?:^|[\s(,])(?:LIKE|ILIKE|BETWEEN)$/i.test(prefix);
}

function filterAndRankColumns(
  columns: WhereColumnMeta[],
  query: string,
  driver: DbDriver,
  forceQuote: boolean,
  keepOpenAfterAccept: boolean,
): WhereCompletionItem[] {
  const q = query.trim().toLowerCase();

  const toItem = (col: WhereColumnMeta): WhereCompletionItem => ({
    id: `col:${col.name}`,
    kind: col.isPrimaryKey ? 'pk' : 'column',
    label: col.name,
    insertText: `${formatWhereColumnIdent(driver, col.name, forceQuote)} `,
    detail: col.dataType || undefined,
    comment: col.comment?.trim() || undefined,
    keepOpenAfterAccept,
  });

  if (!q) {
    return columns.map(toItem);
  }

  const prefixMatches: WhereColumnMeta[] = [];
  const substringMatches: WhereColumnMeta[] = [];
  const commentMatches: WhereColumnMeta[] = [];

  for (const col of columns) {
    const nameLower = col.name.toLowerCase();
    const commentLower = (col.comment ?? '').toLowerCase();
    if (nameLower.startsWith(q)) {
      prefixMatches.push(col);
    } else if (nameLower.includes(q)) {
      substringMatches.push(col);
    } else if (commentLower && commentLower.includes(q)) {
      commentMatches.push(col);
    }
  }

  return [...prefixMatches, ...substringMatches, ...commentMatches].map(toItem);
}

function filterOperatorTemplates(
  templates: OperatorTemplate[],
  query: string,
  driver: DbDriver,
): WhereCompletionItem[] {
  const available = templates.filter((t) => !t.pgOnly || driver === 'postgres');
  const q = query.trim().toLowerCase();

  const toItem = (t: OperatorTemplate): WhereCompletionItem => ({
    id: t.id,
    kind: 'operator',
    label: t.label.trimEnd(),
    insertText: t.insertText,
    cursorOffset: t.cursorOffset,
    detail: t.detail,
    keepOpenAfterAccept: false,
  });

  if (!q) {
    return available.map(toItem);
  }

  const prefixMatches: OperatorTemplate[] = [];
  const substringMatches: OperatorTemplate[] = [];

  for (const tpl of available) {
    const labelLower = tpl.label.toLowerCase();
    const detailLower = tpl.detail.toLowerCase();
    if (labelLower.startsWith(q)) {
      prefixMatches.push(tpl);
    } else if (labelLower.includes(q) || detailLower.includes(q)) {
      substringMatches.push(tpl);
    }
  }

  return [...prefixMatches, ...substringMatches].map(toItem);
}

export function getWhereCompletions(
  input: string,
  cursorPos: number,
  columns: WhereColumnMeta[],
  driver: DbDriver,
  explicit = false,
): WhereCompletionResult | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, input.length));
  const upToCursor = input.slice(0, safeCursor);
  const scan = scanQuoteState(upToCursor);

  if (scan.inSingleQuote) {
    return null;
  }

  let replaceFrom = safeCursor;
  const replaceTo = safeCursor;
  let token = '';
  let hasOpeningQuote = false;

  if (scan.openIdentQuote) {
    hasOpeningQuote = true;
    replaceFrom = scan.openIdentQuote.start;
    token = upToCursor.slice(scan.openIdentQuote.start + 1);
  } else {
    const tokenMatch = upToCursor.match(/([A-Za-z0-9_$\u4e00-\u9fa5]+)$/);
    token = tokenMatch ? tokenMatch[1] : '';
    if (token && /^\d+$/.test(token) && !explicit) {
      return null;
    }
    replaceFrom = safeCursor - token.length;
  }

  const prefixRaw = input.slice(0, replaceFrom);
  const prefixBeforeToken = prefixRaw.trimEnd();
  const hasSpaceBeforeToken = replaceFrom > prefixBeforeToken.length;

  // 1. After `IS`
  if (
    !hasOpeningQuote &&
    /(?:^|[\s(,])IS$/i.test(prefixBeforeToken) &&
    (hasSpaceBeforeToken || token.length > 0)
  ) {
    if (!explicit && token.toLowerCase() === 'null') {
      return null;
    }
    const isItems = filterOperatorTemplates(
      [
        { id: 'op:is:null', label: 'NULL', insertText: 'NULL', detail: '为空' },
        { id: 'op:is:not_null', label: 'NOT NULL', insertText: 'NOT NULL', detail: '非空' },
      ],
      token,
      driver,
    );
    if (isItems.length === 0) return null;
    return {
      replaceFrom,
      replaceTo,
      query: token,
      context: 'operator',
      items: isItems,
      autoSelectFirst: token.length > 0,
    };
  }

  // 2. After `<column> NOT`
  if (
    !hasOpeningQuote &&
    /(?:^|[\s(,])NOT$/i.test(prefixBeforeToken) &&
    (hasSpaceBeforeToken || token.length > 0)
  ) {
    const beforeNot = prefixBeforeToken.slice(0, prefixBeforeToken.length - 3);
    const colRefBeforeNot = stripTrailingColumnRef(beforeNot, columns);
    if (colRefBeforeNot && isColumnStartPrefix(colRefBeforeNot.prefixBeforeCol)) {
      const items = filterOperatorTemplates(AFTER_NOT_OPERATORS, token, driver);
      if (items.length === 0) return null;
      return {
        replaceFrom,
        replaceTo,
        query: token,
        context: 'operator',
        items,
        autoSelectFirst: token.length > 0,
      };
    }
  }

  // 3. After a known column name -> suggest type-aware operators
  if (!hasOpeningQuote && hasSpaceBeforeToken) {
    const colRef = stripTrailingColumnRef(prefixBeforeToken, columns);
    if (colRef && isColumnStartPrefix(colRef.prefixBeforeCol)) {
      const templates = getOperatorTemplatesForColumn(colRef.column, driver);
      const opItems = filterOperatorTemplates(templates, token, driver);
      if (opItems.length === 0) return null;
      return {
        replaceFrom,
        replaceTo,
        query: token,
        context: 'operator',
        items: opItems,
        autoSelectFirst: token.length > 0,
      };
    }
  }

  // 4. After comparison / arithmetic operator -> suggest columns + constants
  if (isValuePositionPrefix(prefixBeforeToken)) {
    if (token === '' && !explicit && !hasOpeningQuote) {
      return null;
    }
    const colItems = filterAndRankColumns(columns, token, driver, hasOpeningQuote, false);
    const constantDefs: { label: string; detail: string }[] = [
      { label: 'NULL', detail: '空值常量' },
      { label: 'TRUE', detail: '布尔真' },
      { label: 'FALSE', detail: '布尔假' },
    ];
    const q = token.trim().toLowerCase();
    const constantItems: WhereCompletionItem[] = hasOpeningQuote
      ? []
      : constantDefs
          .filter(
            (c) =>
              !q || c.label.toLowerCase().startsWith(q) || c.detail.toLowerCase().includes(q),
          )
          .map((c) => ({
            id: `kw:${c.label}`,
            kind: 'keyword',
            label: c.label,
            insertText: c.label,
            detail: c.detail,
            keepOpenAfterAccept: false,
          }));

    const items = [...colItems, ...constantItems];
    if (items.length === 0) return null;

    if (
      !explicit &&
      !hasOpeningQuote &&
      items.length === 1 &&
      items[0].kind === 'keyword' &&
      items[0].label.toLowerCase() === token.toLowerCase()
    ) {
      return null;
    }

    return {
      replaceFrom,
      replaceTo,
      query: token,
      context: 'value',
      items,
      autoSelectFirst: token.length > 0 || hasOpeningQuote,
    };
  }

  // 5. Expecting a column name (empty, `(`, `,`, `AND`, `OR`, `NOT`, `WHERE`)
  if (isColumnStartPrefix(prefixBeforeToken)) {
    const colItems = filterAndRankColumns(columns, token, driver, hasOpeningQuote, true);
    if (!hasOpeningQuote && token.trim().length > 0) {
      const q = token.trim().toLowerCase();
      if ('not'.startsWith(q)) {
        colItems.push({
          id: 'kw:NOT',
          kind: 'keyword',
          label: 'NOT',
          insertText: 'NOT ',
          detail: '逻辑非',
          keepOpenAfterAccept: true,
        });
      }
    }

    if (colItems.length === 0) return null;

    const exactSingleMatch =
      !hasOpeningQuote &&
      colItems.length === 1 &&
      colItems[0].kind !== 'keyword' &&
      colItems[0].label.toLowerCase() === token.toLowerCase();

    return {
      replaceFrom,
      replaceTo,
      query: token,
      context: 'column',
      items: colItems,
      autoSelectFirst: (token.length > 0 || hasOpeningQuote) && !exactSingleMatch,
    };
  }

  // 6. Logical connector (`AND` / `OR`) after a completed predicate
  if (token === '' && !explicit) {
    return null;
  }

  const logicalDefs = [
    { id: 'kw:AND', label: 'AND', insertText: 'AND ', detail: '且' },
    { id: 'kw:OR', label: 'OR', insertText: 'OR ', detail: '或' },
  ];
  const q = token.trim().toLowerCase();
  const logicalItems: WhereCompletionItem[] = logicalDefs
    .filter(
      (item) =>
        !q || item.label.toLowerCase().startsWith(q) || item.detail.toLowerCase().includes(q),
    )
    .map((item) => ({
      id: item.id,
      kind: 'keyword',
      label: item.label,
      insertText: item.insertText,
      detail: item.detail,
      keepOpenAfterAccept: true,
    }));

  if (logicalItems.length === 0) return null;

  return {
    replaceFrom,
    replaceTo,
    query: token,
    context: 'logical',
    items: logicalItems,
    autoSelectFirst: token.length > 0,
  };
}

export function applyWhereCompletion(
  input: string,
  completion: WhereCompletionResult,
  item: WhereCompletionItem,
): { nextValue: string; nextCursor: number } {
  const before = input.slice(0, completion.replaceFrom);
  const after = input.slice(completion.replaceTo);

  if (
    item.insertText.endsWith(' ') &&
    item.cursorOffset === undefined &&
    after.startsWith(' ')
  ) {
    const trimmed = item.insertText.slice(0, -1);
    return {
      nextValue: `${before}${trimmed}${after}`,
      nextCursor: before.length + item.insertText.length,
    };
  }

  return {
    nextValue: `${before}${item.insertText}${after}`,
    nextCursor: before.length + (item.cursorOffset ?? item.insertText.length),
  };
}
