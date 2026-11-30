import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Braces,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Database,
  Folder,
  FolderOpen,
  List,
  ListTree,
  Minimize2,
  Plus,
  RefreshCw,
  Save,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/tauri';
import { copyTextToClipboard } from '../utils/clipboard';
import { FerroSelect } from './FerroSelect';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  RedisKeyDetail,
  RedisKeyItem,
} from '../types/ferro';

type SupportedRedisType = 'STRING' | 'HASH' | 'LIST' | 'SET' | 'ZSET';

interface HashPairRow {
  field: string;
  value: string;
}

interface ZsetRow {
  member: string;
  score: string;
}

interface RedisEditSnapshot {
  keyName: string;
  ttl: string;
  stringVal: string;
  hashRows: HashPairRow[];
  listRows: string[];
  zsetRows: ZsetRow[];
}

const REDIS_TYPE_OPTIONS: { value: SupportedRedisType; label: string; description: string }[] = [
  { value: 'STRING', label: 'STRING', description: '字符串' },
  { value: 'HASH', label: 'HASH', description: '哈希表' },
  { value: 'LIST', label: 'LIST', description: '列表' },
  { value: 'SET', label: 'SET', description: '集合' },
  { value: 'ZSET', label: 'ZSET', description: '有序集合' },
];

const SUPPORTED_TYPES = new Set<string>(['STRING', 'HASH', 'LIST', 'SET', 'ZSET']);

function hasRedisGlob(raw: string): boolean {
  return /[*?[\]]/.test(raw);
}

function normalizeRedisSearchPattern(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '*';
  return hasRedisGlob(trimmed) ? trimmed : `*${trimmed}*`;
}

function matchesRedisPattern(key: string, rawInput: string): boolean {
  const trimmed = rawInput.trim();
  if (!trimmed) return true;
  if (!hasRedisGlob(trimmed)) {
    return key.toLowerCase().includes(trimmed.toLowerCase());
  }
  const escaped = trimmed.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(key);
  } catch {
    return key.toLowerCase().includes(trimmed.toLowerCase());
  }
}

function renderHighlightedKey(key: string, rawQuery: string): React.ReactNode {
  const token = rawQuery.trim().replace(/[*?[\]]+/g, '');
  if (!token) return key;
  const idx = key.toLowerCase().indexOf(token.toLowerCase());
  if (idx < 0) return key;
  return (
    <>
      {key.slice(0, idx)}
      <span className="font-bold" style={{ color: 'var(--accent)' }}>
        {key.slice(idx, idx + token.length)}
      </span>
      {key.slice(idx + token.length)}
    </>
  );
}

const REDIS_VIEW_MODE_STORAGE_KEY = 'ferrodb_redis_view_mode';

interface JsonAnalysis {
  kind: 'empty' | 'json' | 'invalid-json' | 'text';
  pretty?: string;
  minified?: string;
}

function analyzeJsonValue(raw: string): JsonAnalysis {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'empty' };
  const looksStructured = trimmed.startsWith('{') || trimmed.startsWith('[');
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null) {
      return {
        kind: 'json',
        pretty: JSON.stringify(parsed, null, 2),
        minified: JSON.stringify(parsed),
      };
    }
    return { kind: 'text' };
  } catch {
    return { kind: looksStructured ? 'invalid-json' : 'text' };
  }
}

interface RedisTreeFolder {
  kind: 'folder';
  path: string;
  label: string;
  totalKeys: number;
  children: RedisTreeNode[];
}

interface RedisTreeLeaf {
  kind: 'leaf';
  label: string;
  item: RedisKeyItem;
}

type RedisTreeNode = RedisTreeFolder | RedisTreeLeaf;

function buildRedisKeyTree(items: RedisKeyItem[]): RedisTreeNode[] {
  interface MutableFolder {
    path: string;
    label: string;
    folders: Map<string, MutableFolder>;
    leaves: RedisTreeLeaf[];
  }

  const root: MutableFolder = { path: '', label: '', folders: new Map(), leaves: [] };

  for (const item of items) {
    const parts = item.key.split(':');
    if (parts.length <= 1) {
      root.leaves.push({ kind: 'leaf', label: item.key, item });
      continue;
    }
    let cur = root;
    let curPath = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i] || '(empty)';
      curPath = curPath ? `${curPath}:${parts[i]}` : parts[i];
      let nextFolder = cur.folders.get(seg);
      if (!nextFolder) {
        nextFolder = {
          path: curPath,
          label: seg,
          folders: new Map(),
          leaves: [],
        };
        cur.folders.set(seg, nextFolder);
      }
      cur = nextFolder;
    }
    const leafSeg = parts[parts.length - 1] || '(empty)';
    cur.leaves.push({ kind: 'leaf', label: leafSeg, item });
  }

  const finalize = (node: MutableFolder): { nodes: RedisTreeNode[]; total: number } => {
    const folderNodes: RedisTreeFolder[] = [];
    let total = node.leaves.length;

    const sortedFolders = Array.from(node.folders.values()).sort((a, b) =>
      a.label.localeCompare(b.label),
    );
    for (const f of sortedFolders) {
      const sub = finalize(f);
      total += sub.total;
      folderNodes.push({
        kind: 'folder',
        path: f.path,
        label: f.label,
        totalKeys: sub.total,
        children: sub.nodes,
      });
    }

    const sortedLeaves = node.leaves
      .slice()
      .sort((a, b) => a.item.key.localeCompare(b.item.key));

    return {
      nodes: [...folderNodes, ...sortedLeaves],
      total,
    };
  };

  return finalize(root).nodes;
}

function collectFolderPaths(nodes: RedisTreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.kind === 'folder') {
      out.push(n.path);
      collectFolderPaths(n.children, out);
    }
  }
  return out;
}

interface StructuredEditorProps {
  keyType: SupportedRedisType;
  strVal: string;
  onStrValChange: (v: string) => void;
  hashRows: HashPairRow[];
  onHashRowsChange: (rows: HashPairRow[]) => void;
  listRows: string[];
  onListRowsChange: (rows: string[]) => void;
  zsetRows: ZsetRow[];
  onZsetRowsChange: (rows: ZsetRow[]) => void;
  compact?: boolean;
  onNotify?: (msg: string, isError?: boolean) => void;
}

