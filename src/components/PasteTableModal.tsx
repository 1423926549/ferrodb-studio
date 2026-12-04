import React, { useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ClipboardPaste,
  Database,
  Layers,
  Loader2,
  OctagonX,
  Table2,
  X,
} from 'lucide-react';
import { api } from '../api/tauri';
import type {
  ConnectionConfig,
  CopiedTableRef,
  TransferProgressEvent,
} from '../types/ferro';
import { DriverBadge } from './DriverBadge';

interface PasteTableModalProps {
  open: boolean;
  source: CopiedTableRef | null;
  targetConn: ConnectionConfig | null;
  targetDatabase?: string;
  existingTableNames: string[];
  onClose: () => void;
  onCopied: (
    targetConn: ConnectionConfig,
    targetDatabase: string | undefined,
    targetTable: string,
  ) => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

function createCopyTaskId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `copy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function stripSchemaPrefix(tableName: string): string {
  const idx = tableName.lastIndexOf('.');
  return idx >= 0 ? tableName.slice(idx + 1).trim() : tableName.trim();
}

function computeDefaultTargetTable(
  source: CopiedTableRef | null,
  targetConn: ConnectionConfig | null,
  targetDatabase: string | undefined,
  existingTableNames: string[],
): string {
  if (!source || !targetConn) return '';
  const baseName =
    source.conn.driver !== targetConn.driver
      ? stripSchemaPrefix(source.tableName)
      : source.tableName;
  const shortBase = stripSchemaPrefix(baseName) || baseName;
  const schemaPrefix =
    baseName.length > shortBase.length ? baseName.slice(0, baseName.length - shortBase.length) : '';

  const existingSet = new Set(existingTableNames.map((n) => n.toLowerCase()));
  const sameContext =
    source.conn.id === targetConn.id && (source.database || '') === (targetDatabase || '');

  if (!sameContext && !existingSet.has(baseName.toLowerCase())) {
    return baseName;
  }

  let candidate = `${schemaPrefix}${shortBase}_copy`;
  let seq = 2;
  while (existingSet.has(candidate.toLowerCase())) {
    candidate = `${schemaPrefix}${shortBase}_copy${seq}`;
    seq += 1;
  }
  return candidate;
}

export const PasteTableModal: React.FC<PasteTableModalProps> = ({
  open,
  source,
  targetConn,
  targetDatabase,
  existingTableNames,
  onClose,
  onCopied,
  onNotify,
}) => {
  const [targetTableName, setTargetTableName] = useState('');
  const [includeData, setIncludeData] = useState(true);
  const [prodConfirm, setProdConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState<TransferProgressEvent | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !source || !targetConn) return;
    setTargetTableName(
      computeDefaultTargetTable(source, targetConn, targetDatabase, existingTableNames),
    );
    setIncludeData(true);
    setProdConfirm('');
    setSubmitting(false);
    setProgress(null);
    activeTaskIdRef.current = null;
  }, [open, source, targetConn, targetDatabase, existingTableNames]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  useEffect(() => {
    if (!open) return;
    let unlisten: (() => void) | undefined;
    void listen<TransferProgressEvent>('transfer-progress', (ev) => {
      const payload = ev.payload;
      if (!payload || payload.taskId !== activeTaskIdRef.current) return;
      setProgress(payload);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [open]);

  const trimmedTarget = targetTableName.trim();
  const isDuplicate = useMemo(() => {
    if (!trimmedTarget) return false;
    return existingTableNames.some((n) => n.toLowerCase() === trimmedTarget.toLowerCase());
  }, [existingTableNames, trimmedTarget]);

  if (!open || !source || !targetConn) return null;

  const isProd = targetConn.env === 'prod';
  const prodOk = !isProd || prodConfirm.trim().toUpperCase() === 'PROD';
  const canSubmit = Boolean(trimmedTarget) && !isDuplicate && prodOk && !submitting;
  const isLargeTable = includeData && (source.rowEstimate ?? 0) >= 100_000;
  const isCrossConn = source.conn.id !== targetConn.id;
  const isCrossEngine = source.conn.driver !== targetConn.driver;

  const handleCancelCopy = async () => {
    const tid = activeTaskIdRef.current;
    if (!tid) return;
    await Promise.allSettled([api.cancelTransfer(tid), api.cancelQuery(tid)]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const taskId = createCopyTaskId();
    activeTaskIdRef.current = taskId;
    setProgress(null);
    setSubmitting(true);
    try {
      const res = await api.copyTable({
        sourceConnectionId: source.conn.id,
        sourceDatabase: source.database || undefined,
        sourceTable: source.tableName,
        targetConnectionId: targetConn.id,
        targetDatabase: targetDatabase || undefined,
        targetTable: trimmedTarget,
        includeData,
        taskId,
      });
      await onCopied(targetConn, targetDatabase, res.targetTable);
      onNotify(res.message);
      onClose();
    } catch (err) {
      onNotify(`粘贴表失败: ${String(err)}`, true);
    } finally {
      activeTaskIdRef.current = null;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(5, 8, 16, 0.62)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="island-card w-full max-w-xl overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
      >
        {/* Header */}
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <ClipboardPaste size={16} style={{ color: 'var(--accent)' }} />
            <span>粘贴数据表</span>
            {isCrossEngine && (
              <span
                className="px-1.5 py-0.5 rounded text-[11px] font-medium"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                跨引擎转换
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="btn-ferro disabled:opacity-40"
          >
            <X size={14} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-4 text-xs">
          {/* Source -> Target Card */}
          <div
            className="p-3 rounded-xl border grid grid-cols-[1fr_auto_1fr] items-center gap-3"
            style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}
          >
            <div className="min-w-0 space-y-1">
              <div className="text-[11px] flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                <DriverBadge driver={source.conn.driver} />
                <span className="truncate">{source.conn.name}</span>
              </div>
              <div className="font-mono font-bold truncate" title={`${source.database}.${source.tableName}`}>
                {source.database ? `${source.database}.` : ''}
                {source.tableName}
              </div>
              {typeof source.rowEstimate === 'number' && source.rowEstimate >= 0 && (
                <div className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                  约 {source.rowEstimate.toLocaleString()} 行
                </div>
              )}
            </div>

            <ArrowRight size={16} style={{ color: 'var(--accent)' }} />

            <div className="min-w-0 space-y-1">
              <div className="text-[11px] flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                <DriverBadge driver={targetConn.driver} />
                <span className="truncate">{targetConn.name}</span>
              </div>
              <div className="font-mono font-bold truncate">
                {targetDatabase ? `${targetDatabase}.` : ''}
                {trimmedTarget || '待输入表名'}
              </div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {isCrossConn ? '跨连接流式写入' : '同连接服务端直拷'}
              </div>
            </div>
          </div>

          {/* Target Table Name */}
          <div className="space-y-1.5">
            <label className="font-semibold block" style={{ color: 'var(--text-secondary)' }}>
              目标表名
            </label>
            <input
              autoFocus
              type="text"
              disabled={submitting}
              value={targetTableName}
              onChange={(e) => setTargetTableName(e.target.value)}
              placeholder="输入新表名..."
              className="input-ferro w-full font-mono"
            />
            {isDuplicate && (
              <div className="text-[11px] flex items-center gap-1.5" style={{ color: 'var(--danger)' }}>
                <AlertTriangle size={12} />
                <span>目标库中已存在同名表「{trimmedTarget}」，请换一个表名</span>
              </div>
            )}
          </div>

          {/* Copy Mode Options */}
          <div className="space-y-1.5">
            <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
              复制模式
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setIncludeData(true)}
                className="p-3 rounded-xl border text-left transition cursor-pointer disabled:opacity-60"
                style={{
                  borderColor: includeData ? 'var(--accent)' : 'var(--border-color)',
                  background: includeData ? 'var(--accent-soft)' : 'var(--surface-bg)',
                }}
              >
                <div className="flex items-center gap-2 font-bold mb-1" style={{ color: includeData ? 'var(--accent)' : 'var(--text-primary)' }}>
                  <Layers size={14} />
                  <span>结构与数据</span>
                </div>
                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  创建表结构、索引并完整复制表内全部记录
                </div>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => setIncludeData(false)}
                className="p-3 rounded-xl border text-left transition cursor-pointer disabled:opacity-60"
                style={{
                  borderColor: !includeData ? 'var(--accent)' : 'var(--border-color)',
                  background: !includeData ? 'var(--accent-soft)' : 'var(--surface-bg)',
                }}
              >
                <div className="flex items-center gap-2 font-bold mb-1" style={{ color: !includeData ? 'var(--accent)' : 'var(--text-primary)' }}>
                  <Table2 size={14} />
                  <span>仅复制表结构</span>
                </div>
                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  仅创建空表结构、主键与索引，不复制行数据
                </div>
              </button>
            </div>
          </div>

          {isLargeTable && (
            <div
              className="px-3 py-2.5 rounded-xl border flex items-start gap-2 leading-relaxed"
              style={{
                background: 'var(--warning-soft)',
                borderColor: 'var(--warning)',
                color: 'var(--warning)',
              }}
            >
              <AlertTriangle size={14} className="shrink-0 mt-0.5" />
              <div>
                源表估算约有 <span className="font-mono font-bold">{source.rowEstimate?.toLocaleString()}</span> 行。复制全部数据耗时可能较长；若仅需建同构空表，建议选择「仅复制表结构」。
              </div>
            </div>
          )}

          {isProd && (
            <div
              className="p-3 rounded-xl border space-y-2"
              style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger)' }}
            >
              <div className="flex items-center gap-2 font-semibold" style={{ color: 'var(--danger)' }}>
                <Database size={14} />
                <span>目标为生产环境 (PROD)，请输入 PROD 以确认创建表并写入</span>
              </div>
              <input
                type="text"
                disabled={submitting}
                value={prodConfirm}
                onChange={(e) => setProdConfirm(e.target.value)}
                placeholder="输入 PROD 确认..."
                className="input-ferro w-full font-mono"
              />
            </div>
          )}

          {submitting && (
            <div
              className="p-3 rounded-xl border space-y-2"
              style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-medium" style={{ color: 'var(--accent)' }}>
                  <Loader2 size={14} className="animate-spin shrink-0" />
                  <span>{progress?.message || '正在执行复制任务...'}</span>
                </div>
                {typeof progress?.percent === 'number' && (
                  <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {progress.percent.toFixed(1)}%
                  </span>
                )}
              </div>
              {typeof progress?.percent === 'number' && (
                <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--surface-hover)' }}>
                  <div
                    className="h-full transition-all duration-150"
                    style={{
                      width: `${Math.min(100, Math.max(4, progress.percent))}%`,
                      background: 'var(--accent)',
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 pt-1">
            {submitting ? (
              <button
                type="button"
                onClick={() => void handleCancelCopy()}
                className="btn-ferro"
                style={{ color: 'var(--danger)', borderColor: 'var(--danger)' }}
              >
                <OctagonX size={13} />
                <span>停止复制</span>
              </button>
            ) : (
              <>
                <button type="button" onClick={onClose} className="btn-ferro">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={!canSubmit}
                  className="btn-ferro btn-ferro-accent disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <Check size={13} />
                  <span>{includeData ? '粘贴结构与数据' : '仅粘贴表结构'}</span>
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
