import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Braces,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Edit3,
  Layers,
  List,
  Plus,
  RefreshCw,
  Search,
  Table2,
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
  MongoIndexInfo,
} from '../types/ferro';

type MongoSubTab = 'table' | 'json' | 'indexes' | 'console';

interface MongoBrowserViewProps {
  tabId: string;
  conn: ConnectionConfig;
  database: string;
  collection?: string;
  initialSubTab?: MongoSubTab;
  onMetricsChange: (tabId: string, metrics: CapsuleMetrics) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const PRESET_COMMANDS: { label: string; makeCmd: (collection?: string) => string }[] = [
  { label: 'ping', makeCmd: () => '{\n  "ping": 1\n}' },
  { label: 'listCollections', makeCmd: () => '{\n  "listCollections": 1\n}' },
  {
    label: 'collStats',
    makeCmd: (col) => `{\n  "collStats": "${col || 'your_collection'}"\n}`,
  },
  { label: 'dbStats', makeCmd: () => '{\n  "dbStats": 1\n}' },
  { label: 'serverStatus', makeCmd: () => '{\n  "serverStatus": 1\n}' },
];

function formatDocCell(val: unknown): string {
  if (val === null) return 'null';
  if (val === undefined) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (typeof val === 'object') {
    const record = val as Record<string, unknown>;
    if ('$oid' in record && typeof record.$oid === 'string') {
      return `ObjectId("${record.$oid}")`;
    }
    if ('$date' in record) {
      return String(record.$date);
    }
    try {
      return JSON.stringify(val);
    } catch {
      return '[Object]';
    }
  }
  return String(val);
}

function formatIdSummary(idVal: unknown): string {
  if (idVal === null || idVal === undefined) return '(no _id)';
  return formatDocCell(idVal);
}

export const MongoBrowserView: React.FC<MongoBrowserViewProps> = ({
  tabId,
  conn,
  database,
  collection,
  initialSubTab,
  onMetricsChange,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<MongoSubTab>(
    initialSubTab ?? (collection ? 'table' : 'console'),
  );

  // Document browser state
  const [filterInput, setFilterInput] = useState('{}');
  const [sortInput, setSortInput] = useState('{ "_id": -1 }');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [documents, setDocuments] = useState<Record<string, unknown>[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loadingDocs, setLoadingDocs] = useState(false);

  // Indexes state
  const [indexes, setIndexes] = useState<MongoIndexInfo[]>([]);
  const [loadingIndexes, setLoadingIndexes] = useState(false);

  // Console state
  const [commandInput, setCommandInput] = useState(
    collection ? `{\n  "collStats": "${collection}"\n}` : '{\n  "listCollections": 1\n}',
  );
  const [commandResult, setCommandResult] = useState<string>('');
  const [runningCommand, setRunningCommand] = useState(false);

  // Insert / Edit modal state
  const [docModalOpen, setDocModalOpen] = useState(false);
  const [editingDocId, setEditingDocId] = useState<unknown | null>(null);
  const [docEditorText, setDocEditorText] = useState('{\n  \n}');
  const [savingDoc, setSavingDoc] = useState(false);

  // Delete confirmation state for prod environment
  const [pendingDeleteDoc, setPendingDeleteDoc] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
    } else if (!collection && subTab !== 'console') {
      setSubTab('console');
    }
  }, [collection, initialSubTab]);

  const loadDocuments = useCallback(
    async (targetPage = page, targetPageSize = pageSize) => {
      if (!collection) return;
      setLoadingDocs(true);
      try {
        const res = await api.mongoFindDocuments({
          connectionId: conn.id,
          database,
          collection,
          filterJson: filterInput.trim() || '{}',
          sortJson: sortInput.trim() || undefined,
          page: targetPage,
          pageSize: targetPageSize,
        });
        const normalized = res.documents.map((d) =>
          d && typeof d === 'object' && !Array.isArray(d)
            ? (d as Record<string, unknown>)
            : { value: d },
        );
        setDocuments(normalized);
        setTotalCount(res.totalCount);
        onMetricsChange(tabId, {
          rowLabel: `${normalized.length} / ${res.totalCount} 文档`,
          latencyMs: res.executionMs,
          statusText: res.message,
          pendingCount: 0,
        });
      } catch (e) {
        onMetricsChange(tabId, {
          rowLabel: `${database}.${collection}`,
          latencyMs: 0,
          statusText: `查询失败: ${String(e)}`,
          pendingCount: 0,
        });
        onNotify(`查询集合失败：${String(e)}`, true);
      } finally {
        setLoadingDocs(false);
      }
    },
    [collection, conn.id, database, filterInput, onMetricsChange, onNotify, page, pageSize, sortInput, tabId],
  );

  const loadIndexes = useCallback(async () => {
    if (!collection) return;
    setLoadingIndexes(true);
    try {
      const list = await api.mongoListIndexes(conn.id, database, collection);
      setIndexes(list);
      onMetricsChange(tabId, {
        rowLabel: `${list.length} 个索引`,
        latencyMs: 0,
        statusText: `${database}.${collection} 索引已加载`,
        pendingCount: 0,
      });
    } catch (e) {
      onNotify(`加载索引失败：${String(e)}`, true);
    } finally {
      setLoadingIndexes(false);
    }
  }, [collection, conn.id, database, onMetricsChange, onNotify, tabId]);

  useEffect(() => {
    if (!collection) {
      onMetricsChange(tabId, {
        rowLabel: `${database} · 命令终端`,
        latencyMs: 0,
        statusText: `MongoDB ${database} 就绪`,
        pendingCount: 0,
      });
      return;
    }
    if (subTab === 'table' || subTab === 'json') {
      void loadDocuments(page, pageSize);
    } else if (subTab === 'indexes') {
      void loadIndexes();
    }
  }, [collection, database, subTab, page, pageSize]);

  const columns = useMemo(() => {
    const keySet = new Set<string>();
    if (documents.some((d) => '_id' in d)) {
      keySet.add('_id');
    }
    for (const doc of documents) {
      for (const k of Object.keys(doc)) {
        keySet.add(k);
      }
    }
    return Array.from(keySet);
  }, [documents]);

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  const openInsertModal = () => {
    setEditingDocId(null);
    setDocEditorText('{\n  "name": "",\n  "createdAt": ""\n}');
    setDocModalOpen(true);
  };

  const openEditModal = (doc: Record<string, unknown>) => {
    if (!('_id' in doc)) {
      onNotify('该文档缺少 _id 字段，无法直接更新', true);
      return;
    }
    setEditingDocId(doc._id);
    const copy = { ...doc };
    delete copy._id;
    setDocEditorText(JSON.stringify(copy, null, 2));
    setDocModalOpen(true);
  };

  const handleSaveDocument = async () => {
    if (!collection) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(docEditorText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onNotify('请输入合法的 JSON 对象', true);
        return;
      }
    } catch (e) {
      onNotify(`JSON 解析错误：${String(e)}`, true);
      return;
    }

    setSavingDoc(true);
    try {
      if (editingDocId !== null) {
        const modified = await api.mongoUpdateDocument({
          connectionId: conn.id,
          database,
          collection,
          documentId: editingDocId,
          document: parsed,
        });
        onNotify(`文档已更新 (modified=${modified})`);
      } else {
        await api.mongoInsertDocument({
          connectionId: conn.id,
          database,
          collection,
          document: parsed,
        });
        onNotify('文档已插入');
      }
      setDocModalOpen(false);
      await loadDocuments(page, pageSize);
    } catch (e) {
      onNotify(`保存文档失败：${String(e)}`, true);
    } finally {
      setSavingDoc(false);
    }
  };

  const executeDeleteDocument = async (doc: Record<string, unknown>) => {
    if (!collection) return;
    if (!('_id' in doc)) {
      onNotify('该文档缺少 _id，无法删除', true);
      return;
    }
    try {
      const deleted = await api.mongoDeleteDocument({
        connectionId: conn.id,
        database,
        collection,
        documentId: doc._id,
      });
      onNotify(`已删除 ${deleted} 条文档`);
      setPendingDeleteDoc(null);
      await loadDocuments(page, pageSize);
    } catch (e) {
      onNotify(`删除文档失败：${String(e)}`, true);
    }
  };

  const handleRunCommand = async () => {
    if (!commandInput.trim()) return;
    setRunningCommand(true);
    try {
      const res = await api.mongoRunCommand({
        connectionId: conn.id,
        database,
        commandJson: commandInput,
      });
      setCommandResult(JSON.stringify(res.output, null, 2));
      onMetricsChange(tabId, {
        rowLabel: `runCommand (${database})`,
        latencyMs: res.executionMs,
        statusText: `命令执行成功 (${res.executionMs} ms)`,
        pendingCount: 0,
      });
    } catch (e) {
      setCommandResult(String(e));
      onMetricsChange(tabId, {
        rowLabel: `runCommand (${database})`,
        latencyMs: 0,
        statusText: `命令失败: ${String(e)}`,
        pendingCount: 0,
      });
      onNotify(`命令执行失败：${String(e)}`, true);
    } finally {
      setRunningCommand(false);
    }
  };

  return (
    <div className="flex flex-col flex-1 min-h-0 select-none">
      {/* Top Header & Mode Switcher */}
      <div
        className="min-h-[46px] px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Database className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <span className="text-xs font-mono font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
            {database}
            {collection ? `.${collection}` : ''}
          </span>
          {collection && (
            <span
              className="text-[11px] font-mono px-1.5 py-0.5 rounded"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              {totalCount} docs
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {collection && (
            <>
              <button
                type="button"
                onClick={() => setSubTab('table')}
                className="btn-ferro text-xs px-2.5 py-1 flex items-center gap-1"
                style={{
                  background: subTab === 'table' ? 'var(--accent-soft)' : 'transparent',
                  color: subTab === 'table' ? 'var(--accent)' : 'var(--text-secondary)',
                  borderColor: subTab === 'table' ? 'var(--border-strong)' : 'var(--border-color)',
                }}
              >
                <Table2 className="w-3.5 h-3.5" />
                表格视图
              </button>
              <button
                type="button"
                onClick={() => setSubTab('json')}
                className="btn-ferro text-xs px-2.5 py-1 flex items-center gap-1"
                style={{
                  background: subTab === 'json' ? 'var(--accent-soft)' : 'transparent',
                  color: subTab === 'json' ? 'var(--accent)' : 'var(--text-secondary)',
                  borderColor: subTab === 'json' ? 'var(--border-strong)' : 'var(--border-color)',
                }}
              >
                <Braces className="w-3.5 h-3.5" />
                JSON 视图
              </button>
              <button
                type="button"
                onClick={() => setSubTab('indexes')}
                className="btn-ferro text-xs px-2.5 py-1 flex items-center gap-1"
                style={{
                  background: subTab === 'indexes' ? 'var(--accent-soft)' : 'transparent',
                  color: subTab === 'indexes' ? 'var(--accent)' : 'var(--text-secondary)',
                  borderColor: subTab === 'indexes' ? 'var(--border-strong)' : 'var(--border-color)',
                }}
              >
                <Layers className="w-3.5 h-3.5" />
                索引
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setSubTab('console')}
            className="btn-ferro text-xs px-2.5 py-1 flex items-center gap-1"
            style={{
              background: subTab === 'console' ? 'var(--accent-soft)' : 'transparent',
              color: subTab === 'console' ? 'var(--accent)' : 'var(--text-secondary)',
              borderColor: subTab === 'console' ? 'var(--border-strong)' : 'var(--border-color)',
            }}
          >
            <Terminal className="w-3.5 h-3.5" />
            命令终端
          </button>
        </div>
      </div>

      {/* Filter / Sort Toolbar for Document Views */}
      {collection && (subTab === 'table' || subTab === 'json') && (
        <div
          className="px-4 py-2 border-b flex flex-wrap items-center gap-2 shrink-0"
          style={{ borderColor: 'var(--border-color)', background: 'var(--surface-bg)' }}
        >
          <div className="flex items-center gap-1.5 flex-1 min-w-[220px]">
            <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-muted)' }}>
              Filter
            </span>
            <input
              type="text"
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setPage(1);
                  void loadDocuments(1, pageSize);
                }
              }}
              placeholder='{ "status": "active" }'
              className="input-ferro w-full font-mono text-xs"
            />
          </div>
          <div className="flex items-center gap-1.5 w-52">
            <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-muted)' }}>
              Sort
            </span>
            <input
              type="text"
              value={sortInput}
              onChange={(e) => setSortInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setPage(1);
                  void loadDocuments(1, pageSize);
                }
              }}
              placeholder='{ "_id": -1 }'
              className="input-ferro w-full font-mono text-xs"
            />
          </div>
          <button
            type="button"
            onClick={() => {
              setPage(1);
              void loadDocuments(1, pageSize);
            }}
            disabled={loadingDocs}
            className="btn-ferro btn-ferro-accent text-xs px-2.5 py-1 flex items-center gap-1"
          >
            <Search className="w-3.5 h-3.5" />
            查询
          </button>
          <button
            type="button"
            onClick={() => void loadDocuments(page, pageSize)}
            disabled={loadingDocs}
            className="btn-ferro text-xs px-2 py-1 flex items-center gap-1"
            title="刷新"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingDocs ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={openInsertModal}
            className="btn-ferro text-xs px-2.5 py-1 flex items-center gap-1"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--accent)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            新增文档
          </button>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {collection && subTab === 'table' && (
          <div className="flex-1 min-h-0 overflow-auto nice-scroll">
            {documents.length === 0 ? (
              <div
                className="h-full flex flex-col items-center justify-center gap-2 text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                <List className="w-6 h-6 opacity-50" />
                <span>{loadingDocs ? '正在查询文档...' : '当前过滤条件下没有匹配的文档'}</span>
              </div>
            ) : (
              <table className="ferro-table font-mono select-text">
                <thead>
                  <tr>
                    <th style={{ width: 88, minWidth: 88 }}>操作</th>
                    {columns.map((col) => (
                      <th key={col}>{col}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {documents.map((doc, idx) => (
                    <tr key={idx}>
                      <td style={{ maxWidth: 'none', width: 88 }}>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => openEditModal(doc)}
                            className="p-1 rounded hover:bg-white/10 cursor-pointer"
                            title="编辑文档"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (conn.env === 'prod') {
                                setPendingDeleteDoc(doc);
                              } else {
                                void executeDeleteDocument(doc);
                              }
                            }}
                            className="p-1 rounded hover:bg-red-500/20 cursor-pointer"
                            title="删除文档"
                            style={{ color: 'var(--danger)' }}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                      {columns.map((col) => {
                        const rawVal = doc[col];
                        const display = formatDocCell(rawVal);
                        return (
                          <td
                            key={col}
                            title={display}
                            style={{
                              color:
                                rawVal === null || rawVal === undefined
                                  ? 'var(--text-muted)'
                                  : col === '_id'
                                    ? 'var(--accent)'
                                    : 'var(--text-primary)',
                            }}
                          >
                            {display}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {collection && subTab === 'json' && (
          <div className="flex-1 min-h-0 overflow-auto nice-scroll p-3 space-y-2.5 select-text">
            {documents.length === 0 ? (
              <div
                className="h-full flex items-center justify-center text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                {loadingDocs ? '正在查询文档...' : '暂无匹配文档'}
              </div>
            ) : (
              documents.map((doc, idx) => {
                const jsonStr = JSON.stringify(doc, null, 2);
                return (
                  <div
                    key={idx}
                    className="rounded-xl border p-3 space-y-1.5"
                    style={{
                      background: 'var(--surface-bg)',
                      borderColor: 'var(--border-color)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span style={{ color: 'var(--accent)' }}>
                        #{(page - 1) * pageSize + idx + 1} · {formatIdSummary(doc._id)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={async () => {
                            await copyTextToClipboard(jsonStr);
                            onNotify('已复制文档 JSON');
                          }}
                          className="btn-ferro px-1.5 py-0.5 text-[11px] flex items-center gap-1"
                        >
                          <Copy className="w-3 h-3" />
                          复制
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditModal(doc)}
                          className="btn-ferro px-1.5 py-0.5 text-[11px] flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (conn.env === 'prod') {
                              setPendingDeleteDoc(doc);
                            } else {
                              void executeDeleteDocument(doc);
                            }
                          }}
                          className="btn-ferro px-1.5 py-0.5 text-[11px] flex items-center gap-1"
                          style={{ color: 'var(--danger)' }}
                        >
                          <Trash2 className="w-3 h-3" />
                          删除
                        </button>
                      </div>
                    </div>
                    <pre
                      className="text-xs font-mono overflow-x-auto leading-relaxed"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {jsonStr}
                    </pre>
                  </div>
                );
              })
            )}
          </div>
        )}

        {collection && subTab === 'indexes' && (
          <div className="flex-1 min-h-0 flex flex-col">
            <div
              className="flex items-center justify-between px-4 py-2 border-b"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <span className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                集合索引 ({indexes.length})
              </span>
              <button
                type="button"
                onClick={() => void loadIndexes()}
                disabled={loadingIndexes}
                className="btn-ferro text-xs px-2 py-1 flex items-center gap-1"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingIndexes ? 'animate-spin' : ''}`} />
                刷新
              </button>
            </div>
            <div className="flex-1 overflow-auto nice-scroll">
              <table className="ferro-table font-mono select-text">
                <thead>
                  <tr>
                    <th>索引名称</th>
                    <th>Key 定义</th>
                    <th style={{ width: 110 }}>唯一索引</th>
                  </tr>
                </thead>
                <tbody>
                  {indexes.map((idx) => (
                    <tr key={idx.name}>
                      <td style={{ color: 'var(--accent)' }}>{idx.name}</td>
                      <td style={{ color: 'var(--text-primary)' }}>{JSON.stringify(idx.key)}</td>
                      <td style={{ color: 'var(--text-secondary)' }}>
                        {idx.unique ? 'YES' : 'NO'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {subTab === 'console' && (
          <div className="flex-1 min-h-0 flex flex-col gap-2.5 p-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  快捷命令:
                </span>
                {PRESET_COMMANDS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setCommandInput(preset.makeCmd(collection))}
                    className="btn-ferro text-[11px] font-mono px-2 py-0.5"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void handleRunCommand()}
                disabled={runningCommand}
                className="btn-ferro btn-ferro-accent text-xs px-3 py-1"
              >
                {runningCommand ? '执行中...' : '执行 runCommand'}
              </button>
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5 flex-1 min-h-0">
              <textarea
                value={commandInput}
                onChange={(e) => setCommandInput(e.target.value)}
                spellCheck={false}
                className="input-ferro w-full h-full min-h-[180px] font-mono text-xs p-2.5 resize-none select-text"
                placeholder='输入 JSON 命令文档，例如 {"ping": 1}'
              />
              <pre
                className="rounded-xl border p-2.5 overflow-auto nice-scroll font-mono text-xs select-text m-0"
                style={{
                  background: 'var(--surface-bg)',
                  borderColor: 'var(--border-color)',
                  color: 'var(--text-primary)',
                }}
              >
                {commandResult || '// 命令返回结果将显示在这里'}
              </pre>
            </div>
          </div>
        )}

        {/* Pagination Footer */}
        {collection && (subTab === 'table' || subTab === 'json') && (
          <div
            className="flex items-center justify-between px-4 py-1.5 border-t text-xs shrink-0"
            style={{
              background: 'var(--surface-bg)',
              borderColor: 'var(--border-color)',
              color: 'var(--text-secondary)',
            }}
          >
            <div className="flex items-center gap-2">
              <span>每页</span>
              <div className="w-20">
                <FerroSelect
                  value={String(pageSize)}
                  onChange={(val) => {
                    const next = Number(val) || 50;
                    setPageSize(next);
                    setPage(1);
                  }}
                  options={[
                    { value: '20', label: '20' },
                    { value: '50', label: '50' },
                    { value: '100', label: '100' },
                    { value: '200', label: '200' },
                  ]}
                />
              </div>
              <span className="font-mono">
                共 {totalCount} 条 · 第 {page} / {totalPages} 页
              </span>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={page <= 1 || loadingDocs}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="btn-ferro px-2 py-0.5 flex items-center gap-0.5 disabled:opacity-40"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                上一页
              </button>
              <button
                type="button"
                disabled={page >= totalPages || loadingDocs}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="btn-ferro px-2 py-0.5 flex items-center gap-0.5 disabled:opacity-40"
              >
                下一页
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Insert / Edit JSON Document Modal */}
      {docModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div
            className="w-full max-w-2xl rounded-2xl border overflow-hidden shadow-2xl"
            style={{ background: 'var(--surface-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <div
              className="flex items-center justify-between px-4 py-2.5 border-b"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <span className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                {editingDocId !== null
                  ? `编辑文档 · ${formatIdSummary(editingDocId)}`
                  : `新增文档 · ${database}.${collection}`}
              </span>
              <button
                type="button"
                onClick={() => setDocModalOpen(false)}
                className="p-1 rounded hover:bg-white/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-2">
              <textarea
                value={docEditorText}
                onChange={(e) => setDocEditorText(e.target.value)}
                rows={14}
                spellCheck={false}
                className="input-ferro w-full font-mono text-xs p-2.5 select-text"
              />
              {editingDocId !== null && (
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  提示：_id 将按原值保留并通过 replaceOne 整文档替换更新。
                </div>
              )}
            </div>
            <div
              className="flex items-center justify-end gap-2 px-4 py-2.5 border-t"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <button
                type="button"
                onClick={() => setDocModalOpen(false)}
                className="btn-ferro text-xs px-3 py-1.5"
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingDoc}
                onClick={() => void handleSaveDocument()}
                className="btn-ferro btn-ferro-accent text-xs px-4 py-1.5"
              >
                {savingDoc ? '保存中...' : '保存文档'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Prod Delete Confirmation Modal */}
      {pendingDeleteDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div
            className="w-full max-w-md rounded-2xl border overflow-hidden shadow-2xl"
            style={{ background: 'var(--surface-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <div className="p-4 space-y-2">
              <div className="text-sm font-semibold" style={{ color: 'var(--danger)' }}>
                生产环境删除确认
              </div>
              <div className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                确定从集合 <span className="font-mono">{database}.{collection}</span> 删除文档{' '}
                <span className="font-mono">{formatIdSummary(pendingDeleteDoc._id)}</span> 吗？此操作不可撤销。
              </div>
            </div>
            <div
              className="flex items-center justify-end gap-2 px-4 py-2.5 border-t"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <button
                type="button"
                onClick={() => setPendingDeleteDoc(null)}
                className="btn-ferro text-xs px-3 py-1.5"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void executeDeleteDocument(pendingDeleteDoc)}
                className="btn-ferro text-xs px-3 py-1.5"
                style={{ background: 'var(--danger)', color: '#fff', borderColor: 'var(--danger)' }}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