const StructuredRedisValueEditor: React.FC<StructuredEditorProps> = ({
  keyType,
  strVal,
  onStrValChange,
  hashRows,
  onHashRowsChange,
  listRows,
  onListRowsChange,
  zsetRows,
  onZsetRowsChange,
  compact = false,
  onNotify,
}) => {
  const [stringViewMode, setStringViewMode] = useState<'edit' | 'preview'>('edit');
  const jsonInfo = useMemo(
    () => (keyType === 'STRING' && !compact ? analyzeJsonValue(strVal) : null),
    [keyType, compact, strVal],
  );

  if (keyType === 'STRING') {
    if (compact) {
      return (
        <textarea
          value={strVal}
          onChange={(e) => onStrValChange(e.target.value)}
          placeholder="输入 String 值..."
          spellCheck={false}
          className="w-full font-mono text-xs outline-none nice-scroll h-32 p-3 rounded-xl border resize-y"
          style={{
            background: 'var(--surface-bg)',
            borderColor: 'var(--border-color)',
            color: 'var(--text-primary)',
          }}
        />
      );
    }

    const badgeLabel =
      jsonInfo?.kind === 'json'
        ? 'JSON 有效'
        : jsonInfo?.kind === 'invalid-json'
          ? 'JSON 格式有误'
          : jsonInfo?.kind === 'empty'
            ? '空字符串'
            : '纯文本';
    const badgeColor =
      jsonInfo?.kind === 'json'
        ? 'var(--success)'
        : jsonInfo?.kind === 'invalid-json'
          ? 'var(--danger)'
          : 'var(--text-muted)';
    const badgeBg =
      jsonInfo?.kind === 'json'
        ? 'var(--success-soft)'
        : jsonInfo?.kind === 'invalid-json'
          ? 'var(--danger-soft)'
          : 'var(--surface-hover)';

    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div
          className="px-3.5 py-1.5 border-b flex items-center justify-between gap-2 flex-wrap text-xs shrink-0"
          style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
        >
          <div className="flex items-center gap-2">
            <span
              className="px-2 py-0.5 rounded font-mono text-[11px] font-semibold"
              style={{ background: badgeBg, color: badgeColor }}
            >
              {badgeLabel}
            </span>
            <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {strVal.length} 字符
            </span>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <div
              className="inline-flex items-center p-0.5 rounded-lg border text-[11px]"
              style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
            >
              <button
                type="button"
                onClick={() => setStringViewMode('edit')}
                className="px-2 py-0.5 rounded-md cursor-pointer font-medium transition"
                style={{
                  background: stringViewMode === 'edit' ? 'var(--accent-soft)' : 'transparent',
                  color: stringViewMode === 'edit' ? 'var(--accent)' : 'var(--text-muted)',
                }}
              >
                编辑
              </button>
              <button
                type="button"
                disabled={jsonInfo?.kind !== 'json'}
                onClick={() => setStringViewMode('preview')}
                className="px-2 py-0.5 rounded-md cursor-pointer font-medium transition disabled:opacity-40 disabled:cursor-not-allowed"
                style={{
                  background: stringViewMode === 'preview' ? 'var(--accent-soft)' : 'transparent',
                  color: stringViewMode === 'preview' ? 'var(--accent)' : 'var(--text-muted)',
                }}
                title={jsonInfo?.kind === 'json' ? '只读 JSON 格式化预览' : '仅在内容为合法 JSON 时可用'}
              >
                JSON 预览
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                if (jsonInfo?.pretty) {
                  onStrValChange(jsonInfo.pretty);
                } else {
                  onNotify?.('当前内容不是可格式化的 JSON', true);
                }
              }}
              className="btn-ferro py-1 px-2 text-[11px]"
              title="原地格式化为缩进 JSON"
            >
              <Braces size={11} />
              <span>格式化</span>
            </button>

            <button
              type="button"
              onClick={() => {
                if (jsonInfo?.minified) {
                  onStrValChange(jsonInfo.minified);
                  setStringViewMode('edit');
                } else {
                  onNotify?.('当前内容不是可压缩的 JSON', true);
                }
              }}
              className="btn-ferro py-1 px-2 text-[11px]"
              title="压缩为单行 JSON"
            >
              <Minimize2 size={11} />
              <span>压缩</span>
            </button>

            <button
              type="button"
              onClick={async () => {
                const ok = await copyTextToClipboard(
                  stringViewMode === 'preview' && jsonInfo?.pretty ? jsonInfo.pretty : strVal,
                );
                if (ok) onNotify?.('已复制 Value 内容');
                else onNotify?.('复制失败，请检查剪贴板权限', true);
              }}
              className="btn-ferro py-1 px-2 text-[11px]"
            >
              <Copy size={11} />
              <span>复制</span>
            </button>
          </div>
        </div>

        {stringViewMode === 'preview' && jsonInfo?.pretty ? (
          <pre
            className="flex-1 overflow-auto nice-scroll p-4 m-0 font-mono text-xs leading-6 select-text cursor-text whitespace-pre-wrap"
            style={{ color: 'var(--text-primary)' }}
          >
            {jsonInfo.pretty}
          </pre>
        ) : (
          <textarea
            value={strVal}
            onChange={(e) => onStrValChange(e.target.value)}
            placeholder="输入 String 值..."
            spellCheck={false}
            className="flex-1 p-4 w-full font-mono text-xs leading-6 outline-none nice-scroll resize-none bg-transparent"
            style={{ color: 'var(--text-primary)' }}
          />
        )}
      </div>
    );
  }

  if (keyType === 'HASH') {
    return (
      <div className={compact ? 'space-y-2' : 'flex-1 overflow-auto nice-scroll p-4 space-y-2.5'}>
        <div className="space-y-1.5">
          {hashRows.map((row, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <input
                type="text"
                value={row.field}
                onChange={(e) =>
                  onHashRowsChange(
                    hashRows.map((r, i) => (i === idx ? { ...r, field: e.target.value } : r)),
                  )
                }
                placeholder="Field 字段名"
                className="input-ferro font-mono w-44 py-1.5"
              />
              <input
                type="text"
                value={row.value}
                onChange={(e) =>
                  onHashRowsChange(
                    hashRows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                  )
                }
                placeholder="Value 字段值"
                className="input-ferro font-mono flex-1 py-1.5"
              />
              <button
                type="button"
                disabled={hashRows.length <= 1}
                onClick={() => onHashRowsChange(hashRows.filter((_, i) => i !== idx))}
                className="p-1.5 rounded-lg cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                style={{ color: 'var(--danger)' }}
                title="删除字段"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => onHashRowsChange([...hashRows, { field: '', value: '' }])}
          className="btn-ferro"
        >
          <Plus size={12} />
          <span>添加字段</span>
        </button>
      </div>
    );
  }

  if (keyType === 'LIST' || keyType === 'SET') {
    const label = keyType === 'LIST' ? '元素' : '成员';
    return (
      <div className={compact ? 'space-y-2' : 'flex-1 overflow-auto nice-scroll p-4 space-y-2.5'}>
        <div className="space-y-1.5">
          {listRows.map((item, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <span
                className="mono-num text-[11px] w-8 text-right shrink-0"
                style={{ color: 'var(--text-muted)' }}
              >
                #{idx}
              </span>
              <input
                type="text"
                value={item}
                onChange={(e) =>
                  onListRowsChange(listRows.map((v, i) => (i === idx ? e.target.value : v)))
                }
                placeholder={`输入${label}值`}
                className="input-ferro font-mono flex-1 py-1.5"
              />
              <button
                type="button"
                disabled={listRows.length <= 1}
                onClick={() => onListRowsChange(listRows.filter((_, i) => i !== idx))}
                className="p-1.5 rounded-lg cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
                style={{ color: 'var(--danger)' }}
                title={`删除${label}`}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => onListRowsChange([...listRows, ''])}
          className="btn-ferro"
        >
          <Plus size={12} />
          <span>添加{label}</span>
        </button>
      </div>
    );
  }

  // ZSET
  return (
    <div className={compact ? 'space-y-2' : 'flex-1 overflow-auto nice-scroll p-4 space-y-2.5'}>
      <div className="space-y-1.5">
        {zsetRows.map((row, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <input
              type="text"
              value={row.score}
              onChange={(e) =>
                onZsetRowsChange(
                  zsetRows.map((r, i) => (i === idx ? { ...r, score: e.target.value } : r)),
                )
              }
              placeholder="Score 分值"
              className="input-ferro font-mono w-28 py-1.5"
            />
            <input
              type="text"
              value={row.member}
              onChange={(e) =>
                onZsetRowsChange(
                  zsetRows.map((r, i) => (i === idx ? { ...r, member: e.target.value } : r)),
                )
              }
              placeholder="Member 成员"
              className="input-ferro font-mono flex-1 py-1.5"
            />
            <button
              type="button"
              disabled={zsetRows.length <= 1}
              onClick={() => onZsetRowsChange(zsetRows.filter((_, i) => i !== idx))}
              className="p-1.5 rounded-lg cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
              style={{ color: 'var(--danger)' }}
              title="删除成员"
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        onClick={() => onZsetRowsChange([...zsetRows, { member: '', score: '0' }])}
        className="btn-ferro"
      >
        <Plus size={12} />
        <span>添加成员</span>
      </button>
    </div>
  );
};

interface RedisBrowserViewProps {
  tabId: string;
  conn: ConnectionConfig;
  database?: string;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const RedisBrowserView: React.FC<RedisBrowserViewProps> = ({
  tabId,
  conn,
  database,
  onMetricsChange,
  onNotify,
}) => {
  const dbIndex = useMemo(() => {
    const raw = (database ?? conn.database ?? 'db0').trim();
    const cleaned = raw.replace(/^db/i, '');
    const parsed = Number.parseInt(cleaned, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }, [database, conn.database]);

  const [pattern, setPattern] = useState('');
  const activeScanPatternRef = useRef('*');
  const knownKeysRef = useRef<Map<string, RedisKeyItem>>(new Map());
  const [keys, setKeys] = useState<RedisKeyItem[]>([]);
  const [scanCursor, setScanCursor] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);

  // Live Key search autocomplete dropdown
  const [searchFocused, setSearchFocused] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestItems, setSuggestItems] = useState<RedisKeyItem[]>([]);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [suggestHighlightIdx, setSuggestHighlightIdx] = useState(-1);
  const [suggestCoords, setSuggestCoords] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const suggestMenuRef = useRef<HTMLDivElement | null>(null);
  const keyListRef = useRef<HTMLDivElement | null>(null);

  // Edit existing key state
  const [editKeyName, setEditKeyName] = useState('');
  const [editTtl, setEditTtl] = useState('');
  const [editStringVal, setEditStringVal] = useState('');
  const [editHashRows, setEditHashRows] = useState<HashPairRow[]>([{ field: '', value: '' }]);
  const [editListRows, setEditListRows] = useState<string[]>(['']);
  const [editZsetRows, setEditZsetRows] = useState<ZsetRow[]>([{ member: '', score: '0' }]);
  const [origSnapshot, setOrigSnapshot] = useState<RedisEditSnapshot | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Key view mode (flat list vs colon-grouped tree)
  const [keyViewMode, setKeyViewMode] = useState<'list' | 'tree'>(() =>
    localStorage.getItem(REDIS_VIEW_MODE_STORAGE_KEY) === 'tree' ? 'tree' : 'list',
  );
  const [expandedTreePaths, setExpandedTreePaths] = useState<Set<string>>(() => new Set());

  // CLI terminal state + collapsible height + command history
  const [cliInput, setCliInput] = useState('');
  const [cliLogs, setCliLogs] = useState<{ cmd: string; out: string; ms: number }[]>([]);
  const [cliHeight, setCliHeight] = useState(148);
  const [cliCollapsed, setCliCollapsed] = useState(false);
  const [cliHistoryIdx, setCliHistoryIdx] = useState(-1);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(false);

  // Create key modal state
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [newKeyType, setNewKeyType] = useState<SupportedRedisType>('STRING');
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyTtl, setNewKeyTtl] = useState('');
  const [newStringVal, setNewStringVal] = useState('');
  const [newHashRows, setNewHashRows] = useState<HashPairRow[]>([{ field: '', value: '' }]);
  const [newListRows, setNewListRows] = useState<string[]>(['']);
  const [newZsetRows, setNewZsetRows] = useState<ZsetRow[]>([{ member: '', score: '0' }]);
  const [creatingKey, setCreatingKey] = useState(false);

  const scanKeys = useCallback(
    async (overrideRawPattern?: string) => {
      const effectiveRaw = overrideRawPattern !== undefined ? overrideRawPattern : pattern;
      const scanPat = normalizeRedisSearchPattern(effectiveRaw);
      activeScanPatternRef.current = scanPat;
      setLoading(true);
      try {
        const page = await api.redisScanKeys(conn.id, scanPat, 150, 0, dbIndex);
        for (const item of page.items) {
          knownKeysRef.current.set(item.key, item);
        }
        setKeys(page.items);
        setScanCursor(page.cursor);
        setHasMore(page.hasMore);
        if (page.items.length > 0) {
          setSelectedKey((prev) =>
            prev && page.items.some((item) => item.key === prev) ? prev : page.items[0].key,
          );
        } else {
          setSelectedKey(null);
        }
      } catch (err) {
        onNotify(`Redis SCAN 失败: ${String(err)}`, true);
      } finally {
        setLoading(false);
      }
    },
    [conn.id, pattern, dbIndex, onNotify],
  );

  const loadMoreKeys = useCallback(async () => {
    if (!hasMore || loadingMore || scanCursor === 0) return;
    setLoadingMore(true);
    try {
      const page = await api.redisScanKeys(
        conn.id,
        activeScanPatternRef.current,
        150,
        scanCursor,
        dbIndex,
      );
      for (const item of page.items) {
        knownKeysRef.current.set(item.key, item);
      }
      setKeys((prev) => {
        const merged = new Map<string, RedisKeyItem>();
        for (const item of prev) merged.set(item.key, item);
        for (const item of page.items) merged.set(item.key, item);
        return Array.from(merged.values()).sort((a, b) => a.key.localeCompare(b.key));
      });
      setScanCursor(page.cursor);
      setHasMore(page.hasMore);
    } catch (err) {
      onNotify(`Redis 加载更多失败: ${String(err)}`, true);
    } finally {
      setLoadingMore(false);
    }
  }, [conn.id, dbIndex, hasMore, loadingMore, scanCursor, onNotify]);

  useEffect(() => {
    knownKeysRef.current = new Map();
    activeScanPatternRef.current = '*';
    setPattern('');
    setSuggestItems([]);
    setSuggestOpen(false);
    setSelectedKey(null);
    setDetail(null);
    setKeys([]);
    setScanCursor(0);
    setHasMore(false);
    void scanKeys('');
    // Only re-initialize automatically when connection or database index changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.id, dbIndex]);

  const computeLocalSuggestions = useCallback((rawInput: string): RedisKeyItem[] => {
    const trimmed = rawInput.trim().toLowerCase();
    const matched = Array.from(knownKeysRef.current.values()).filter((item) =>
      matchesRedisPattern(item.key, rawInput),
    );
    matched.sort((a, b) => {
      if (trimmed && !hasRedisGlob(trimmed)) {
        const aStarts = a.key.toLowerCase().startsWith(trimmed) ? 0 : 1;
        const bStarts = b.key.toLowerCase().startsWith(trimmed) ? 0 : 1;
        if (aStarts !== bStarts) return aStarts - bStarts;
      }
      return a.key.localeCompare(b.key);
    });
    return matched.slice(0, 15);
  }, []);

  useEffect(() => {
    if (!searchFocused) {
      setSuggestOpen(false);
      return;
    }

    const trimmed = pattern.trim();
    const localMatches = computeLocalSuggestions(pattern);
    setSuggestItems(localMatches);
    setSuggestHighlightIdx(-1);

    if (!trimmed) {
      setSuggestLoading(false);
      setSuggestOpen(localMatches.length > 0);
      return;
    }

    setSuggestOpen(true);
    let cancelled = false;
    setSuggestLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const page = await api.redisScanKeys(
          conn.id,
          normalizeRedisSearchPattern(trimmed),
          40,
          0,
          dbIndex,
        );
        if (cancelled) return;
        for (const item of page.items) {
          knownKeysRef.current.set(item.key, item);
        }
        const merged = computeLocalSuggestions(trimmed);
        setSuggestItems(merged);
      } catch {
        // Keep local suggestions if background scan fails
      } finally {
        if (!cancelled) setSuggestLoading(false);
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchFocused, pattern, conn.id, dbIndex, computeLocalSuggestions]);

  useLayoutEffect(() => {
    if (!suggestOpen || !searchWrapRef.current) return;
    const rect = searchWrapRef.current.getBoundingClientRect();
    setSuggestCoords({
      top: rect.bottom + 6,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 348)),
      width: Math.max(rect.width, 320),
    });
  }, [suggestOpen, suggestItems.length, pattern]);

  useEffect(() => {
    if (!suggestOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (searchWrapRef.current?.contains(target) || suggestMenuRef.current?.contains(target)) {
        return;
      }
      setSearchFocused(false);
      setSuggestOpen(false);
    };
    const onResize = () => {
      if (!searchWrapRef.current) return;
      const rect = searchWrapRef.current.getBoundingClientRect();
      setSuggestCoords({
        top: rect.bottom + 6,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 348)),
        width: Math.max(rect.width, 320),
      });
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onResize);
    };
  }, [suggestOpen]);

  const handlePickSuggestedKey = (item: RedisKeyItem) => {
    setPattern(item.key);
    setSuggestOpen(false);
    setSearchFocused(false);
    setKeys((prev) =>
      prev.some((k) => k.key === item.key)
        ? prev
        : [item, ...prev].sort((a, b) => a.key.localeCompare(b.key)),
    );
    setSelectedKey(item.key);
  };

  const loadKeyDetail = useCallback(
    async (key: string) => {
      try {
        const d = await api.redisGetKey(conn.id, key, dbIndex);
        setDetail(d);

        const initKeyName = d.key;
        const initTtl = d.ttl > 0 ? String(d.ttl) : '';
        let initStringVal = '';
        let initHashRows: HashPairRow[] = [{ field: '', value: '' }];
        let initListRows: string[] = [''];
        let initZsetRows: ZsetRow[] = [{ member: '', score: '0' }];

        if (d.keyType === 'STRING') {
          initStringVal = typeof d.value === 'string' ? d.value : JSON.stringify(d.value ?? '');
        } else if (d.keyType === 'HASH') {
          const obj =
            d.value && typeof d.value === 'object' && !Array.isArray(d.value)
              ? (d.value as Record<string, unknown>)
              : {};
          const rows = Object.entries(obj)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([field, val]) => ({
              field,
              value: val === null || val === undefined ? '' : String(val),
            }));
          initHashRows = rows.length > 0 ? rows : [{ field: '', value: '' }];
        } else if (d.keyType === 'LIST' || d.keyType === 'SET') {
          const arr = Array.isArray(d.value) ? d.value : [];
          initListRows = arr.length > 0 ? arr.map((x) => String(x ?? '')) : [''];
        } else if (d.keyType === 'ZSET') {
          const arr = Array.isArray(d.value) ? d.value : [];
          const rows = arr.map((item) => {
            const entry = item as { member?: unknown; score?: unknown };
            return {
              member: String(entry.member ?? ''),
              score: String(entry.score ?? '0'),
            };
          });
          initZsetRows = rows.length > 0 ? rows : [{ member: '', score: '0' }];
        } else {
          initStringVal =
            typeof d.value === 'string' ? d.value : JSON.stringify(d.value, null, 2);
        }

        setEditKeyName(initKeyName);
        setEditTtl(initTtl);
        setEditStringVal(initStringVal);
        setEditHashRows(initHashRows);
        setEditListRows(initListRows);
        setEditZsetRows(initZsetRows);
        setOrigSnapshot({
          keyName: initKeyName,
          ttl: initTtl,
          stringVal: initStringVal,
          hashRows: initHashRows.map((r) => ({ ...r })),
          listRows: [...initListRows],
          zsetRows: initZsetRows.map((r) => ({ ...r })),
        });
      } catch (err) {
        onNotify(`读取 Key "${key}" 失败: ${String(err)}`, true);
      }
    },
    [conn.id, dbIndex, onNotify],
  );

  useEffect(() => {
    if (selectedKey) void loadKeyDetail(selectedKey);
    else {
      setDetail(null);
      setOrigSnapshot(null);
    }
  }, [selectedKey, loadKeyDetail]);

  useEffect(() => {
    if (!selectedKey || !keyListRef.current) return;
    const match = Array.from(
      keyListRef.current.querySelectorAll<HTMLElement>('[data-redis-key]'),
    ).find((el) => el.dataset.redisKey === selectedKey);
    match?.scrollIntoView({ block: 'nearest' });
  }, [selectedKey, keys.length]);

  const upsertKeyInList = useCallback((updatedItem: RedisKeyItem, oldKey?: string) => {
    if (oldKey && oldKey !== updatedItem.key) {
      knownKeysRef.current.delete(oldKey);
    }
    knownKeysRef.current.set(updatedItem.key, updatedItem);
    setKeys((prev) => {
      const filtered = prev.filter(
        (item) => item.key !== updatedItem.key && (!oldKey || item.key !== oldKey),
      );
      return [...filtered, updatedItem].sort((a, b) => a.key.localeCompare(b.key));
    });
  }, []);

  const hasUnsavedChanges = useMemo(() => {
    if (!detail || !origSnapshot || !SUPPORTED_TYPES.has(detail.keyType)) {
      return false;
    }
    if (editKeyName !== origSnapshot.keyName) return true;
    if (editTtl.trim() !== origSnapshot.ttl.trim()) return true;

    switch (detail.keyType as SupportedRedisType) {
      case 'STRING':
        return editStringVal !== origSnapshot.stringVal;
      case 'HASH':
        return JSON.stringify(editHashRows) !== JSON.stringify(origSnapshot.hashRows);
      case 'LIST':
      case 'SET':
        return JSON.stringify(editListRows) !== JSON.stringify(origSnapshot.listRows);
      case 'ZSET':
        return JSON.stringify(editZsetRows) !== JSON.stringify(origSnapshot.zsetRows);
    }
  }, [
    detail,
    origSnapshot,
    editKeyName,
    editTtl,
    editStringVal,
    editHashRows,
    editListRows,
    editZsetRows,
  ]);

  useEffect(() => {
    onMetricsChange(tabId, {
      rowLabel: `db${dbIndex} · ${keys.length} Keys${hasMore ? '+' : ''}`,
      latencyMs: cliLogs[cliLogs.length - 1]?.ms ?? 0,
      statusText: detail ? `${detail.keyType} · ${detail.key}` : `Redis db${dbIndex} 就绪`,
      pendingCount: 0,
    });
  }, [tabId, dbIndex, keys.length, hasMore, detail, cliLogs, onMetricsChange]);

  useEffect(() => {
    if (!newModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !creatingKey) {
        setNewModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newModalOpen, creatingKey]);

  const parseTtlInput = (raw: string): number | null | undefined => {
    const t = raw.trim();
    if (!t) return null;
    const num = Number(t);
    if (!Number.isInteger(num) || num <= 0) {
      return undefined;
    }
    return num;
  };

  const buildPayloadForType = (
    keyType: SupportedRedisType,
    strVal: string,
    hashRows: HashPairRow[],
    listRows: string[],
    zsetRows: ZsetRow[],
  ): { ok: true; value: unknown } | { ok: false; error: string } => {
    switch (keyType) {
      case 'STRING':
        return { ok: true, value: strVal };
      case 'HASH': {
        const cleaned = hashRows.filter((r) => r.field.trim().length > 0);
        if (cleaned.length === 0) {
          return { ok: false, error: 'Hash 类型至少需要 1 个非空字段名' };
        }
        return {
          ok: true,
          value: cleaned.map((r) => ({ field: r.field.trim(), value: r.value })),
        };
      }
      case 'LIST': {
        if (listRows.length === 0) {
          return { ok: false, error: 'List 类型至少需要 1 个元素' };
        }
        return { ok: true, value: listRows };
      }
      case 'SET': {
        const cleaned = listRows.filter((s) => s.length > 0);
        if (cleaned.length === 0) {
          return { ok: false, error: 'Set 类型至少需要 1 个非空成员' };
        }
        return { ok: true, value: cleaned };
      }
      case 'ZSET': {
        const cleaned = zsetRows.filter((r) => r.member.trim().length > 0);
        if (cleaned.length === 0) {
          return { ok: false, error: 'ZSet 类型至少需要 1 个非空成员' };
        }
        for (const row of cleaned) {
          const score = Number(row.score.trim());
          if (!row.score.trim() || !Number.isFinite(score)) {
            return { ok: false, error: `ZSet 成员 "${row.member}" 的分值必须是有效数字` };
          }
        }
        return {
          ok: true,
          value: cleaned.map((r) => ({
            member: r.member.trim(),
            score: Number(r.score.trim()),
          })),
        };
      }
    }
  };

  const handleSaveEditedKey = async () => {
    if (!detail || !SUPPORTED_TYPES.has(detail.keyType) || !hasUnsavedChanges) return;
    const targetKey = editKeyName.trim();
    if (!targetKey) {
      onNotify('Key 名称不能为空', true);
      return;
    }
    const ttlNum = parseTtlInput(editTtl);
    if (ttlNum === undefined) {
      onNotify('TTL 必须是大于 0 的整数（留空表示永不过期）', true);
      return;
    }

    const built = buildPayloadForType(
      detail.keyType as SupportedRedisType,
      editStringVal,
      editHashRows,
      editListRows,
      editZsetRows,
    );
    if (!built.ok) {
      onNotify(built.error, true);
      return;
    }

    setSavingEdit(true);
    try {
      const renamed = targetKey !== detail.key;
      await api.redisSaveKey({
        connectionId: conn.id,
        db: dbIndex,
        originalKey: detail.key,
        key: targetKey,
        keyType: detail.keyType as SupportedRedisType,
        value: built.value,
        ttl: ttlNum,
      });
      onNotify(
        renamed
          ? `已重命名并更新 Key "${detail.key}" -> "${targetKey}"`
          : `已保存 Key "${targetKey}"`,
      );
      upsertKeyInList(
        {
          key: targetKey,
          keyType: detail.keyType,
          ttl: ttlNum ?? -1,
        },
        renamed ? detail.key : undefined,
      );
      if (renamed) {
        if (pattern.trim() === detail.key) {
          setPattern(targetKey);
        }
        setSelectedKey(targetKey);
      } else {
        await loadKeyDetail(targetKey);
      }
    } catch (err) {
      onNotify(`保存失败: ${String(err)}`, true);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteKey = async (key: string) => {
    try {
      await api.redisDeleteKey(conn.id, key, dbIndex);
      knownKeysRef.current.delete(key);
      onNotify(`已删除 Key "${key}"`);
      setSelectedKey(null);
      if (pattern.trim() === key) {
        setPattern('');
        await scanKeys('');
      } else {
        await scanKeys(activeScanPatternRef.current);
      }
    } catch (err) {
      onNotify(`删除失败: ${String(err)}`, true);
    }
  };

  const openCreateModal = () => {
    setNewKeyType('STRING');
    setNewKeyName('');
    setNewKeyTtl('');
    setNewStringVal('');
    setNewHashRows([{ field: '', value: '' }]);
    setNewListRows(['']);
    setNewZsetRows([{ member: '', score: '0' }]);
    setNewModalOpen(true);
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetKey = newKeyName.trim();
    if (!targetKey) {
      onNotify('请输入 Key 名称', true);
      return;
    }
    const ttl = parseTtlInput(newKeyTtl);
    if (ttl === undefined) {
      onNotify('TTL 必须是大于 0 的整数（留空表示永不过期）', true);
      return;
    }
    const built = buildPayloadForType(
      newKeyType,
      newStringVal,
      newHashRows,
      newListRows,
      newZsetRows,
    );
    if (!built.ok) {
      onNotify(built.error, true);
      return;
    }

    setCreatingKey(true);
    try {
      await api.redisSaveKey({
        connectionId: conn.id,
        db: dbIndex,
        key: targetKey,
        keyType: newKeyType,
        value: built.value,
        ttl,
      });
      setNewModalOpen(false);
      upsertKeyInList({
        key: targetKey,
        keyType: newKeyType,
        ttl: ttl ?? -1,
      });
      if (selectedKey === targetKey) {
        await loadKeyDetail(targetKey);
      } else {
        setSelectedKey(targetKey);
      }
      onNotify(`新建 Redis ${newKeyType} Key "${targetKey}" 成功`);
    } catch (err) {
      onNotify(`新建失败: ${String(err)}`, true);
    } finally {
      setCreatingKey(false);
    }
  };

  const keyTree = useMemo(() => buildRedisKeyTree(keys), [keys]);
  const allTreeFolderPaths = useMemo(() => collectFolderPaths(keyTree), [keyTree]);

  const changeKeyViewMode = (mode: 'list' | 'tree') => {
    setKeyViewMode(mode);
    localStorage.setItem(REDIS_VIEW_MODE_STORAGE_KEY, mode);
    if (mode === 'tree' && expandedTreePaths.size === 0 && allTreeFolderPaths.length > 0) {
      setExpandedTreePaths(new Set(allTreeFolderPaths.filter((p) => !p.includes(':'))));
    }
  };

  const toggleTreeFolder = (folderPath: string) => {
    setExpandedTreePaths((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) next.delete(folderPath);
      else next.add(folderPath);
      return next;
    });
  };

  useEffect(() => {
    const onRefreshActive = (e: Event) => {
      const detailEv = (e as CustomEvent<{ tabId?: string }>).detail;
      if (detailEv?.tabId === tabId) {
        void scanKeys(activeScanPatternRef.current);
        if (selectedKey) {
          void loadKeyDetail(selectedKey);
        }
      }
    };
    window.addEventListener('ferro:refresh-active-tab', onRefreshActive);
    return () => window.removeEventListener('ferro:refresh-active-tab', onRefreshActive);
  }, [tabId, scanKeys, selectedKey, loadKeyDetail]);

  const handleRunCli = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = cliInput.trim();
    if (!cmd) return;
    setCliInput('');
    setCliHistoryIdx(-1);
    try {
      const res = await api.redisExecCommand(conn.id, cmd, dbIndex);
      setCliLogs((prev) => [...prev, { cmd, out: res.output, ms: res.executionMs }]);
    } catch (err) {
      setCliLogs((prev) => [...prev, { cmd, out: `ERR: ${String(err)}`, ms: 0 }]);
    }
  };

  const renderTreeNodes = (nodes: RedisTreeNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'folder') {
        const isOpen = expandedTreePaths.has(node.path);
        return (
          <div key={`folder:${node.path}`} className="space-y-0.5">
            <button
              type="button"
              onClick={() => toggleTreeFolder(node.path)}
              className="w-full py-1.5 px-2 rounded-lg flex items-center justify-between gap-2 text-left text-xs cursor-pointer hover:bg-[var(--surface-hover)] transition-colors"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                {isOpen ? (
                  <ChevronDown size={12} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                ) : (
                  <ChevronRight size={12} className="shrink-0" style={{ color: 'var(--text-muted)' }} />
                )}
                {isOpen ? (
                  <FolderOpen size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                ) : (
                  <Folder size={13} className="shrink-0" style={{ color: 'var(--accent)' }} />
                )}
                <span className="font-mono font-semibold truncate">{node.label}</span>
              </span>
              <span
                className="mono-num text-[10px] px-1.5 py-0.5 rounded shrink-0"
                style={{ background: 'var(--surface-bg)', color: 'var(--text-muted)' }}
              >
                {node.totalKeys}
              </span>
            </button>
            {isOpen && <div className="space-y-0.5">{renderTreeNodes(node.children, depth + 1)}</div>}
          </div>
        );
      }

      const active = selectedKey === node.item.key;
      return (
        <button
          key={`leaf:${node.item.key}`}
          type="button"
          data-redis-key={node.item.key}
          onClick={() => setSelectedKey(node.item.key)}
          className="w-full py-1.5 pr-2 rounded-lg border flex items-center justify-between gap-2 text-left text-xs cursor-pointer transition-colors"
          style={{
            paddingLeft: `${22 + depth * 14}px`,
            background: active ? 'var(--accent-soft)' : 'var(--surface-bg)',
            borderColor: active ? 'var(--accent)' : 'transparent',
          }}
          title={`${node.item.key} (${node.item.keyType})`}
        >
          <span className="font-mono truncate">{node.label}</span>
          <span
            className="font-mono text-[10px] px-1.5 rounded shrink-0"
            style={{ background: 'var(--island-bg)', color: 'var(--accent)' }}
          >
            {node.item.keyType}
          </span>
        </button>
      );
    });

  const startCliResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = cliHeight;
    const paneHeight = rightPaneRef.current?.clientHeight ?? 620;
    const maxCliHeight = Math.max(180, paneHeight - 140);

    const handleMouseMove = (ev: MouseEvent) => {
      const next = Math.max(96, Math.min(maxCliHeight, startH + (startY - ev.clientY)));
      setCliHeight(next);
    };

    const handleMouseUp = () => {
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
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Toolbar */}
      <div
        className="min-h-[48px] px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-mono text-xs font-semibold"
            style={{
              background: 'var(--accent-soft)',
              borderColor: 'var(--border-strong)',
              color: 'var(--accent)',
            }}
          >
            <Database size={12} />
            <span>db{dbIndex}</span>
          </span>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              setSuggestOpen(false);
              setSearchFocused(false);
              void scanKeys();
            }}
            className="flex items-center gap-2"
          >
            <div ref={searchWrapRef} className="relative flex items-center">
              <Search
                size={13}
                className="absolute left-2.5 pointer-events-none"
                style={{ color: 'var(--text-muted)' }}
              />
              <input
                ref={searchInputRef}
                type="text"
                value={pattern}
                onFocus={() => setSearchFocused(true)}
                onChange={(e) => {
                  setPattern(e.target.value);
                  setSearchFocused(true);
                }}
                onKeyDown={(e) => {
                  if (!suggestOpen || suggestItems.length === 0) {
                    if (e.key === 'Escape') {
                      setSuggestOpen(false);
                    }
                    return;
                  }
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSuggestHighlightIdx((prev) => (prev + 1) % suggestItems.length);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSuggestHighlightIdx((prev) =>
                      prev <= 0 ? suggestItems.length - 1 : prev - 1,
                    );
                  } else if (e.key === 'Enter' && suggestHighlightIdx >= 0) {
                    const picked = suggestItems[suggestHighlightIdx];
                    if (picked) {
                      e.preventDefault();
                      handlePickSuggestedKey(picked);
                    }
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setSuggestOpen(false);
                  }
                }}
                placeholder="搜索 Key（关键词或如 user:*）..."
                className="input-ferro font-mono w-64 pl-7 pr-7"
              />
              {pattern && (
                <button
                  type="button"
                  onClick={() => {
                    setPattern('');
                    setSuggestOpen(false);
                    void scanKeys('');
                    searchInputRef.current?.focus();
                  }}
                  className="absolute right-2 p-0.5 rounded hover:opacity-100 opacity-65 cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                  title="清空搜索并重新扫描全部"
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <button type="submit" className="btn-ferro">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              <span>SCAN 扫描</span>
            </button>
          </form>
        </div>

        <button type="button" onClick={openCreateModal} className="btn-ferro btn-ferro-accent">
          <Plus size={13} />
          <span>新建 Key</span>
        </button>
      </div>

      {/* Split Pane */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        <div
          ref={keyListRef}
          className="w-full md:w-72 border-b md:border-b-0 md:border-r overflow-y-auto nice-scroll p-2.5 space-y-1.5"
          style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
        >
          <div className="px-1 py-1 flex items-center justify-between gap-1.5">
            <div className="text-[11px] font-mono truncate" style={{ color: 'var(--text-muted)' }}>
              {keys.length} Key{hasMore ? '+' : ''}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {keyViewMode === 'tree' && allTreeFolderPaths.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => setExpandedTreePaths(new Set(allTreeFolderPaths))}
                    className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                    title="展开全部层级"
                  >
                    <ChevronsUpDown size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpandedTreePaths(new Set())}
                    className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                    title="折叠全部层级"
                  >
                    <ChevronsDownUp size={12} />
                  </button>
                </>
              )}

              <div
                className="inline-flex items-center p-0.5 rounded-lg border text-[11px]"
                style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
              >
                <button
                  type="button"
                  onClick={() => changeKeyViewMode('list')}
                  className="px-1.5 py-0.5 rounded inline-flex items-center gap-1 cursor-pointer transition"
                  style={{
                    background: keyViewMode === 'list' ? 'var(--accent-soft)' : 'transparent',
                    color: keyViewMode === 'list' ? 'var(--accent)' : 'var(--text-muted)',
                  }}
                  title="列表视图"
                >
                  <List size={11} />
                  <span>列表</span>
                </button>
                <button
                  type="button"
                  onClick={() => changeKeyViewMode('tree')}
                  className="px-1.5 py-0.5 rounded inline-flex items-center gap-1 cursor-pointer transition"
                  style={{
                    background: keyViewMode === 'tree' ? 'var(--accent-soft)' : 'transparent',
                    color: keyViewMode === 'tree' ? 'var(--accent)' : 'var(--text-muted)',
                  }}
                  title="按冒号 : 前缀分组树形视图"
                >
                  <ListTree size={11} />
                  <span>树形</span>
                </button>
              </div>
            </div>
          </div>

          {keyViewMode === 'tree' ? (
            <div className="space-y-0.5">{renderTreeNodes(keyTree)}</div>
          ) : (
            keys.map((k) => {
              const active = selectedKey === k.key;
              return (
                <button
                  key={k.key}
                  type="button"
                  data-redis-key={k.key}
                  onClick={() => setSelectedKey(k.key)}
                  className="w-full text-left p-2 rounded-xl border cursor-pointer transition text-xs space-y-1"
                  style={{
                    background: active ? 'var(--accent-soft)' : 'var(--surface-bg)',
                    borderColor: active ? 'var(--accent)' : 'var(--border-color)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold truncate">{k.key}</span>
                    <span
                      className="font-mono text-xs px-1.5 rounded shrink-0"
                      style={{ background: 'var(--island-bg)', color: 'var(--accent)' }}
                    >
                      {k.keyType}
                    </span>
                  </div>
                  <div className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>
                    TTL: {k.ttl < 0 ? 'PERSIST' : `${k.ttl}s`}
                  </div>
                </button>
              );
            })
          )}
          {hasMore && (
            <button
              type="button"
              disabled={loadingMore}
              onClick={loadMoreKeys}
              className="btn-ferro w-full justify-center disabled:opacity-50"
            >
              {loadingMore ? '加载中...' : '加载更多'}
            </button>
          )}
          {keys.length === 0 && (
            <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {loading ? '正在扫描 Key...' : `db${dbIndex} 中未扫描到匹配的 Key`}
            </div>
          )}
        </div>

        <div ref={rightPaneRef} className="flex-1 min-w-0 min-h-0 flex flex-col">
          {detail ? (
            <div className="flex-1 min-h-0 flex flex-col">
              <div
                className="p-3 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
                style={{ borderColor: 'var(--border-color)' }}
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span
                    className="font-mono text-xs font-bold px-2 py-0.5 rounded shrink-0"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    {detail.keyType}
                  </span>
                  {SUPPORTED_TYPES.has(detail.keyType) ? (
                    <input
                      type="text"
                      value={editKeyName}
                      onChange={(e) => setEditKeyName(e.target.value)}
                      placeholder="Key 名称"
                      title="可直接修改 Key 名称并点击保存"
                      className="input-ferro font-mono text-xs font-semibold flex-1 min-w-[160px] py-1"
                    />
                  ) : (
                    <span className="font-mono text-xs font-bold truncate">{detail.key}</span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {SUPPORTED_TYPES.has(detail.keyType) && (
                    <>
                      <label className="flex items-center gap-1.5 text-xs">
                        <span style={{ color: 'var(--text-muted)' }}>TTL:</span>
                        <input
                          type="text"
                          value={editTtl}
                          onChange={(e) => setEditTtl(e.target.value)}
                          placeholder="永不过期"
                          title="TTL（秒），留空表示永不过期"
                          className="input-ferro font-mono w-24 py-1"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={savingEdit || !hasUnsavedChanges}
                        onClick={handleSaveEditedKey}
                        className={`btn-ferro ${
                          hasUnsavedChanges
                            ? 'btn-ferro-accent'
                            : 'opacity-45 cursor-not-allowed'
                        } disabled:opacity-45 disabled:cursor-not-allowed`}
                        title={hasUnsavedChanges ? '保存当前修改' : '内容未修改'}
                      >
                        <Save size={12} />
                        <span>{savingEdit ? '保存中...' : '保存修改'}</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDeleteKey(detail.key)}
                    className="btn-ferro"
                    style={{ color: 'var(--danger)' }}
                  >
                    <Trash2 size={12} />
                    <span>删除</span>
                  </button>
                </div>
              </div>

              {SUPPORTED_TYPES.has(detail.keyType) ? (
                <StructuredRedisValueEditor
                  key={detail.key}
                  keyType={detail.keyType as SupportedRedisType}
                  strVal={editStringVal}
                  onStrValChange={setEditStringVal}
                  hashRows={editHashRows}
                  onHashRowsChange={setEditHashRows}
                  listRows={editListRows}
                  onListRowsChange={setEditListRows}
                  zsetRows={editZsetRows}
                  onZsetRowsChange={setEditZsetRows}
                  onNotify={onNotify}
                />
              ) : (
                <pre className="flex-1 overflow-auto nice-scroll p-4 m-0 font-mono text-xs leading-6">
                  {editStringVal}
                </pre>
              )}
            </div>
          ) : (
            <div
              className="flex-1 min-h-0 flex items-center justify-center text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              请从左侧选择一个 Key 查看或编辑内容
            </div>
          )}

          {/* Resizable Grip Bar for CLI Terminal */}
          {!cliCollapsed && (
            <div
              role="separator"
              aria-orientation="horizontal"
              title="上下拖拽调整 Redis 命令终端高度（双击重置）"
              onMouseDown={startCliResize}
              onDoubleClick={() => setCliHeight(148)}
              className="h-2 shrink-0 border-t flex items-center justify-center cursor-row-resize select-none group"
              style={{
                borderColor: 'var(--border-color)',
                background: 'var(--island-bg)',
              }}
            >
              <span
                className="w-10 h-0.5 rounded-full transition-all group-hover:w-16"
                style={{ background: 'var(--border-strong)' }}
              />
            </div>
          )}

          {/* Collapsible Live Redis CLI Header */}
          <div
            className="h-[34px] px-3 border-t flex items-center justify-between gap-2 text-xs shrink-0"
            style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
          >
            <button
              type="button"
              onClick={() => setCliCollapsed((v) => !v)}
              className="inline-flex items-center gap-1.5 font-mono font-semibold cursor-pointer hover:opacity-85"
              style={{ color: 'var(--text-secondary)' }}
            >
              {cliCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              <Terminal size={12} style={{ color: 'var(--accent)' }} />
              <span>Redis CLI · db{dbIndex}</span>
            </button>

            <div className="flex items-center gap-1.5">
              {!cliCollapsed && cliLogs.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setCliLogs([]);
                    setCliHistoryIdx(-1);
                  }}
                  className="px-2 py-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 text-[11px] cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                >
                  清空输出
                </button>
              )}
              <button
                type="button"
                onClick={() => setCliCollapsed((v) => !v)}
                className="px-2 py-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 text-[11px] cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
              >
                {cliCollapsed ? '展开终端' : '折叠'}
              </button>
            </div>
          </div>

          {/* Live Redis CLI Body */}
          {!cliCollapsed && (
            <div
              className="px-3 pb-3 pt-1 flex flex-col gap-2 shrink-0"
              style={{ height: `${cliHeight}px`, background: 'var(--island-bg)' }}
            >
              <div
                className="flex-1 min-h-0 overflow-y-auto nice-scroll font-mono text-xs p-2.5 rounded-xl border space-y-1.5"
                style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}
              >
                {cliLogs.length === 0 ? (
                  <div style={{ color: 'var(--text-muted)' }}>
                    // 实时 Redis 命令终端 (db{dbIndex}) — 可输入 PING, DBSIZE, INFO server, KEYS *（↑/↓ 翻阅历史）
                  </div>
                ) : (
                  cliLogs.map((entry, idx) => (
                    <div key={idx}>
                      <div style={{ color: 'var(--accent)' }}>redis[db{dbIndex}]&gt; {entry.cmd}</div>
                      <pre className="m-0 whitespace-pre-wrap">{entry.out}</pre>
                    </div>
                  ))
                )}
              </div>
              <form onSubmit={handleRunCli} className="flex items-center gap-2 shrink-0">
                <span className="font-mono text-xs font-bold" style={{ color: 'var(--accent)' }}>
                  redis[db{dbIndex}]&gt;
                </span>
                <input
                  type="text"
                  value={cliInput}
                  onChange={(e) => {
                    setCliInput(e.target.value);
                    setCliHistoryIdx(-1);
                  }}
                  onKeyDown={(e) => {
                    if (cliLogs.length === 0) return;
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      const nextIdx =
                        cliHistoryIdx < 0
                          ? cliLogs.length - 1
                          : Math.max(0, cliHistoryIdx - 1);
                      setCliHistoryIdx(nextIdx);
                      setCliInput(cliLogs[nextIdx]?.cmd ?? '');
                    } else if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      if (cliHistoryIdx < 0) return;
                      if (cliHistoryIdx >= cliLogs.length - 1) {
                        setCliHistoryIdx(-1);
                        setCliInput('');
                      } else {
                        const nextIdx = cliHistoryIdx + 1;
                        setCliHistoryIdx(nextIdx);
                        setCliInput(cliLogs[nextIdx]?.cmd ?? '');
                      }
                    }
                  }}
                  placeholder="输入 Redis 命令并回车执行（↑/↓ 历史命令）..."
                  className="input-ferro flex-1 font-mono"
                />
                <button type="submit" className="btn-ferro btn-ferro-accent">
                  执行
                </button>
              </form>
            </div>
          )}
        </div>
      </div>

      {/* Create New Redis Key Modal */}
      {newModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(5, 8, 16, 0.62)', backdropFilter: 'blur(6px)' }}
        >
          <div
            className="island-card w-full max-w-xl overflow-hidden flex flex-col max-h-[85vh]"
            style={{ background: 'var(--surface-elevated)' }}
          >
            <div
              className="px-5 py-3.5 border-b flex items-center justify-between shrink-0"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <div className="flex items-center gap-2 font-bold text-sm">
                <Plus size={16} style={{ color: 'var(--accent)' }} />
                <span>新建 Redis Key</span>
                <span
                  className="px-2 py-0.5 rounded font-mono text-xs"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  db{dbIndex}
                </span>
              </div>
              <button
                type="button"
                disabled={creatingKey}
                onClick={() => setNewModalOpen(false)}
                className="btn-ferro disabled:opacity-40"
              >
                <X size={14} />
              </button>
            </div>

            <form
              onSubmit={handleCreateKey}
              className="p-5 flex flex-col gap-4 text-xs overflow-y-auto nice-scroll"
            >
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    数据类型 *
                  </span>
                  <FerroSelect
                    value={newKeyType}
                    options={REDIS_TYPE_OPTIONS}
                    onChange={(val) => setNewKeyType(val as SupportedRedisType)}
                    mono
                    className="w-full"
                  />
                </div>

                <label className="space-y-1.5 sm:col-span-2 block">
                  <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    Key 名称 *
                  </span>
                  <input
                    autoFocus
                    type="text"
                    value={newKeyName}
                    onChange={(e) => setNewKeyName(e.target.value)}
                    placeholder="例如: session:user:1001"
                    className="input-ferro w-full font-mono"
                  />
                </label>
              </div>

              <label className="block space-y-1.5">
                <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  过期时间 TTL（秒，留空表示永不过期）
                </span>
                <input
                  type="text"
                  value={newKeyTtl}
                  onChange={(e) => setNewKeyTtl(e.target.value)}
                  placeholder="例如: 3600（留空则 PERSIST）"
                  className="input-ferro w-full font-mono"
                />
              </label>

              <div className="space-y-1.5">
                <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  初始值 ({newKeyType}) *
                </span>
                <div
                  className={
                    newKeyType === 'STRING'
                      ? ''
                      : 'p-3 rounded-xl border max-h-56 overflow-y-auto nice-scroll'
                  }
                  style={
                    newKeyType === 'STRING'
                      ? undefined
                      : {
                          background: 'var(--surface-bg)',
                          borderColor: 'var(--border-color)',
                        }
                  }
                >
                  <StructuredRedisValueEditor
                    compact
                    keyType={newKeyType}
                    strVal={newStringVal}
                    onStrValChange={setNewStringVal}
                    hashRows={newHashRows}
                    onHashRowsChange={setNewHashRows}
                    listRows={newListRows}
                    onListRowsChange={setNewListRows}
                    zsetRows={newZsetRows}
                    onZsetRowsChange={setNewZsetRows}
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={creatingKey}
                  onClick={() => setNewModalOpen(false)}
                  className="btn-ferro"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creatingKey || !newKeyName.trim()}
                  className="btn-ferro btn-ferro-accent disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  {creatingKey ? '创建中...' : '确认创建'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Live Key Search Autocomplete Portal */}
      {suggestOpen &&
        suggestCoords &&
        createPortal(
          <div
            ref={suggestMenuRef}
            className="rounded-xl border overflow-hidden text-xs"
            style={{
              position: 'fixed',
              zIndex: 9999,
              top: suggestCoords.top,
              left: suggestCoords.left,
              width: suggestCoords.width,
              maxWidth: 'min(480px, calc(100vw - 16px))',
              background: 'var(--surface-elevated)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--island-shadow)',
              backdropFilter: 'blur(14px)',
              color: 'var(--text-primary)',
            }}
          >
            <div className="max-h-60 overflow-y-auto nice-scroll p-1 space-y-0.5">
              {suggestItems.length === 0 ? (
                <div className="px-3 py-2.5 text-center" style={{ color: 'var(--text-muted)' }}>
                  {suggestLoading ? '正在后台匹配 Redis Key...' : '未找到匹配的候选 Key'}
                </div>
              ) : (
                suggestItems.map((item, idx) => {
                  const highlighted = idx === suggestHighlightIdx;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onMouseEnter={() => setSuggestHighlightIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handlePickSuggestedKey(item);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
                      style={{
                        background: highlighted ? 'var(--accent-soft)' : 'transparent',
                        color: highlighted ? 'var(--accent)' : 'var(--text-primary)',
                      }}
                    >
                      <span className="font-mono truncate flex-1">
                        {renderHighlightedKey(item.key, pattern)}
                      </span>
                      <span
                        className="font-mono text-[10px] px-1.5 py-0.5 rounded shrink-0 font-semibold"
                        style={{
                          background: 'var(--surface-hover)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {item.keyType}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            <div
              className="px-3 py-1.5 border-t flex items-center justify-between text-[11px] font-mono"
              style={{
                borderColor: 'var(--border-color)',
                color: 'var(--text-muted)',
                background: 'var(--island-bg)',
              }}
            >
              <span className="truncate">
                匹配模式: {normalizeRedisSearchPattern(pattern)}
              </span>
              <span className="shrink-0 ml-2">
                {suggestLoading ? '扫描中...' : 'Enter 扫描 / 点击直达'}
              </span>
            </div>
          </div>,
          (searchWrapRef.current?.closest('.ferro-shell') as HTMLElement | null) ?? document.body,
        )}
    </div>
  );
};
