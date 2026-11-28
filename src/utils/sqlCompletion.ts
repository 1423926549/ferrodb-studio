import type { Completion, CompletionContext, CompletionSource } from '@codemirror/autocomplete';

export interface TableColumnInfo {
  name: string;
  dataType?: string;
  comment?: string | null;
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
    const cleanAlias = rawAlias && !CLAUSE_KEYWORDS.has(stripIdentifierQuotes(rawAlias).toUpperCase())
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

export function createContextualSqlCompletionSource(
  getSchemaDetails: () => Record<string, TableColumnInfo[]>,
): CompletionSource {
  return (context: CompletionContext) => {
    const schemaDetails = getSchemaDetails();
    const availableKeys = Object.keys(schemaDetails);
    if (availableKeys.length === 0) return null;

    const docText = context.state.doc.toString();
    const [stmtStart] = getCurrentStatementRange(docText, context.pos);
    const stmtPrefix = maskStringsAndComments(docText.slice(stmtStart, context.pos));

    // Case A: Qualified completion (`alias.` or `table.`)
    const qualifiedMatch = context.matchBefore(
      /(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[\w$]+)\s*\.\s*[\w$]*$/,
    );
    if (qualifiedMatch) {
      const dotIdx = qualifiedMatch.text.lastIndexOf('.');
      const rawPrefix = stripIdentifierQuotes(qualifiedMatch.text.slice(0, dotIdx));
      const partialWordStart = qualifiedMatch.from + dotIdx + 1;
      const wsAfterDot = qualifiedMatch.text.slice(dotIdx + 1).match(/^\s*/)?.[0].length ?? 0;
      const from = partialWordStart + wsAfterDot;

      // If prefix directly matches a key in schemaDetails, @codemirror/lang-sql already shows it.
      if (availableKeys.includes(rawPrefix)) {
        return null;
      }

      const refs = extractStatementTableRefs(docText, context.pos);
      const matchedRef = refs.find(
        (r) =>
          (r.alias && r.alias.toLowerCase() === rawPrefix.toLowerCase()) ||
          r.table.toLowerCase() === rawPrefix.toLowerCase() ||
          r.table.toLowerCase().endsWith(`.${rawPrefix.toLowerCase()}`),
      );

      if (matchedRef) {
        // Simple alias -> direct table key is already handled by @codemirror/lang-sql unless
        // qualified with db/schema or case-mismatched.
        const isDirect = availableKeys.includes(matchedRef.table);
        if (isDirect) return null;

        const resolvedKey = resolveSchemaTableKey(matchedRef.table, availableKeys);
        if (!resolvedKey) return null;
        const cols = schemaDetails[resolvedKey] ?? [];
        if (cols.length === 0) return null;

        return {
          from,
          validFor: /^[\w$]*$/,
          options: cols.map((col): Completion => ({
            label: col.name,
            type: 'property',
            detail: col.dataType ? `${resolvedKey} · ${col.dataType}` : resolvedKey,
            info: col.comment || undefined,
            boost: 95,
          })),
        };
      }

      const resolvedDirect = resolveSchemaTableKey(rawPrefix, availableKeys);
      if (!resolvedDirect) return null;
      const cols = schemaDetails[resolvedDirect] ?? [];
      if (cols.length === 0) return null;

      return {
        from,
        validFor: /^[\w$]*$/,
        options: cols.map((col): Completion => ({
          label: col.name,
          type: 'property',
          detail: col.dataType ? `${resolvedDirect} · ${col.dataType}` : resolvedDirect,
          info: col.comment || undefined,
          boost: 95,
        })),
      };
    }

    // Case B: Bare identifier completion without table/alias prefix
    const word = context.matchBefore(/[\w$]+/);
    if (!word && !context.explicit) return null;
    const from = word ? word.from : context.pos;

    // Skip if right after a dot (handled by Case A)
    const beforeFromInStmt = stmtPrefix.slice(0, Math.max(0, from - stmtStart));
    if (/\.\s*$/.test(beforeFromInStmt)) return null;

    // Skip when expecting a table name right after FROM / JOIN / INTO / UPDATE / TABLE
    if (/\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s*$/i.test(beforeFromInStmt)) {
      return null;
    }

    const refs = extractStatementTableRefs(docText, context.pos);
    if (refs.length === 0) return null;

    const options: Completion[] = [];
    const seenCols = new Set<string>();

    for (const ref of refs) {
      const resolvedKey = resolveSchemaTableKey(ref.table, availableKeys);
      if (!resolvedKey) continue;
      const cols = schemaDetails[resolvedKey] ?? [];
      for (const col of cols) {
        const dedupeKey = `${resolvedKey}\0${col.name.toLowerCase()}`;
        if (seenCols.has(dedupeKey)) continue;
        seenCols.add(dedupeKey);
        options.push({
          label: col.name,
          type: 'property',
          detail: col.dataType ? `${resolvedKey} · ${col.dataType}` : resolvedKey,
          info: col.comment || undefined,
          boost: 95,
        });
      }
    }

    if (options.length === 0) return null;

    return {
      from,
      options,
      validFor: /^[\w$]*$/,
    };
  };
}
