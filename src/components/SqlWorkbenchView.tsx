import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, selectAll, toggleComment, undo } from '@codemirror/commands';
import { MSSQL, MySQL, PostgreSQL, SQLite, StandardSQL, sql } from '@codemirror/lang-sql';
import { HighlightStyle, bracketMatching, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { EditorState, Compartment } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
  tooltips,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Columns3,
  Copy,
  Database,
  GitBranch,
  Maximize2,
  MessageSquareCode,
  Play,
  Redo2,
  Scissors,
  Search,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { api } from '../api/tauri';
import { CellDetailModal } from './CellDetailModal';
import { DriverBadge } from './DriverBadge';
import { FerroSelect } from './FerroSelect';
import { WhereFilterInput } from './WhereFilterInput';
import { copyTextToClipboard } from '../utils/clipboard';
import { analyzeExplainResult } from '../utils/explainAnalyzer';
import { filterResultRowsByWhere } from '../utils/resultWhereFilter';
import { saveSqlScript, type SavedSqlScript } from '../utils/savedSqlScripts';
import {
  formatRowsAsInsertSql,
  formatRowsAsJson,
  formatRowsAsMarkdown,
  formatRowsAsTsv,
  formatSql,
  inferTableNameFromSql,
} from '../utils/sqlFormatter';
import { buildExplainSql, extractStatementAtCursor } from '../utils/sqlStatementAtCursor';
import { useColumnResize } from '../utils/useColumnResize';
import { useVirtualRows } from '../utils/useVirtualRows';
import { loadEditorHeight, saveEditorHeight } from '../utils/workspaceState';
import type { WhereColumnMeta } from '../utils/whereCompletion';
import {
  createContextualSqlCompletionSource,
  extractAllDocumentTableRefs,
  resolveSchemaTableKey,
  type SqlCompletionData,
  type SqlTableSummary,
  type TableColumnInfo,
} from '../utils/sqlCompletion';
import type {
  CapsuleMetrics,
  CellValue,
  ConnectionConfig,
  ObjectTree,
  QueryHistoryEntry,
  QueryResult,
  ThemePolarity,
} from '../types/ferro';

interface SqlWorkbenchViewProps {
  tabId: string;
  conn: ConnectionConfig;
  connections: ConnectionConfig[];
  connectedIds: Set<string>;
  connectingId: string | null;
  database?: string;
  initialSql?: string;
  scriptId?: string;
  scriptName?: string;
  objectTree?: ObjectTree;
  polarity: ThemePolarity;
  onChangeTarget: (tabId: string, nextConnId: string, nextDatabase?: string) => void;
  onConnectConn: (conn: ConnectionConfig) => void;
  onSqlChange?: (tabId: string, sql: string) => void;
  onSavedScript?: (
    tabId: string,
    script: SavedSqlScript,
    allScripts: SavedSqlScript[],
  ) => void;
  onDirtyChange?: (tabId: string, dirty: boolean) => void;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const DARK_HIGHLIGHT = HighlightStyle.define([
  { tag: tags.keyword, color: '#7dd3fc', fontWeight: '700' },
  { tag: [tags.function(tags.variableName), tags.standard(tags.name)], color: '#67e8f9', fontWeight: '600' },
  { tag: tags.string, color: '#6ee7b7' },
  { tag: tags.number, color: '#f0abfc' },
  { tag: tags.comment, color: '#7688aa', fontStyle: 'italic' },
  { tag: tags.operator, color: '#93c5fd' },
  { tag: tags.punctuation, color: '#a8b8d8' },
]);

const LIGHT_HIGHLIGHT = HighlightStyle.define([
  { tag: tags.keyword, color: '#1d4ed8', fontWeight: '700' },
  { tag: [tags.function(tags.variableName), tags.standard(tags.name)], color: '#0284c7', fontWeight: '600' },
  { tag: tags.string, color: '#047857' },
  { tag: tags.number, color: '#9333ea' },
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: tags.operator, color: '#2563eb' },
  { tag: tags.punctuation, color: '#475569' },
]);

function makeEditorTheme(polarity: ThemePolarity) {
  return EditorView.theme(
    {
      '&': {
        fontSize: '13.5px',
        fontFamily: 'var(--font-mono)',
        backgroundColor: 'transparent',
        color: 'var(--text-primary)',
      },
      '&.cm-editor': {
        height: '100%',
      },
      '.cm-scroller': {
        overflow: 'auto',
        lineHeight: '1.65',
        fontFamily: 'var(--font-mono)',
      },
      '.cm-content': {
        padding: '10px 0',
        caretColor: 'var(--accent)',
        fontFamily: 'var(--font-mono)',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--island-bg)',
        color: 'var(--text-muted)',
        borderRight: '1px solid var(--border-color)',
        minWidth: '42px',
        fontFamily: 'var(--font-mono)',
      },
      '.cm-activeLine': {
        backgroundColor:
          polarity === 'dark' ? 'rgba(255,255,255,0.035)' : 'rgba(15,23,42,0.035)',
      },
      '.cm-activeLineGutter': {
        backgroundColor:
          polarity === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)',
        color: 'var(--text-primary)',
      },
      '.cm-selectionBackground, ::selection': {
        backgroundColor: 'var(--accent-soft) !important',
      },
      '.cm-placeholder': {
        color: 'var(--text-muted)',
        fontStyle: 'italic',
      },
      '.cm-tooltip': {
        border: 'none',
        backgroundColor: 'transparent',
        zIndex: '100',
        pointerEvents: 'auto',
      },
      '.cm-tooltip.cm-tooltip-autocomplete': {
        backgroundColor: 'var(--surface-elevated)',
        border: '1px solid var(--border-strong)',
        borderRadius: '10px',
        boxShadow:
          polarity === 'dark'
            ? '0 16px 36px -8px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255,255,255,0.06)'
            : '0 12px 28px -6px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.06)',
        backdropFilter: 'blur(14px)',
        overflow: 'hidden',
        padding: '4px',
        marginTop: '4px',
        minWidth: '220px',
        maxWidth: '420px',
        color: 'var(--text-primary)',
      },
      '.cm-tooltip.cm-tooltip-autocomplete > ul': {
        fontFamily: 'var(--font-mono)',
        fontSize: '12.5px',
        minWidth: '240px',
        maxHeight: '240px',
        padding: '0',
        margin: '0',
        listStyle: 'none',
        overflowY: 'auto',
        scrollbarWidth: 'thin',
      },
      '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '5px 9px',
        borderRadius: '7px',
        lineHeight: '1.45',
        margin: '1px 0',
        cursor: 'pointer',
        color: 'var(--text-primary)',
        transition: 'background-color 100ms ease, color 100ms ease',
      },
      '.cm-tooltip.cm-tooltip-autocomplete > ul > li:hover:not([aria-selected])': {
        backgroundColor: 'var(--surface-hover)',
      },
      '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
        backgroundColor: 'var(--accent-soft)',
        color: 'var(--accent)',
        fontWeight: '600',
      },
      '.cm-completionIcon': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        width: '28px',
        height: '18px',
        borderRadius: '5px',
        padding: '0',
        marginRight: '0',
        flexShrink: '0',
        opacity: '1',
        fontSize: '9.5px',
        fontWeight: '700',
        fontFamily: 'var(--font-mono)',
        letterSpacing: '0.02em',
        backgroundColor: 'var(--surface-hover)',
        color: 'var(--text-muted)',
      },
      '.cm-completionIcon::after': {
        content: '"•"',
      },
      '.cm-completionIcon-keyword': {
        backgroundColor: 'var(--accent-soft)',
        color: 'var(--accent)',
      },
      '.cm-completionIcon-keyword::after': {
        content: '"KW"',
      },
      '.cm-completionIcon-class': {
        backgroundColor: 'var(--success-soft)',
        color: 'var(--success)',
      },
      '.cm-completionIcon-class::after': {
        content: '"TBL"',
      },
      '.cm-completionIcon-type': {
        backgroundColor: 'var(--surface-active)',
        color: 'var(--text-secondary)',
      },
      '.cm-completionIcon-type::after': {
        content: '"TYPE"',
        fontSize: '8.5px',
      },
      '.cm-completionIcon-property': {
        backgroundColor: 'var(--warning-soft)',
        color: 'var(--warning)',
      },
      '.cm-completionIcon-property::after': {
        content: '"COL"',
      },
      '.cm-completionIcon-function': {
        backgroundColor: 'var(--danger-soft)',
        color: 'var(--danger)',
      },
      '.cm-completionIcon-function::after': {
        content: '"FN"',
      },
      '.cm-completionIcon-namespace': {
        backgroundColor: 'var(--surface-active)',
        color: 'var(--text-secondary)',
      },
      '.cm-completionIcon-namespace::after': {
        content: '"DB"',
      },
      '.cm-completionIcon-constant': {
        backgroundColor: 'var(--surface-active)',
        color: 'var(--text-secondary)',
      },
      '.cm-completionIcon-constant::after': {
        content: '"VAL"',
      },
      '.cm-completionIcon-variable': {
        backgroundColor: 'var(--accent-soft)',
        color: 'var(--accent)',
      },
      '.cm-completionIcon-variable::after': {
        content: '"REF"',
      },
      '.cm-completionIcon-text': {
        backgroundColor: 'var(--surface-active)',
        color: 'var(--text-secondary)',
      },
      '.cm-completionIcon-text::after': {
        content: '"TXT"',
        fontSize: '9.5px',
      },
      '.cm-completionLabel': {
        flex: '1 1 auto',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      '.cm-completionMatchedText': {
        textDecoration: 'none',
        fontWeight: '700',
        color: 'var(--accent)',
      },
      '.cm-completionDetail': {
        marginLeft: 'auto',
        paddingLeft: '10px',
        fontSize: '11px',
        fontStyle: 'normal',
        color: 'var(--text-muted)',
        opacity: '0.85',
        flexShrink: '0',
      },
      '.cm-tooltip.cm-completionInfo': {
        backgroundColor: 'var(--surface-elevated)',
        border: '1px solid var(--border-strong)',
        borderRadius: '10px',
        boxShadow: 'var(--island-shadow)',
        padding: '8px 10px',
        fontSize: '12px',
        color: 'var(--text-secondary)',
      },
      '.cm-selectionMatch': {
        backgroundColor:
          polarity === 'dark' ? 'rgba(56, 189, 248, 0.16)' : 'rgba(2, 132, 199, 0.14)',
        borderRadius: '2px',
      },
      '.cm-searchMatch': {
        backgroundColor:
          polarity === 'dark' ? 'rgba(251, 191, 36, 0.28)' : 'rgba(245, 158, 11, 0.25)',
        outline: '1px solid var(--warning)',
        borderRadius: '2px',
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: 'var(--accent-soft)',
        outline: '1px solid var(--accent)',
      },
      '.cm-panels': {
        backgroundColor: 'var(--island-bg)',
        color: 'var(--text-primary)',
        borderBottom: '1px solid var(--border-color)',
        fontFamily: 'var(--font-sans, inherit)',
      },
      '.cm-panel.cm-search': {
        padding: '6px 10px',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px',
        fontSize: '12px',
      },
      '.cm-panel.cm-search input.cm-textfield': {
        backgroundColor: 'var(--surface-bg)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-strong)',
        borderRadius: '7px',
        padding: '3px 8px',
        fontSize: '12px',
        fontFamily: 'var(--font-mono)',
        outline: 'none',
      },
      '.cm-panel.cm-search button.cm-button': {
        backgroundImage: 'none',
        backgroundColor: 'var(--surface-hover)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-color)',
        borderRadius: '7px',
        padding: '3px 9px',
        fontSize: '11.5px',
        cursor: 'pointer',
      },
      '.cm-panel.cm-search label': {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        fontSize: '11.5px',
        color: 'var(--text-secondary)',
      },
      '.cm-panel.cm-search button[name="close"]': {
        color: 'var(--text-muted)',
        cursor: 'pointer',
      },
    },
    { dark: polarity === 'dark' },
  );
}

export const SqlWorkbenchView: React.FC<SqlWorkbenchViewProps> = ({
  tabId,
  conn,
  connections,
  connectedIds,
  connectingId,
  database,
  initialSql,
  scriptId,
  scriptName,
  objectTree,
  polarity,
  onChangeTarget,
  onConnectConn,
  onSqlChange,
  onSavedScript,
  onDirtyChange,
  onMetricsChange,
  onNotify,
}) => {
  const defaultQuery = useMemo(() => initialSql ?? '', [initialSql]);

  const [sqlText, setSqlText] = useState(defaultQuery);
  const [lastSavedSql, setLastSavedSql] = useState(defaultQuery);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [activeStmtIdx, setActiveStmtIdx] = useState(0);
  const [lastRunWasExplain, setLastRunWasExplain] = useState(false);
  const [messages, setMessages] = useState<string[]>([
    'SQL 工作台就绪 — 支持方言高亮、表名/字段自动补全、Ctrl+F 查找替换、Ctrl+/ 快捷注释与执行历史。',
  ]);
  const [historyList, setHistoryList] = useState<QueryHistoryEntry[]>([]);
  const [saveScriptOpen, setSaveScriptOpen] = useState(false);
  const [scriptNameDraft, setScriptNameDraft] = useState('');
  const [subTab, setSubTab] = useState<'results' | 'messages' | 'history'>('results');
  const [queryPageSize, setQueryPageSize] = useState<number>(500);
  const lastExecutedRef = useRef<{
    sql: string;
    mode: 'cursor' | 'all' | 'explain';
  } | null>(null);
  const [resultWhereInput, setResultWhereInput] = useState('');
  const [appliedResultWhere, setAppliedResultWhere] = useState('');
  const [resultSortColIdx, setResultSortColIdx] = useState<number | null>(null);
  const [resultSortDir, setResultSortDir] = useState<'asc' | 'desc'>('asc');
  const [hiddenResultCols, setHiddenResultCols] = useState<Set<string>>(new Set());
  const [colPickerOpen, setColPickerOpen] = useState(false);
  const [colPickerCoords, setColPickerCoords] = useState<{ top: number; left: number } | null>(
    null,
  );
  const [colSearch, setColSearch] = useState('');
  const [highlightedResultCol, setHighlightedResultCol] = useState<string | null>(null);
  const colPickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const colPickerMenuRef = useRef<HTMLDivElement | null>(null);
  const [selectedResultRows, setSelectedResultRows] = useState<Set<number>>(new Set());
  const lastSelectedRowPosRef = useRef<number | null>(null);
  const resultScrollRef = useRef<HTMLDivElement | null>(null);
  const [rowCtxMenu, setRowCtxMenu] = useState<{
    x: number;
    y: number;
    rowOrigIdx: number;
    colIdx: number;
    cell: CellValue;
  } | null>(null);
  const rowCtxMenuRef = useRef<HTMLDivElement | null>(null);
  const [editorCtxMenu, setEditorCtxMenu] = useState<{
    x: number;
    y: number;
    hasSelection: boolean;
    hasDoc: boolean;
  } | null>(null);
  const editorCtxMenuRef = useRef<HTMLDivElement | null>(null);
  const [resultCellDetail, setResultCellDetail] = useState<{
    colName: string;
    dataType?: string;
    value: CellValue;
  } | null>(null);
  const [editorHeight, setEditorHeight] = useState(() => loadEditorHeight(220));
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const schemaDetailsRef = useRef<Record<string, TableColumnInfo[]>>({});
  const loadedSchemasRef = useRef<Record<string, TableColumnInfo[]>>({});
  const loadedTablesByDbRef = useRef<Record<string, SqlTableSummary[]>>({});
  const completionDataRef = useRef<SqlCompletionData>({
    driver: conn.driver,
    currentDatabase: database,
    databases: [],
    tablesByDb: {},
    tableColumns: {},
  });
  completionDataRef.current.driver = conn.driver;
  completionDataRef.current.currentDatabase = database;
  const contextualCompletionSourceRef = useRef(
    createContextualSqlCompletionSource(() => completionDataRef.current),
  );

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartment = useRef(new Compartment());
  const sqlCompartment = useRef(new Compartment());
  const runRef = useRef<(mode?: 'cursor' | 'all' | 'explain') => void>(() => {});
  const saveTriggerRef = useRef<() => void>(() => {});
  const runTokenRef = useRef(0);
  const activeQueryIdRef = useRef<string | null>(null);
  const onSqlChangeRef = useRef(onSqlChange);
  onSqlChangeRef.current = onSqlChange;
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;

  // Load database tables & column schemas for context-aware autocomplete
  useEffect(() => {
    let cancelled = false;
    async function loadAutocompleteSchema() {
      const dbList = objectTree?.databases ?? [];
      const databases = dbList.map((d) => d.name);
      const tablesByDb: Record<string, SqlTableSummary[]> = {};
      for (const db of dbList) {
        const tableCacheKey = `${conn.id}\0${db.name}`;
        if (db.tables.length > 0) {
          const summaries: SqlTableSummary[] = db.tables
            .filter((t) => t.kind === 'table' || t.kind === 'view')
            .map((t) => ({
              name: t.name,
              kind: t.kind.toLowerCase() === 'view' ? 'view' : 'table',
              comment: t.comment,
            }));
          tablesByDb[db.name] = summaries;
          loadedTablesByDbRef.current[tableCacheKey] = summaries;
        } else {
          tablesByDb[db.name] = loadedTablesByDbRef.current[tableCacheKey] ?? [];
        }
      }

      const dbNode =
        dbList.find((d) => d.name === database) ?? dbList[0];

      if (dbNode) {
        const tableCacheKey = `${conn.id}\0${dbNode.name}`;
        if (
          dbNode.tables.length === 0 &&
          dbNode.tablesLoaded === false &&
          !loadedTablesByDbRef.current[tableCacheKey]
        ) {
          try {
            const fetchedTables = await api.listDatabaseTables(conn.id, dbNode.name);
            if (!cancelled) {
              const summaries: SqlTableSummary[] = fetchedTables
                .filter((t) => t.kind === 'table' || t.kind === 'view')
                .map((t) => ({
                  name: t.name,
                  kind: t.kind.toLowerCase() === 'view' ? 'view' : 'table',
                  comment: t.comment,
                }));
              loadedTablesByDbRef.current[tableCacheKey] = summaries;
              tablesByDb[dbNode.name] = summaries;
            }
          } catch {
            // ignore transient table list fetch error
          }
        }
      }

      const activeTables = dbNode ? tablesByDb[dbNode.name] ?? [] : [];
      const nextDetails: Record<string, TableColumnInfo[]> = {};
      for (const t of activeTables) {
        if (!dbNode) break;
        const cacheKey = `${conn.id}\0${dbNode.name}\0${t.name}`;
        const cached = loadedSchemasRef.current[cacheKey];
        if (cached) nextDetails[t.name] = cached;
      }

      if (!cancelled) {
        schemaDetailsRef.current = nextDetails;
        completionDataRef.current = {
          driver: conn.driver,
          currentDatabase: dbNode?.name ?? database,
          databases,
          tablesByDb,
          tableColumns: nextDetails,
        };
      }

      if (!dbNode || activeTables.length === 0) return;

      const topTables = activeTables.slice(0, 15);
      await Promise.all(
        topTables.map(async (t) => {
          const cacheKey = `${conn.id}\0${dbNode.name}\0${t.name}`;
          if (loadedSchemasRef.current[cacheKey]) return;
          try {
            const sch = await api.getTableSchema(conn.id, dbNode.name, t.name);
            const infos: TableColumnInfo[] = sch.columns.map((c) => ({
              name: c.name,
              dataType: c.dataType,
              comment: c.comment,
            }));
            loadedSchemasRef.current[cacheKey] = infos;
            nextDetails[t.name] = infos;
          } catch {
            // ignore schema fetch error
          }
        }),
      );

      if (!cancelled) {
        schemaDetailsRef.current = { ...nextDetails };
        completionDataRef.current = {
          driver: conn.driver,
          currentDatabase: dbNode.name,
          databases,
          tablesByDb,
          tableColumns: schemaDetailsRef.current,
        };
      }
    }
    loadAutocompleteSchema();
    return () => {
      cancelled = true;
    };
  }, [conn.id, conn.driver, database, objectTree]);

  // On-demand schema loader for tables referenced anywhere in the SQL editor
  useEffect(() => {
    const dbNode =
      objectTree?.databases.find((d) => d.name === database) ?? objectTree?.databases?.[0];
    if (!dbNode) return;

    const availableSummaries = (
      dbNode.tables.length > 0
        ? dbNode.tables
        : completionDataRef.current.tablesByDb[dbNode.name] ?? []
    ).filter((t) => t.kind === 'table' || t.kind === 'view');
    if (availableSummaries.length === 0) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const refs = extractAllDocumentTableRefs(sqlText);
      if (refs.length === 0) return;

      const availableNames = availableSummaries.map((t) => t.name);
      const missingTables: string[] = [];
      for (const ref of refs) {
        const resolved = resolveSchemaTableKey(ref.table, availableNames);
        if (!resolved) continue;
        const cacheKey = `${conn.id}\0${dbNode.name}\0${resolved}`;
        if (!loadedSchemasRef.current[cacheKey] && !missingTables.includes(resolved)) {
          missingTables.push(resolved);
          if (missingTables.length >= 8) break;
        }
      }

      if (missingTables.length === 0) return;

      const fetchedEntries: Array<[string, TableColumnInfo[]]> = [];
      await Promise.all(
        missingTables.map(async (tblName) => {
          try {
            const sch = await api.getTableSchema(conn.id, dbNode.name, tblName);
            const infos: TableColumnInfo[] = sch.columns.map((c) => ({
              name: c.name,
              dataType: c.dataType,
              comment: c.comment,
            }));
            loadedSchemasRef.current[`${conn.id}\0${dbNode.name}\0${tblName}`] = infos;
            fetchedEntries.push([tblName, infos]);
          } catch {
            // ignore transient schema fetch errors
          }
        }),
      );

      if (cancelled || fetchedEntries.length === 0) return;

      const nextDetails = { ...schemaDetailsRef.current };
      for (const [tblName, infos] of fetchedEntries) {
        nextDetails[tblName] = infos;
      }
      schemaDetailsRef.current = nextDetails;
      completionDataRef.current = {
        ...completionDataRef.current,
        tableColumns: nextDetails,
      };
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sqlText, conn.id, database, objectTree]);

  const refreshHistory = useCallback(async () => {
    try {
      const list = await api.getQueryHistory();
      setHistoryList(list);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  useEffect(() => {
    const connId = conn.id;
    const sessionId = tabId;
    return () => {
      void api.closeQuerySession(connId, sessionId).catch(() => {});
    };
  }, [conn.id, tabId]);

  const runSql = useCallback(
    async (
      mode: 'cursor' | 'all' | 'explain' = 'all',
      opts?: { sqlOverride?: string; page?: number; pageSizeOverride?: number },
    ) => {
      const isPaging = opts?.page !== undefined;
      const view = viewRef.current;
      const fullDoc = view ? view.state.doc.toString() : sqlText;
      let queryToRun = opts?.sqlOverride ?? fullDoc;
      if (opts?.sqlOverride === undefined && view) {
        const sel = view.state.selection.main;
        if (!sel.empty) {
          queryToRun = view.state.sliceDoc(sel.from, sel.to);
        } else if (mode === 'cursor' || mode === 'explain') {
          const stmt = extractStatementAtCursor(fullDoc, sel.head);
          if (stmt) {
            queryToRun = stmt.sql;
          }
        }
      }
      if (!queryToRun.trim()) {
        return;
      }

      const isExplainRun =
        mode === 'explain' || /^\s*explain\b/i.test(queryToRun.trim());
      if (mode === 'explain' && opts?.sqlOverride === undefined) {
        queryToRun = buildExplainSql(conn.driver, queryToRun);
      }

      const targetPage = Math.max(1, opts?.page ?? 1);
      const effectivePageSize = isExplainRun ? 0 : (opts?.pageSizeOverride ?? queryPageSize);

      const reqToken = ++runTokenRef.current;
      const queryId =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `q-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      activeQueryIdRef.current = queryId;
      setRunning(true);
      try {
        const res = await api.executeSql({
          connectionId: conn.id,
          database,
          sql: queryToRun,
          sessionId: tabId,
          queryId,
          page: targetPage,
          pageSize: effectivePageSize,
        });
        if (reqToken !== runTokenRef.current) return;

        lastExecutedRef.current = isExplainRun ? null : { sql: queryToRun, mode };

        const stmtList = res.statementResults ?? [];
        let defaultIdx = 0;
        for (let i = stmtList.length - 1; i >= 0; i -= 1) {
          if (stmtList[i].columns.length > 0) {
            defaultIdx = i;
            break;
          }
          defaultIdx = stmtList.length - 1;
        }

        setResult(res);
        setLastRunWasExplain(isExplainRun);
        setActiveStmtIdx(Math.max(0, defaultIdx));
        setResultSortColIdx(null);
        setSelectedResultRows(new Set());
        lastSelectedRowPosRef.current = null;
        setRowCtxMenu(null);
        if (!isPaging) {
          setResultWhereInput('');
          setAppliedResultWhere('');
          setHiddenResultCols(new Set());
          setColPickerOpen(false);
        } else {
          requestAnimationFrame(() => {
            resultScrollRef.current?.scrollTo({ top: 0 });
          });
        }

        const nowStr = new Date().toTimeString().slice(0, 8);
        if (stmtList.length > 1) {
          const stmtLogs = stmtList
            .slice()
            .reverse()
            .map(
              (s) =>
                `[${nowStr}] [OK #${s.index}] ${s.message} (${s.executionMs}ms) — ${s.sqlPreview}`,
            );
          setMessages((prev) => [...stmtLogs, ...prev]);
        } else {
          setMessages((prev) => [
            `[${nowStr}] [OK${mode === 'explain' ? ':EXPLAIN' : ''}] ${res.message} · ${res.executionMs}ms`,
            ...prev,
          ]);
        }
        const hasAnyCols = res.columns.length > 0 || stmtList.some((s) => s.columns.length > 0);
        setSubTab(hasAnyCols ? 'results' : 'messages');
        await refreshHistory();
      } catch (err) {
        if (reqToken !== runTokenRef.current) return;
        const errMsg = String(err);
        setMessages((prev) => [
          `[${new Date().toTimeString().slice(0, 8)}] [ERROR] ${errMsg}`,
          ...prev,
        ]);
        setSubTab('messages');
        await refreshHistory();
      } finally {
        if (reqToken === runTokenRef.current) {
          activeQueryIdRef.current = null;
          setRunning(false);
        }
      }
    },
    [conn.id, conn.driver, database, sqlText, queryPageSize, refreshHistory],
  );

  const goToResultPage = useCallback(
    (nextPage: number) => {
      const last = lastExecutedRef.current;
      if (!last || running || nextPage < 1) return;
      void runSql(last.mode, { sqlOverride: last.sql, page: nextPage });
    },
    [running, runSql],
  );

  const handlePageSizeChange = useCallback(
    (rawVal: string) => {
      const prevSize = queryPageSize;
      const nextSize = Number(rawVal);
      if (Number.isNaN(nextSize)) return;
      setQueryPageSize(nextSize);
      const last = lastExecutedRef.current;
      const canRerun = Boolean(
        result &&
          last &&
          last.mode !== 'explain' &&
          !running &&
          (result.paginated ||
            result.truncated ||
            result.statementResults?.some((s) => s.truncated) ||
            (prevSize === 0 && result.columns.length > 0)),
      );
      if (canRerun && last) {
        void runSql(last.mode, {
          sqlOverride: last.sql,
          page: 1,
          pageSizeOverride: nextSize,
        });
      }
    },
    [queryPageSize, result, running, runSql],
  );

  const cancelRun = async () => {
    runTokenRef.current += 1;
    const qid = activeQueryIdRef.current;
    activeQueryIdRef.current = null;
    setRunning(false);

    if (!qid) {
      onNotify('已停止等待查询结果');
      return;
    }

    try {
      const cancelRes = await api.cancelQuery(qid);
      const tag = cancelRes.dbCancelled ? 'CANCELLED:DB' : 'CANCELLED:WAIT_STOPPED';
      setMessages((prev) => [
        `[${new Date().toTimeString().slice(0, 8)}] [${tag}] ${cancelRes.message}`,
        ...prev,
      ]);
      setSubTab('messages');
      onNotify(cancelRes.message, !cancelRes.dbCancelled);
      await refreshHistory();
    } catch (err) {
      setMessages((prev) => [
        `[${new Date().toTimeString().slice(0, 8)}] [CANCELLED:WAIT_STOPPED] 已停止界面等待: ${String(err)}`,
        ...prev,
      ]);
      setSubTab('messages');
      onNotify('已停止界面等待');
    }
  };

  runRef.current = (mode) => void runSql(mode);

  const sqlDialect = useMemo(() => {
    switch (conn.driver) {
      case 'mysql':
        return MySQL;
      case 'postgres':
        return PostgreSQL;
      case 'sqlite':
        return SQLite;
      case 'mssql':
        return MSSQL;
      case 'oracle':
      default:
        return StandardSQL;
    }
  }, [conn.driver]);

  // Initialize CodeMirror 6 once per tab mount
  useEffect(() => {
    if (!editorHostRef.current) return;

    const runKeymap = keymap.of([
      {
        key: 'Mod-Enter',
        run: () => {
          runRef.current('all');
          return true;
        },
      },
      {
        key: 'Mod-Shift-Enter',
        run: () => {
          runRef.current('cursor');
          return true;
        },
      },
      {
        key: 'Mod-/',
        run: toggleComment,
      },
      {
        key: 'Mod-s',
        run: () => {
          saveTriggerRef.current();
          return true;
        },
      },
      ...searchKeymap,
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]);

    const tooltipParent =
      document.getElementById('ferro-tooltip-layer') ??
      (editorHostRef.current.closest('.ferro-shell') as HTMLElement | null) ??
      document.body;

    const state = EditorState.create({
      doc: sqlText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        bracketMatching(),
        closeBrackets(),
        search({ top: true }),
        highlightSelectionMatches(),
        tooltips({
          position: 'fixed',
          parent: tooltipParent,
        }),
        autocompletion({
          override: [(ctx) => contextualCompletionSourceRef.current(ctx)],
          activateOnTyping: true,
        }),
        placeholder('在此编写 SQL 查询，Ctrl+Enter 运行（选中内容时仅运行选中语句）...'),
        sqlCompartment.current.of([sql({ dialect: sqlDialect })]),
        themeCompartment.current.of([
          makeEditorTheme(polarity),
          syntaxHighlighting(polarity === 'dark' ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT),
        ]),
        runKeymap,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const nextDoc = update.state.doc.toString();
            setSqlText(nextDoc);
            onSqlChangeRef.current?.(tabIdRef.current, nextDoc);
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: editorHostRef.current,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reconfigure theme dynamically when polarity changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.current.reconfigure([
        makeEditorTheme(polarity),
        syntaxHighlighting(polarity === 'dark' ? DARK_HIGHLIGHT : LIGHT_HIGHLIGHT),
      ]),
    });
  }, [polarity]);

  // Reconfigure SQL dialect dynamically
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: sqlCompartment.current.reconfigure([sql({ dialect: sqlDialect })]),
    });
  }, [sqlDialect]);

  const stmtResults = result?.statementResults ?? [];
  const activeStmt = stmtResults.length > 0 ? stmtResults[activeStmtIdx] ?? stmtResults[0] : null;
  const activeCols = useMemo(
    () => (activeStmt ? activeStmt.columns : result?.columns ?? []),
    [activeStmt, result],
  );
  const activeRows = useMemo(
    () => (activeStmt ? activeStmt.rows : result?.rows ?? []),
    [activeStmt, result],
  );
  const activeMsg = activeStmt ? activeStmt.message : result?.message ?? '';

  const resultFilterColumns: WhereColumnMeta[] = useMemo(
    () => activeCols.map((c) => ({ name: c.name, dataType: c.dataType })),
    [activeCols],
  );

  const { rows: filteredIndexedRows, error: resultWhereError } = useMemo(
    () => filterResultRowsByWhere(activeCols, activeRows, appliedResultWhere),
    [activeCols, activeRows, appliedResultWhere],
  );

  const displayIndexedRows = useMemo(() => {
    if (
      resultSortColIdx === null ||
      resultSortColIdx < 0 ||
      resultSortColIdx >= activeCols.length
    ) {
      return filteredIndexedRows;
    }
    const dirFactor = resultSortDir === 'asc' ? 1 : -1;
    const compareVals = (a: CellValue, b: CellValue): number => {
      const aNull = a === null || a === undefined;
      const bNull = b === null || b === undefined;
      if (aNull && bNull) return 0;
      if (aNull) return 1; // Always keep NULL at bottom
      if (bNull) return -1;
      if (typeof a === 'number' && typeof b === 'number') {
        return (a - b) * dirFactor;
      }
      if (typeof a === 'boolean' && typeof b === 'boolean') {
        return (Number(a) - Number(b)) * dirFactor;
      }
      const sa = typeof a === 'object' ? JSON.stringify(a) : String(a);
      const sb = typeof b === 'object' ? JSON.stringify(b) : String(b);
      return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' }) * dirFactor;
    };
    return filteredIndexedRows
      .slice()
      .sort((x, y) => compareVals(x.row[resultSortColIdx] ?? null, y.row[resultSortColIdx] ?? null));
  }, [filteredIndexedRows, resultSortColIdx, resultSortDir, activeCols.length]);

  const applyResultWhere = useCallback(
    (overrideWhere?: string) => {
      const next = (overrideWhere !== undefined ? overrideWhere : resultWhereInput).trim();
      if (overrideWhere !== undefined) {
        setResultWhereInput(overrideWhere);
      }
      setAppliedResultWhere(next);
      setSelectedResultRows(new Set());
      lastSelectedRowPosRef.current = null;
      setRowCtxMenu(null);
    },
    [resultWhereInput],
  );

  const handleSortResultCol = useCallback(
    (origIdx: number) => {
      if (resultSortColIdx !== origIdx) {
        setResultSortColIdx(origIdx);
        setResultSortDir('asc');
      } else if (resultSortDir === 'asc') {
        setResultSortDir('desc');
      } else {
        setResultSortColIdx(null);
      }
      setSelectedResultRows(new Set());
      lastSelectedRowPosRef.current = null;
    },
    [resultSortColIdx, resultSortDir],
  );

  const {
    startIndex: resultVirtStart,
    endIndex: resultVirtEnd,
    topPad: resultVirtTopPad,
    bottomPad: resultVirtBottomPad,
  } = useVirtualRows({
    scrollRef: resultScrollRef,
    itemCount: displayIndexedRows.length,
    rowHeight: 33,
    overscan: 12,
    enabledThreshold: 60,
  });

  const explainAnalysis = useMemo(
    () => analyzeExplainResult(conn.driver, activeCols, activeRows, lastRunWasExplain),
    [conn.driver, activeCols, activeRows, lastRunWasExplain],
  );

  const allResultColItems = useMemo(
    () => activeCols.map((col, origIdx) => ({ col, origIdx, colKey: `${col.name}__${origIdx}` })),
    [activeCols],
  );

  const visibleResultCols = useMemo(() => {
    if (hiddenResultCols.size === 0) return allResultColItems;
    const visible = allResultColItems.filter(({ colKey }) => !hiddenResultCols.has(colKey));
    return visible.length > 0 ? visible : allResultColItems;
  }, [allResultColItems, hiddenResultCols]);

  const visibleResultColKeys = useMemo(
    () => visibleResultCols.map(({ colKey }) => colKey),
    [visibleResultCols],
  );

  const filteredPickerCols = useMemo(() => {
    const q = colSearch.trim().toLowerCase();
    if (!q) return allResultColItems;
    return allResultColItems.filter(
      ({ col }) =>
        col.name.toLowerCase().includes(q) || col.dataType.toLowerCase().includes(q),
    );
  }, [allResultColItems, colSearch]);

  const {
    tableRef: resultTableRef,
    colWidths: resultColWidths,
    totalTableWidth: resultTotalWidth,
    justResizedRef: resultJustResizedRef,
    startColResize: startResultColResize,
    resetColWidths: resetResultColWidths,
  } = useColumnResize(
    visibleResultColKeys,
    [46],
    `${result?.executionMs ?? 0}:${activeStmtIdx}:${activeCols.length}`,
  );

  useLayoutEffect(() => {
    if (!colPickerOpen || !colPickerBtnRef.current) return;
    const rect = colPickerBtnRef.current.getBoundingClientRect();
    const width = 310;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    setColPickerCoords({ top: rect.bottom + 6, left });
  }, [colPickerOpen]);

  useEffect(() => {
    if (!colPickerOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        colPickerBtnRef.current?.contains(target) ||
        colPickerMenuRef.current?.contains(target)
      ) {
        return;
      }
      setColPickerOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setColPickerOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [colPickerOpen]);

  useEffect(() => {
    if (!highlightedResultCol) return;
    const timer = window.setTimeout(() => setHighlightedResultCol(null), 1600);
    return () => window.clearTimeout(timer);
  }, [highlightedResultCol]);

  const toggleResultColumnVisibility = useCallback(
    (colKey: string) => {
      setHiddenResultCols((prev) => {
        const next = new Set(prev);
        if (next.has(colKey)) {
          next.delete(colKey);
        } else {
          const remaining = allResultColItems.filter((item) => !next.has(item.colKey) && item.colKey !== colKey).length;
          if (remaining === 0) {
            onNotify('至少需要保留 1 列可见', true);
            return prev;
          }
          next.add(colKey);
        }
        return next;
      });
    },
    [allResultColItems, onNotify],
  );

  const jumpToResultColumn = useCallback((colKey: string) => {
    setHiddenResultCols((prev) => {
      if (!prev.has(colKey)) return prev;
      const next = new Set(prev);
      next.delete(colKey);
      return next;
    });
    setColPickerOpen(false);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(colKey)
            : colKey.replace(/"/g, '\\"');
        const th = resultTableRef.current?.querySelector<HTMLElement>(
          `th[data-col-key="${escaped}"]`,
        );
        th?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        setHighlightedResultCol(colKey);
      });
    });
  }, [resultTableRef]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: result ? `返回 ${activeRows.length} 行` : 'SQL 就绪',
      latencyMs: result?.executionMs ?? 0,
      statusText: result ? activeMsg : `${conn.name}${database ? ` / ${database}` : ''}`,
      pendingCount: 0,
    });
  }, [tabId, result, activeRows.length, activeMsg, conn.name, database, onMetricsChange]);

  const setEditorDoc = (text: string) => {
    setSqlText(text);
    onSqlChangeRef.current?.(tabIdRef.current, text);
    const view = viewRef.current;
    if (view) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
      });
    }
  };

  const formatSqlDocument = () => {
    const view = viewRef.current;
    if (view) {
      const sel = view.state.selection.main;
      if (!sel.empty) {
        const selectedText = view.state.sliceDoc(sel.from, sel.to);
        const formatted = formatSql(selectedText);
        if (!formatted) return;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: formatted },
          selection: { anchor: sel.from, head: sel.from + formatted.length },
        });
        return;
      }
    }
    const formatted = formatSql(sqlText);
    if (!formatted) return;
    setEditorDoc(formatted);
  };

  const isScriptDirty = scriptId
    ? sqlText !== lastSavedSql
    : sqlText.trim().length > 0;

  useEffect(() => {
    onDirtyChange?.(tabId, isScriptDirty);
  }, [tabId, isScriptDirty, onDirtyChange]);

  const commitSaveScript = useCallback(
    (name: string, targetScriptId?: string) => {
      if (!sqlText.trim()) {
        onNotify('当前 SQL 编辑器为空', true);
        return;
      }
      const nextAll = saveSqlScript({
        id: targetScriptId,
        name,
        sql: sqlText,
        driver: conn.driver,
        connectionId: conn.id,
        database,
      });
      const savedEntry =
        (targetScriptId ? nextAll.find((s) => s.id === targetScriptId) : nextAll[0]) ??
        nextAll[0];
      setLastSavedSql(sqlText);
      setSaveScriptOpen(false);
      setScriptNameDraft('');
      if (savedEntry) {
        onSavedScript?.(tabId, savedEntry, nextAll);
      }
      onNotify(
        targetScriptId
          ? `已更新脚本「${savedEntry?.name ?? name}」`
          : `已保存脚本「${savedEntry?.name ?? name}」到左侧列表`,
      );
    },
    [sqlText, conn.driver, conn.id, database, tabId, onSavedScript, onNotify],
  );

  const handleTriggerSaveScript = useCallback(() => {
    if (!sqlText.trim()) {
      onNotify('当前 SQL 编辑器为空', true);
      return;
    }
    if (scriptId) {
      commitSaveScript(scriptName || '未命名脚本', scriptId);
    } else {
      setScriptNameDraft('');
      setSaveScriptOpen((v) => !v);
    }
  }, [sqlText, scriptId, scriptName, commitSaveScript, onNotify]);

  saveTriggerRef.current = handleTriggerSaveScript;

  const handleSaveCollectionScript = (e: React.FormEvent) => {
    e.preventDefault();
    commitSaveScript(scriptNameDraft, scriptId);
  };

  const handleRowClick = (
    viewIdx: number,
    origIdx: number,
    e: React.MouseEvent<HTMLTableRowElement>,
  ) => {
    const isToggle = e.ctrlKey || e.metaKey;
    const isRange = e.shiftKey;

    if (isRange && lastSelectedRowPosRef.current !== null) {
      const start = Math.min(lastSelectedRowPosRef.current, viewIdx);
      const end = Math.max(lastSelectedRowPosRef.current, viewIdx);
      const rangeSet = new Set<number>(isToggle ? selectedResultRows : []);
      for (let i = start; i <= end; i += 1) {
        const rowItem = displayIndexedRows[i];
        if (rowItem) rangeSet.add(rowItem.origIdx);
      }
      setSelectedResultRows(rangeSet);
      return;
    }

    if (isToggle) {
      setSelectedResultRows((prev) => {
        const next = new Set(prev);
        if (next.has(origIdx)) next.delete(origIdx);
        else next.add(origIdx);
        return next;
      });
      lastSelectedRowPosRef.current = viewIdx;
      return;
    }

    setSelectedResultRows(new Set([origIdx]));
    lastSelectedRowPosRef.current = viewIdx;
  };

  const handleRowContextMenu = (
    viewIdx: number,
    origIdx: number,
    colIdx: number,
    cell: CellValue,
    e: React.MouseEvent<HTMLTableCellElement>,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if (!selectedResultRows.has(origIdx)) {
      setSelectedResultRows(new Set([origIdx]));
      lastSelectedRowPosRef.current = viewIdx;
    }
    const menuW = 200;
    const menuH = 290;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8));
    setRowCtxMenu({ x, y, rowOrigIdx: origIdx, colIdx, cell });
  };

  useEffect(() => {
    if (!rowCtxMenu) return;
    const close = () => setRowCtxMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (rowCtxMenuRef.current && e.target instanceof Node && rowCtxMenuRef.current.contains(e.target)) {
        return;
      }
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', close);
    };
  }, [rowCtxMenu]);

  const handleEditorContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setRowCtxMenu(null);
    const view = viewRef.current;
    const hasSelection = Boolean(view && !view.state.selection.main.empty);
    const hasDoc = Boolean(view ? view.state.doc.length > 0 : sqlText.length > 0);
    const menuW = 220;
    const menuH = 330;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8));
    setEditorCtxMenu({ x, y, hasSelection, hasDoc });
  };

  useEffect(() => {
    if (!editorCtxMenu) return;
    const close = () => setEditorCtxMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (
        editorCtxMenuRef.current &&
        e.target instanceof Node &&
        editorCtxMenuRef.current.contains(e.target)
      ) {
        return;
      }
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', close);
    };
  }, [editorCtxMenu]);

  const handleEditorCopy = async () => {
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    if (sel.empty) return;
    const text = view.state.sliceDoc(sel.from, sel.to);
    await copyTextToClipboard(text);
    view.focus();
  };

  const handleEditorCut = async () => {
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    if (sel.empty) return;
    const text = view.state.sliceDoc(sel.from, sel.to);
    const ok = await copyTextToClipboard(text);
    if (ok) {
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: '' },
        selection: { anchor: sel.from },
      });
    } else {
      onNotify('剪切失败，请检查剪贴板权限', true);
    }
    view.focus();
  };

  const handleEditorPaste = async () => {
    const view = viewRef.current;
    if (!view) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        view.focus();
        return;
      }
      const sel = view.state.selection.main;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: text },
        selection: { anchor: sel.from + text.length },
      });
      view.focus();
    } catch {
      onNotify('读取剪贴板失败，请直接使用 Ctrl+V 粘贴', true);
      view.focus();
    }
  };

  const copySingleCell = async (cell: CellValue) => {
    const txt =
      cell === null || cell === undefined
        ? 'NULL'
        : typeof cell === 'object'
          ? JSON.stringify(cell, null, 2)
          : String(cell);
    const ok = await copyTextToClipboard(txt);
    onNotify(ok ? '已复制单元格内容' : '复制失败，请检查剪贴板权限', !ok);
  };

  const copyResultRows = async (kind: 'tsv' | 'json' | 'md' | 'insert') => {
    const picked =
      selectedResultRows.size > 0
        ? displayIndexedRows.filter((item) => selectedResultRows.has(item.origIdx)).map((i) => i.row)
        : displayIndexedRows.map((i) => i.row);
    if (picked.length === 0) {
      onNotify('当前没有可复制的结果行', true);
      return;
    }
    let text = '';
    if (kind === 'tsv') text = formatRowsAsTsv(activeCols, picked);
    else if (kind === 'json') text = formatRowsAsJson(activeCols, picked);
    else if (kind === 'md') text = formatRowsAsMarkdown(activeCols, picked);
    else {
      const targetTable = inferTableNameFromSql(activeStmt?.sqlPreview || sqlText);
      text = formatRowsAsInsertSql(conn.driver, targetTable, activeCols, picked);
    }
    const ok = await copyTextToClipboard(text);
    if (ok) {
      const labelMap = {
        tsv: 'TSV 表格',
        json: 'JSON',
        md: 'Markdown 表格',
        insert: 'INSERT SQL',
      };
      onNotify(`已复制 ${picked.length} 行结果（${labelMap[kind]}）`);
    } else {
      onNotify('复制失败，请检查剪贴板权限', true);
    }
  };

  const startSplitResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = editorHeight;
    const containerHeight = splitContainerRef.current?.clientHeight ?? 680;
    const maxEditorHeight = Math.max(140, containerHeight - 170);
    let latestH = startH;

    const handleMouseMove = (ev: MouseEvent) => {
      const next = Math.max(96, Math.min(maxEditorHeight, startH + (ev.clientY - startY)));
      latestH = next;
      setEditorHeight(next);
    };

    const handleMouseUp = () => {
      saveEditorHeight(latestH);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  return (
    <div ref={splitContainerRef} className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="min-h-[48px] px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 shrink-0">
            {running ? (
              <button
                type="button"
                onClick={() => void cancelRun()}
                className="btn-ferro w-[74px] justify-center shrink-0"
                style={{
                  color: 'var(--danger)',
                  borderColor: 'var(--danger)',
                  background: 'var(--danger-soft)',
                }}
                title="停止当前正在执行的 SQL"
              >
                <Square size={11} fill="currentColor" />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void runSql('all')}
                className="btn-ferro btn-ferro-accent w-[74px] justify-center shrink-0"
                title="运行 SQL（有选中内容时运行选中，否则运行全部，Ctrl+Enter）"
              >
                <Play size={13} fill="currentColor" />
                <span>运行</span>
              </button>
            )}
            <button
              type="button"
              disabled={running}
              onClick={() => void runSql('explain')}
              className="btn-ferro shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
              title="查看当前/选中 SQL 语句的数据库执行计划 (EXPLAIN)"
            >
              <GitBranch size={13} />
              <span>执行计划</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleTriggerSaveScript}
            className={`btn-ferro ${saveScriptOpen || isScriptDirty ? 'btn-ferro-accent' : ''}`}
            title={
              scriptId
                ? '保存修改到左侧已保存脚本 (Ctrl+S)'
                : '保存 SQL 脚本到左侧脚本列表 (Ctrl+S)'
            }
          >
            {scriptId && !isScriptDirty ? <Check size={13} /> : <BookmarkPlus size={13} />}
            <span>
              {scriptId ? (isScriptDirty ? '保存修改' : '已保存') : '保存脚本'}
            </span>
          </button>

          <span className="w-px h-5 mx-0.5" style={{ background: 'var(--border-color)' }} />

          <div className="flex items-center gap-1.5 flex-wrap">
            <DriverBadge driver={conn.driver} />
            <FerroSelect
              value={conn.id}
              options={connections.map((c) => ({
                value: c.id,
                label: c.name,
                description: connectedIds.has(c.id) ? undefined : '(未连接)',
              }))}
              onChange={(nextConnId) => onChangeTarget(tabId, nextConnId)}
              compact
              className="min-w-[130px] max-w-[190px]"
              title="切换查询连接"
            />

            {!connectedIds.has(conn.id) && (
              <button
                type="button"
                disabled={connectingId === conn.id}
                onClick={() => onConnectConn(conn)}
                className="btn-ferro disabled:opacity-50"
              >
                {connectingId === conn.id ? '连接中...' : '连接'}
              </button>
            )}

            {connectedIds.has(conn.id) && (objectTree?.databases?.length ?? 0) > 0 && (
              <div className="flex items-center gap-1.5">
                <Database size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                <FerroSelect
                  value={database ?? ''}
                  disabled={conn.driver === 'postgres'}
                  options={(objectTree?.databases ?? []).map((db) => ({
                    value: db.name,
                    label: db.name,
                  }))}
                  placeholder="选择数据库..."
                  onChange={(nextDb) => onChangeTarget(tabId, conn.id, nextDb || undefined)}
                  compact
                  mono
                  className="min-w-[110px] max-w-[180px]"
                  title={
                    conn.driver === 'postgres'
                      ? 'PostgreSQL 连接绑定于当前库，切库需新建连接'
                      : '切换当前数据库'
                  }
                />
                {conn.driver === 'postgres' && (
                  <span
                    className="text-[11px] px-1.5 py-0.5 rounded font-mono shrink-0"
                    style={{ background: 'var(--surface-hover)', color: 'var(--text-muted)' }}
                    title="PostgreSQL 连接绑定于配置中的数据库，若需查询其他库请新建连接"
                  >
                    切库需新建连接
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Inline Save Script Bar */}
      {saveScriptOpen && (
        <form
          onSubmit={handleSaveCollectionScript}
          className="px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-xs shrink-0"
          style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
        >
          <div className="flex items-center gap-2 flex-1 min-w-[240px]">
            <span className="font-semibold shrink-0" style={{ color: 'var(--text-secondary)' }}>
              脚本名称:
            </span>
            <input
              autoFocus
              type="text"
              value={scriptNameDraft}
              onChange={(e) => setScriptNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setSaveScriptOpen(false);
                }
              }}
              placeholder="例如: 统计近7天活跃用户"
              className="input-ferro flex-1 max-w-xs"
            />
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button type="submit" className="btn-ferro btn-ferro-accent">
              <BookmarkPlus size={12} />
              <span>保存到列表</span>
            </button>
            <button
              type="button"
              onClick={() => setSaveScriptOpen(false)}
              className="btn-ferro"
            >
              <X size={12} />
              <span>取消</span>
            </button>
          </div>
        </form>
      )}

      {/* CodeMirror 6 Editor */}
      <div
        ref={editorHostRef}
        onContextMenu={handleEditorContextMenu}
        className="shrink-0 overflow-hidden"
        style={{ height: `${editorHeight}px` }}
      />

      {/* Resizable Splitter Handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        title="上下拖拽调整 SQL 编辑器与结果区高度（双击重置）"
        onMouseDown={startSplitResize}
        onDoubleClick={() => {
          setEditorHeight(220);
          saveEditorHeight(220);
        }}
        className="h-2 shrink-0 border-y flex items-center justify-center cursor-row-resize select-none group transition-colors"
        style={{
          borderColor: 'var(--border-color)',
          background: 'var(--island-bg)',
        }}
      >
        <span
          className="w-10 h-0.5 rounded-full transition-colors group-hover:w-16"
          style={{ background: 'var(--border-strong)' }}
        />
      </div>

      {/* Result Sub-tabs */}
      <div
        className="px-4 py-1.5 border-b flex items-center justify-between text-xs shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => setSubTab('results')}
            className="py-1 font-semibold border-b-2 cursor-pointer"
            style={{
              borderColor: subTab === 'results' ? 'var(--accent)' : 'transparent',
              color: subTab === 'results' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            结果集 ({activeRows.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('messages')}
            className="py-1 font-semibold border-b-2 cursor-pointer"
            style={{
              borderColor: subTab === 'messages' ? 'var(--accent)' : 'transparent',
              color: subTab === 'messages' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            执行消息 ({messages.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('history')}
            className="py-1 font-semibold border-b-2 cursor-pointer"
            style={{
              borderColor: subTab === 'history' ? 'var(--accent)' : 'transparent',
              color: subTab === 'history' ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            执行历史 ({historyList.length})
          </button>
        </div>

        {result && (
          <span className="mono-num" style={{ color: 'var(--success)' }}>
            {result.paginated
              ? `总耗时 ${result.executionMs}ms · 第 ${result.page ?? 1} 页 · ${activeRows.length} 行${result.hasMore ? '（还有更多）' : ''}`
              : `总耗时 ${result.executionMs}ms · ${activeRows.length} 行`}
          </span>
        )}
      </div>

      {/* Multi-statement switcher */}
      {subTab === 'results' && stmtResults.length > 1 && (
        <div
          className="px-4 py-1.5 border-b flex items-center gap-1.5 overflow-x-auto nice-scroll text-xs shrink-0"
          style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
        >
          {stmtResults.map((st, idx) => {
            const active = idx === activeStmtIdx;
            return (
              <button
                key={st.index}
                type="button"
                onClick={() => {
                  setActiveStmtIdx(idx);
                  setResultWhereInput('');
                  setAppliedResultWhere('');
                  setResultSortColIdx(null);
                  setHiddenResultCols(new Set());
                  setColPickerOpen(false);
                  setSelectedResultRows(new Set());
                  lastSelectedRowPosRef.current = null;
                  setRowCtxMenu(null);
                }}
                className={`px-2 py-1 rounded-lg border font-mono cursor-pointer shrink-0 transition ${
                  active ? 'font-semibold' : ''
                }`}
                style={{
                  background: active ? 'var(--accent-soft)' : 'var(--island-bg)',
                  borderColor: active ? 'var(--accent)' : 'var(--border-color)',
                  color: active ? 'var(--accent)' : 'var(--text-secondary)',
                }}
                title={st.sqlPreview}
              >
                语句 #{st.index} · {st.columns.length > 0 ? `${st.rows.length} 行` : `影响 ${st.affectedRows} 行`}
              </button>
            );
          })}
        </div>
      )}

      {/* Output Pane */}
      {subTab === 'results' && (
        <div className="flex-1 min-h-0 flex flex-col">
          {result && activeCols.length > 0 ? (
            <>
              {/* WHERE Filter + Column Picker + Pagination Bar */}
              <div
                className="px-4 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs shrink-0"
                style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
              >
                <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      applyResultWhere();
                    }}
                    className="flex items-center gap-1.5 min-w-0 flex-1 max-w-[360px]"
                  >
                    <WhereFilterInput
                      value={resultWhereInput}
                      appliedWhere={appliedResultWhere}
                      onChange={setResultWhereInput}
                      onSubmit={applyResultWhere}
                      columns={resultFilterColumns}
                      driver={conn.driver}
                      placeholder="WHERE 条件过滤 (回车执行)..."
                      className="flex-1 min-w-[160px] max-w-[280px]"
                    />
                    <button type="submit" className="btn-ferro shrink-0">
                      筛选
                    </button>
                  </form>

                  <button
                    ref={colPickerBtnRef}
                    type="button"
                    onClick={() => {
                      setColSearch('');
                      setColPickerOpen((prev) => !prev);
                    }}
                    className="btn-ferro shrink-0"
                    style={
                      hiddenResultCols.size > 0 || colPickerOpen
                        ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                        : undefined
                    }
                    title="快速定位列或切换列显示"
                  >
                    <Columns3 size={13} />
                    <span>列</span>
                    {hiddenResultCols.size > 0 && (
                      <span
                        className="px-1.5 py-0.5 rounded-full text-[11px] font-mono leading-none"
                        style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        {visibleResultCols.length}/{activeCols.length}
                      </span>
                    )}
                  </button>

                  {resultSortColIdx !== null && activeCols[resultSortColIdx] && (
                    <button
                      type="button"
                      onClick={() => setResultSortColIdx(null)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-mono text-[11px] border cursor-pointer shrink-0 hover:opacity-85"
                      style={{
                        borderColor: 'var(--border-strong)',
                        background: 'var(--accent-soft)',
                        color: 'var(--accent)',
                      }}
                      title="点击取消当前列排序"
                    >
                      <span>
                        排序: {activeCols[resultSortColIdx].name}{' '}
                        {resultSortDir === 'asc' ? '↑' : '↓'}
                        {(result.hasMore || result.truncated || activeStmt?.truncated)
                          ? ' (当前页)'
                          : ''}
                      </span>
                      <X size={11} />
                    </button>
                  )}

                  {resultWhereError ? (
                    <span className="text-[11px] truncate" style={{ color: 'var(--danger)' }}>
                      {resultWhereError}
                    </span>
                  ) : appliedResultWhere.trim() ? (
                    <span className="mono-num text-[11px] shrink-0" style={{ color: 'var(--accent)' }}>
                      匹配 {displayIndexedRows.length} / {activeRows.length} 行
                    </span>
                  ) : null}
                </div>

                {/* Auto Pagination or Truncation Status */}
                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  {result.paginated ? (
                    <div className="flex items-center gap-1.5">
                      <span className="mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        第 {result.page ?? 1} 页 · {result.hasMore ? '还有更多' : '已末页'}
                      </span>
                      <FerroSelect
                        value={String(queryPageSize)}
                        options={[
                          { value: '100', label: '每页 100 行' },
                          { value: '200', label: '每页 200 行' },
                          { value: '500', label: '每页 500 行' },
                          { value: '1000', label: '每页 1,000 行' },
                          { value: '5000', label: '每页 5,000 行' },
                          { value: '0', label: '不限制 (全量)' },
                        ]}
                        onChange={handlePageSizeChange}
                        compact
                        mono
                        className="min-w-[116px]"
                        title="调整每页返回行数（未显式指定 LIMIT 的 SELECT 自动分页）"
                      />
                      <button
                        type="button"
                        disabled={(result.page ?? 1) <= 1 || running}
                        onClick={() => goToResultPage((result.page ?? 1) - 1)}
                        className="btn-ferro h-[26px] py-0 px-2 disabled:opacity-40"
                        title="上一页"
                      >
                        <ChevronLeft size={13} />
                        <span>上一页</span>
                      </button>
                      <button
                        type="button"
                        disabled={!result.hasMore || running}
                        onClick={() => goToResultPage((result.page ?? 1) + 1)}
                        className="btn-ferro h-[26px] py-0 px-2 disabled:opacity-40"
                        title="下一页"
                      >
                        <span>下一页</span>
                        <ChevronRight size={13} />
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      {(activeStmt?.truncated || result.truncated) && (
                        <span
                          className="px-2 py-0.5 rounded-md font-mono text-[11px] border"
                          style={{
                            borderColor: 'var(--warning)',
                            background: 'var(--warning-soft)',
                            color: 'var(--warning)',
                          }}
                          title="为防止大结果集卡顿或内存溢出，已自动截断剩余行；可在右侧调整行数上限"
                        >
                          已安全截断，仅显示前 {activeRows.length} 行
                        </span>
                      )}
                      <FerroSelect
                        value={String(queryPageSize)}
                        options={[
                          { value: '100', label: '每页 100 行' },
                          { value: '200', label: '每页 200 行' },
                          { value: '500', label: '每页 500 行' },
                          { value: '1000', label: '每页 1,000 行' },
                          { value: '5000', label: '每页 5,000 行' },
                          { value: '0', label: '不限制 (全量)' },
                        ]}
                        onChange={handlePageSizeChange}
                        compact
                        mono
                        className="min-w-[116px]"
                        title="调整每页返回行数 / 安全截断上限（未显式指定 LIMIT 的 SELECT 自动分页）"
                      />
                    </div>
                  )}
                </div>
              </div>

              {explainAnalysis && (
                <div
                  className="px-4 py-2 border-b flex flex-wrap items-center gap-2 text-xs shrink-0"
                  style={{
                    borderColor: 'var(--border-color)',
                    background:
                      explainAnalysis.overall === 'danger'
                        ? 'var(--danger-soft)'
                        : explainAnalysis.overall === 'warning'
                          ? 'var(--warning-soft)'
                          : 'var(--success-soft)',
                  }}
                >
                  <span
                    className="inline-flex items-center gap-1.5 font-semibold shrink-0"
                    style={{
                      color:
                        explainAnalysis.overall === 'danger'
                          ? 'var(--danger)'
                          : explainAnalysis.overall === 'warning'
                            ? 'var(--warning)'
                            : 'var(--success)',
                    }}
                  >
                    {explainAnalysis.overall === 'good' ? (
                      <CheckCircle2 size={14} />
                    ) : (
                      <AlertTriangle size={14} />
                    )}
                    <span>执行计划诊断：{explainAnalysis.summaryText}</span>
                  </span>
                  {explainAnalysis.totalEstimatedRows !== null && (
                    <span
                      className="px-2 py-0.5 rounded-full font-mono text-[11px] border shrink-0"
                      style={{
                        borderColor: 'var(--border-color)',
                        background: 'var(--island-bg)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      预估扫描行数: {explainAnalysis.totalEstimatedRows.toLocaleString()}
                    </span>
                  )}
                  {explainAnalysis.findings.slice(0, 4).map((f, i) => (
                    <span
                      key={i}
                      title={f.detail}
                      className="px-2 py-0.5 rounded-md font-mono text-[11px] truncate max-w-[260px] border"
                      style={{
                        borderColor:
                          f.severity === 'danger' ? 'var(--danger)' : 'var(--warning)',
                        background: 'var(--island-bg)',
                        color:
                          f.severity === 'danger' ? 'var(--danger)' : 'var(--warning)',
                      }}
                    >
                      {f.label}
                    </span>
                  ))}
                </div>
              )}

              <div ref={resultScrollRef} className="flex-1 overflow-auto nice-scroll">
                <table
                  ref={resultTableRef}
                  className={`ferro-table ${resultColWidths ? 'has-col-widths' : ''}`}
                  style={
                    resultTotalWidth ? { width: `${resultTotalWidth}px`, minWidth: '100%' } : undefined
                  }
                >
                  {resultColWidths && (
                    <colgroup>
                      <col style={{ width: 46 }} />
                      {visibleResultColKeys.map((k) => (
                        <col key={k} style={{ width: `${resultColWidths[k] ?? 150}px` }} />
                      ))}
                    </colgroup>
                  )}
                  <thead>
                    <tr>
                      <th style={{ width: 46, textAlign: 'center' }}>#</th>
                      {visibleResultCols.map(({ col, origIdx, colKey }) => {
                        const isFlash = highlightedResultCol === colKey;
                        const isSorted = resultSortColIdx === origIdx;
                        return (
                          <th
                            key={colKey}
                            data-col-key={colKey}
                            onClick={() => {
                              if (resultJustResizedRef.current) return;
                              handleSortResultCol(origIdx);
                            }}
                            title={`${col.name} (${col.dataType}) · 点击按当前结果集排序`}
                            className="cursor-pointer hover:opacity-85 transition-colors"
                            style={
                              isFlash
                                ? { background: 'var(--accent-soft)', color: 'var(--accent)' }
                                : undefined
                            }
                          >
                            <div className="flex items-center gap-1.5 pr-2 overflow-hidden leading-none">
                              <span className="font-mono text-xs font-semibold leading-none truncate">
                                {col.name}
                              </span>
                              <span className="opacity-60 font-mono text-[11px] leading-none shrink-0">
                                {col.dataType}
                              </span>
                              {isSorted &&
                                (resultSortDir === 'asc' ? (
                                  <ArrowUp
                                    size={12}
                                    className="shrink-0"
                                    style={{ color: 'var(--accent)' }}
                                  />
                                ) : (
                                  <ArrowDown
                                    size={12}
                                    className="shrink-0"
                                    style={{ color: 'var(--accent)' }}
                                  />
                                ))}
                            </div>
                            <div
                              role="separator"
                              aria-orientation="vertical"
                              title="左右拖拽调整列宽（双击恢复自动宽度）"
                              onMouseDown={(e) => startResultColResize(colKey, e)}
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                resetResultColWidths();
                              }}
                              className="col-resize-handle"
                            />
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {resultVirtTopPad > 0 && (
                      <tr aria-hidden="true" className="pointer-events-none">
                        <td
                          colSpan={visibleResultCols.length + 1}
                          style={{ height: `${resultVirtTopPad}px`, padding: 0, border: 'none' }}
                        />
                      </tr>
                    )}
                    {displayIndexedRows
                      .slice(resultVirtStart, resultVirtEnd)
                      .map(({ row: r, origIdx }, virtOffset) => {
                        const viewIdx = resultVirtStart + virtOffset;
                        const rowNumber =
                          result.paginated &&
                          result.page &&
                          result.pageSize &&
                          !appliedResultWhere.trim() &&
                          resultSortColIdx === null
                            ? (result.page - 1) * result.pageSize + viewIdx + 1
                            : viewIdx + 1;
                        const isSelected = selectedResultRows.has(origIdx);
                        const sev = explainAnalysis?.rowSeverities[origIdx];
                        const rowBg = isSelected
                          ? 'var(--accent-soft)'
                          : sev === 'danger'
                            ? 'var(--danger-soft)'
                            : sev === 'warning'
                              ? 'var(--warning-soft)'
                              : undefined;
                        return (
                          <tr
                            key={origIdx}
                            onClick={(e) => handleRowClick(viewIdx, origIdx, e)}
                            style={rowBg ? { background: rowBg } : undefined}
                          >
                            <td
                              className="mono-num text-center select-none cursor-pointer"
                              style={{
                                color: isSelected
                                  ? 'var(--accent)'
                                  : sev === 'danger'
                                    ? 'var(--danger)'
                                    : sev === 'warning'
                                      ? 'var(--warning)'
                                      : sev === 'good'
                                        ? 'var(--success)'
                                        : 'var(--text-muted)',
                                background: rowBg ?? 'var(--island-bg)',
                                fontWeight: isSelected || sev === 'danger' ? 600 : undefined,
                                boxShadow:
                                  sev === 'danger'
                                    ? 'inset 3px 0 0 var(--danger)'
                                    : sev === 'warning'
                                      ? 'inset 3px 0 0 var(--warning)'
                                      : sev === 'good'
                                        ? 'inset 3px 0 0 var(--success)'
                                        : undefined,
                              }}
                              onContextMenu={(e) =>
                                handleRowContextMenu(viewIdx, origIdx, 0, r[0] ?? null, e)
                              }
                            >
                              {rowNumber}
                            </td>
                            {visibleResultCols.map(({ col, origIdx: cIdx, colKey }) => {
                              const cell = r[cIdx] ?? null;
                              return (
                                <td
                                  key={colKey}
                                  className={`cursor-pointer select-none ${typeof cell === 'number' ? 'mono-num' : ''}`}
                                  style={{
                                    color: cell === null ? 'var(--text-muted)' : 'var(--text-primary)',
                                    background: rowBg,
                                  }}
                                  title="单击选行 · Ctrl/Shift 多选 · 右键菜单 · 双击看详情"
                                  onContextMenu={(e) => handleRowContextMenu(viewIdx, origIdx, cIdx, cell, e)}
                                  onDoubleClick={(e) => {
                                    e.stopPropagation();
                                    setResultCellDetail({
                                      colName: col.name ?? `col_${cIdx + 1}`,
                                      dataType: col.dataType,
                                      value: cell,
                                    });
                                  }}
                                >
                                  {cell === null
                                    ? 'NULL'
                                    : typeof cell === 'object'
                                      ? JSON.stringify(cell)
                                      : String(cell)}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    {resultVirtBottomPad > 0 && (
                      <tr aria-hidden="true" className="pointer-events-none">
                        <td
                          colSpan={visibleResultCols.length + 1}
                          style={{ height: `${resultVirtBottomPad}px`, padding: 0, border: 'none' }}
                        />
                      </tr>
                    )}
                    {displayIndexedRows.length === 0 && (
                      <tr>
                        <td
                          colSpan={visibleResultCols.length + 1}
                          className="text-center py-8 text-xs"
                          style={{ color: resultWhereError ? 'var(--danger)' : 'var(--text-muted)' }}
                        >
                          {resultWhereError
                            ? `过滤条件有误：${resultWhereError}`
                            : activeRows.length === 0
                              ? '查询返回 0 行'
                              : '没有匹配当前过滤条件的结果行'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div className="p-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {result ? activeMsg : '尚未运行查询，按 Ctrl+Enter 或点击「运行」开始执行'}
            </div>
          )}
        </div>
      )}

      {subTab === 'messages' && (
        <div className="flex-1 overflow-auto nice-scroll p-4 font-mono text-xs space-y-1.5">
          {messages.map((m, i) => (
            <div
              key={i}
              style={{
                color: m.includes('[ERROR]')
                  ? 'var(--danger)'
                  : m.includes('[OK]')
                    ? 'var(--success)'
                    : 'var(--text-secondary)',
              }}
            >
              {m}
            </div>
          ))}
        </div>
      )}

      {subTab === 'history' && (
        <div className="flex-1 overflow-auto nice-scroll p-3 space-y-2">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={async () => {
                await api.clearQueryHistory();
                setHistoryList([]);
              }}
              className="btn-ferro"
            >
              <Trash2 size={12} />
              <span>清空历史</span>
            </button>
          </div>
          {historyList.map((h) => (
            <div
              key={h.id}
              onClick={() => setEditorDoc(h.sql)}
              className="p-2.5 rounded-xl border flex items-center justify-between gap-3 text-xs cursor-pointer transition hover:opacity-90"
              style={{ background: 'var(--island-bg)', borderColor: 'var(--border-color)' }}
              title="点击回填到编辑器"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono" style={{ color: 'var(--text-muted)' }}>
                    {h.executedAt.slice(11, 19)}
                  </span>
                  <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                    {h.connectionName}
                  </span>
                  <span
                    className="px-1.5 rounded font-mono text-xs"
                    style={{
                      background: h.success ? 'var(--success-soft)' : 'var(--danger-soft)',
                      color: h.success ? 'var(--success)' : 'var(--danger)',
                    }}
                  >
                    {h.success ? `${h.rowCount} 行` : '失败'}
                  </span>
                </div>
                <div className="font-mono truncate">{h.sql}</div>
              </div>
              <span className="mono-num shrink-0" style={{ color: 'var(--text-secondary)' }}>
                {h.executionMs}ms
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Result Table Row Context Menu */}
      {rowCtxMenu &&
        createPortal(
          <div
            ref={rowCtxMenuRef}
            className="fixed z-[160] min-w-[200px] py-1.5 rounded-xl border shadow-2xl text-xs select-none"
            style={{
              left: `${rowCtxMenu.x}px`,
              top: `${rowCtxMenu.y}px`,
              background: 'var(--island-bg)',
              borderColor: 'var(--border-strong)',
              backdropFilter: 'blur(18px)',
              color: 'var(--text-primary)',
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <div
              className="px-3 py-1 text-[11px] border-b mb-1 flex items-center justify-between gap-2"
              style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
            >
              <span>已选中 {Math.max(1, selectedResultRows.size)} 行</span>
              <span className="font-mono truncate max-w-[96px]">
                {activeCols[rowCtxMenu.colIdx]?.name ?? `col_${rowCtxMenu.colIdx + 1}`}
              </span>
            </div>

            <button
              type="button"
              onClick={() => {
                const cell = rowCtxMenu.cell;
                setRowCtxMenu(null);
                void copySingleCell(cell);
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--accent)' }} />
              <span>复制单元格内容</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const { colIdx, cell } = rowCtxMenu;
                const colMeta = activeCols[colIdx];
                setRowCtxMenu(null);
                setResultCellDetail({
                  colName: colMeta?.name ?? `col_${colIdx + 1}`,
                  dataType: colMeta?.dataType,
                  value: cell,
                });
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Maximize2 size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>查看单元格详情</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copyResultRows('tsv');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--accent)' }} />
              <span>复制为 TSV (Excel)</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copyResultRows('json');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>复制为 JSON</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copyResultRows('md');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>复制为 Markdown 表格</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                void copyResultRows('insert');
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <Copy size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>复制为 INSERT SQL</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                setSelectedResultRows(new Set(displayIndexedRows.map((i) => i.origIdx)));
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <CheckSquare size={12} style={{ color: 'var(--text-secondary)' }} />
              <span>全选当前结果 ({displayIndexedRows.length})</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setRowCtxMenu(null);
                setSelectedResultRows(new Set());
                lastSelectedRowPosRef.current = null;
              }}
              className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
            >
              <X size={12} />
              <span>取消选中</span>
            </button>
          </div>,
          document.querySelector('.ferro-shell') ?? document.body,
        )}

      {/* SQL Editor Context Menu */}
      {editorCtxMenu &&
        createPortal(
          <div
            ref={editorCtxMenuRef}
            className="fixed z-[160] min-w-[220px] py-1.5 rounded-xl border shadow-2xl text-xs select-none"
            style={{
              left: `${editorCtxMenu.x}px`,
              top: `${editorCtxMenu.y}px`,
              background: 'var(--island-bg)',
              borderColor: 'var(--border-strong)',
              backdropFilter: 'blur(18px)',
              color: 'var(--text-primary)',
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              type="button"
              disabled={running || !editorCtxMenu.hasDoc}
              onClick={() => {
                setEditorCtxMenu(null);
                void runSql();
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2">
                <Play size={12} style={{ color: 'var(--accent)' }} />
                <span>{editorCtxMenu.hasSelection ? '运行选中 SQL' : '运行 SQL'}</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+Enter</span>
            </button>

            <button
              type="button"
              disabled={!editorCtxMenu.hasDoc}
              onClick={() => {
                setEditorCtxMenu(null);
                formatSqlDocument();
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2">
                <Sparkles size={12} style={{ color: 'var(--text-secondary)' }} />
                <span>{editorCtxMenu.hasSelection ? '格式化选中 SQL' : '格式化 SQL'}</span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setEditorCtxMenu(null);
                const view = viewRef.current;
                if (view) {
                  view.focus();
                  openSearchPanel(view);
                }
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Search size={12} style={{ color: 'var(--accent)' }} />
                <span>查找 / 替换</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+F</span>
            </button>

            <button
              type="button"
              disabled={!editorCtxMenu.hasDoc}
              onClick={() => {
                setEditorCtxMenu(null);
                const view = viewRef.current;
                if (view) {
                  toggleComment(view);
                  view.focus();
                }
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2">
                <MessageSquareCode size={12} style={{ color: 'var(--text-secondary)' }} />
                <span>注释 / 取消注释</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+/</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              onClick={() => {
                setEditorCtxMenu(null);
                const view = viewRef.current;
                if (view) {
                  undo(view);
                  view.focus();
                }
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Undo2 size={12} style={{ color: 'var(--text-secondary)' }} />
                <span>撤销</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+Z</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setEditorCtxMenu(null);
                const view = viewRef.current;
                if (view) {
                  redo(view);
                  view.focus();
                }
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Redo2 size={12} style={{ color: 'var(--text-secondary)' }} />
                <span>重做</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+Y</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              disabled={!editorCtxMenu.hasSelection}
              onClick={() => {
                setEditorCtxMenu(null);
                void handleEditorCut();
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2">
                <Scissors size={12} style={{ color: 'var(--text-secondary)' }} />
                <span>剪切</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+X</span>
            </button>

            <button
              type="button"
              disabled={!editorCtxMenu.hasSelection}
              onClick={() => {
                setEditorCtxMenu(null);
                void handleEditorCopy();
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2">
                <Copy size={12} style={{ color: 'var(--accent)' }} />
                <span>复制</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+C</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setEditorCtxMenu(null);
                void handleEditorPaste();
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <ClipboardPaste size={12} style={{ color: 'var(--text-secondary)' }} />
                <span>粘贴</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+V</span>
            </button>

            <button
              type="button"
              disabled={!editorCtxMenu.hasDoc}
              onClick={() => {
                setEditorCtxMenu(null);
                const view = viewRef.current;
                if (view) {
                  selectAll(view);
                  view.focus();
                }
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2">
                <CheckSquare size={12} style={{ color: 'var(--text-secondary)' }} />
                <span>全选</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+A</span>
            </button>

            <div className="my-1 border-t" style={{ borderColor: 'var(--border-color)' }} />

            <button
              type="button"
              disabled={!editorCtxMenu.hasDoc}
              onClick={() => {
                setEditorCtxMenu(null);
                handleTriggerSaveScript();
              }}
              className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-4 hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2">
                <BookmarkPlus size={12} style={{ color: 'var(--accent)' }} />
                <span>{scriptId ? '保存修改' : '保存脚本'}</span>
              </span>
              <span className="text-[11px] font-mono opacity-60">Ctrl+S</span>
            </button>
          </div>,
          document.querySelector('.ferro-shell') ?? document.body,
        )}

      {/* Column Locator & Visibility Picker Portal */}
      {colPickerOpen &&
        colPickerCoords &&
        createPortal(
          <div
            ref={colPickerMenuRef}
            style={{
              position: 'fixed',
              zIndex: 9999,
              top: colPickerCoords.top,
              left: colPickerCoords.left,
              width: 310,
              borderRadius: '12px',
              background: 'var(--surface-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--island-shadow)',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
              overflow: 'hidden',
            }}
          >
            <div className="p-2 border-b" style={{ borderColor: 'var(--border-color)' }}>
              <div className="relative">
                <input
                  autoFocus
                  type="text"
                  value={colSearch}
                  onChange={(e) => setColSearch(e.target.value)}
                  placeholder="搜索字段名 / 类型定位..."
                  className="input-ferro w-full pl-7 font-mono"
                />
                <Search
                  size={12}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  style={{ color: 'var(--text-muted)' }}
                />
              </div>
            </div>

            <div className="nice-scroll p-1" style={{ maxHeight: 280, overflowY: 'auto' }}>
              {filteredPickerCols.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  未找到匹配字段
                </div>
              ) : (
                filteredPickerCols.map(({ col, colKey }) => {
                  const visible = !hiddenResultCols.has(colKey);
                  return (
                    <div
                      key={colKey}
                      className="w-full rounded-[7px] px-2 py-1.5 flex items-center gap-2 text-xs hover:bg-[var(--surface-hover)]"
                    >
                      <input
                        type="checkbox"
                        checked={visible}
                        onChange={() => toggleResultColumnVisibility(colKey)}
                        title={visible ? '隐藏此列' : '显示此列'}
                      />
                      <button
                        type="button"
                        onClick={() => jumpToResultColumn(colKey)}
                        className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
                        title={`${col.name} (${col.dataType})`}
                      >
                        <span className="truncate font-mono" style={{ color: 'var(--text-primary)' }}>
                          {col.name}
                        </span>
                        <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-muted)' }}>
                          {col.dataType}
                        </span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div
              className="px-2.5 py-1.5 border-t flex items-center justify-between text-[11px]"
              style={{
                borderColor: 'var(--border-color)',
                background: 'var(--island-bg)',
                color: 'var(--text-muted)',
              }}
            >
              <span>点击列名横向定位</span>
              <button
                type="button"
                disabled={hiddenResultCols.size === 0}
                onClick={() => setHiddenResultCols(new Set())}
                className="cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed font-medium"
                style={{ color: 'var(--accent)' }}
              >
                全部显示
              </button>
            </div>
          </div>,
          document.querySelector('.ferro-shell') ?? document.body,
        )}

      {/* Read-only Cell Detail Modal for SQL Query Results */}
      <CellDetailModal
        open={resultCellDetail !== null}
        readOnly
        columnName={resultCellDetail?.colName ?? ''}
        dataType={resultCellDetail?.dataType}
        initialValue={resultCellDetail?.value ?? null}
        onClose={() => setResultCellDetail(null)}
        onNotify={onNotify}
      />
    </div>
  );
};
