import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  History,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type { CellValue } from '../types/ferro';
import { copyTextToClipboard } from '../utils/clipboard';
import type { CommitDiffItem, TableCommitRecord } from '../utils/mutationHistory';

interface MutationHistoryModalProps {
  open: boolean;
  tableName: string;
  database?: string;
  isProd: boolean;
  records: TableCommitRecord[];
  onClose: () => void;
  onRequestRollback: (record: TableCommitRecord) => void;
  onDeleteRecord: (recordId: string) => void;
  onClearAll: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const MAX_DISPLAY_ITEMS = 50;

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatDiffCell(val: CellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') {
    const s = JSON.stringify(val);
    return s.length > 90 ? `${s.slice(0, 87)}...` : s;
  }
  const s = String(val);
  return s.length > 90 ? `${s.slice(0, 87)}...` : s;
}

function renderKindBadge(kind: CommitDiffItem['kind']) {
  if (kind === 'update') {
    return (
      <span
        className="px-1.5 py-0.5 rounded text-[11px] font-semibold shrink-0"
        style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
      >
        修改
      </span>
    );
  }
  if (kind === 'delete') {
    return (
      <span
        className="px-1.5 py-0.5 rounded text-[11px] font-semibold shrink-0"
        style={{
          background: 'color-mix(in srgb, var(--danger) 15%, transparent)',
          color: 'var(--danger)',
        }}
      >
        删除
      </span>
    );
  }
  return (
    <span
      className="px-1.5 py-0.5 rounded text-[11px] font-semibold shrink-0"
      style={{
        background: 'color-mix(in srgb, #10b981 16%, transparent)',
        color: '#10b981',
      }}
    >
      新增
    </span>
  );
}

export const MutationHistoryModal: React.FC<MutationHistoryModalProps> = ({
  open,
  tableName,
  database,
  isProd,
  records,
  onClose,
  onRequestRollback,
  onDeleteRecord,
  onClearAll,
  onNotify,
}) => {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [sqlTabById, setSqlTabById] = useState<Record<string, 'rollback' | 'forward'>>({});

  useEffect(() => {
    if (!open) return;
    setExpandedId(records[0]?.id ?? null);
  }, [open, records]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const targetLabel = database ? `${database}.${tableName}` : tableName;

  const handleCopyRollbackSql = async (record: TableCommitRecord) => {
    const text = record.rollbackSql || '-- 无可执行回滚 SQL';
    const ok = await copyTextToClipboard(text);
    onNotify(ok ? '已复制回滚 SQL' : '复制失败，请检查剪贴板权限', !ok);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(2, 6, 16, 0.7)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="w-full max-w-4xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col"
        style={{
          background: 'var(--surface-elevated)',
          borderColor: 'var(--border-strong)',
          maxHeight: '86vh',
        }}
      >
        {/* Header */}
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between gap-3"
          style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
        >
          <div className="min-w-0 flex items-center gap-2.5 flex-wrap">
            <History size={16} style={{ color: 'var(--accent)' }} />
            <span className="font-bold text-sm" style={{ color: 'var(--text-primary)' }}>
              变更历史与回滚
            </span>
            <span
              className="px-2 py-0.5 rounded font-mono text-xs truncate max-w-[300px]"
              style={{ background: 'var(--surface-hover)', color: 'var(--text-secondary)' }}
              title={targetLabel}
            >
              {targetLabel}
            </span>
            <span
              className="px-1.5 py-0.5 rounded-full font-mono text-[11px] leading-none"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              {records.length} 条记录
            </span>
            {isProd && (
              <span
                className="px-1.5 py-0.5 rounded text-[11px] font-semibold"
                style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
              >
                生产环境 · 回滚需二次确认
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {records.length > 0 && (
              <button
                type="button"
                onClick={onClearAll}
                className="btn-ferro"
                style={{ color: 'var(--danger)' }}
                title="清空本表所有提交快照"
              >
                <Trash2 size={12} />
                <span>清空历史</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg cursor-pointer hover:opacity-80"
              style={{ color: 'var(--text-muted)' }}
              title="关闭 (Esc)"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-4 flex-1 min-h-0 overflow-y-auto nice-scroll space-y-3">
          {records.length === 0 ? (
            <div className="py-16 px-6 text-center space-y-2">
              <div
                className="mx-auto w-10 h-10 rounded-full flex items-center justify-center"
                style={{ background: 'var(--surface-hover)', color: 'var(--text-muted)' }}
              >
                <History size={18} />
              </div>
              <div className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                暂无已提交的表格变更快照
              </div>
              <p className="text-xs max-w-md mx-auto leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                在表格中执行修改、删除或新增并「提交变更」后，系统会自动记录改前/改后快照与反向补偿 SQL，方便随时核对并一键回滚。
              </p>
            </div>
          ) : (
            records.map((record) => {
              const isExpanded = expandedId === record.id;
              const sqlTab = sqlTabById[record.id] ?? 'rollback';
              const shownItems = record.items.slice(0, MAX_DISPLAY_ITEMS);
              const hiddenItemCount = Math.max(0, record.items.length - shownItems.length);

              return (
                <div
                  key={record.id}
                  className="rounded-xl border overflow-hidden"
                  style={{
                    borderColor: isExpanded ? 'var(--border-strong)' : 'var(--border-color)',
                    background: 'var(--island-bg)',
                  }}
                >
                  {/* Card Header */}
                  <button
                    type="button"
                    onClick={() => setExpandedId(isExpanded ? null : record.id)}
                    className="w-full px-4 py-3 text-left flex items-center justify-between gap-3 cursor-pointer hover:bg-black/5 dark:hover:bg-white/5"
                  >
                    <div className="min-w-0 flex items-center gap-2.5 flex-wrap">
                      {isExpanded ? (
                        <ChevronDown size={14} style={{ color: 'var(--text-muted)' }} />
                      ) : (
                        <ChevronRight size={14} style={{ color: 'var(--text-muted)' }} />
                      )}
                      <span
                        className="font-mono text-xs font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                        title={record.committedAt}
                      >
                        {formatTimestamp(record.committedAt)}
                      </span>

                      {record.summary.updates > 0 && (
                        <span
                          className="px-1.5 py-0.5 rounded font-mono text-[11px]"
                          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                        >
                          ~{record.summary.updates} 修改
                        </span>
                      )}
                      {record.summary.inserts > 0 && (
                        <span
                          className="px-1.5 py-0.5 rounded font-mono text-[11px]"
                          style={{
                            background: 'color-mix(in srgb, #10b981 16%, transparent)',
                            color: '#10b981',
                          }}
                        >
                          +{record.summary.inserts} 新增
                        </span>
                      )}
                      {record.summary.deletes > 0 && (
                        <span
                          className="px-1.5 py-0.5 rounded font-mono text-[11px]"
                          style={{
                            background: 'color-mix(in srgb, var(--danger) 15%, transparent)',
                            color: 'var(--danger)',
                          }}
                        >
                          -{record.summary.deletes} 删除
                        </span>
                      )}

                      <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                        影响 {record.affectedRows} 行
                      </span>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {record.hasApproximateRollback && (
                        <span
                          className="px-1.5 py-0.5 rounded text-[11px] font-medium"
                          style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
                        >
                          含自增匹配
                        </span>
                      )}
                      {record.rolledBackAt && (
                        <span
                          className="px-2 py-0.5 rounded-full text-[11px] font-semibold"
                          style={{ background: 'var(--surface-hover)', color: 'var(--text-secondary)' }}
                          title={`上次已于 ${formatTimestamp(record.rolledBackAt)} 执行回滚`}
                        >
                          已回滚
                        </span>
                      )}
                    </div>
                  </button>

                  {/* Expanded Body */}
                  {isExpanded && (
                    <div
                      className="px-4 pb-4 pt-3 border-t space-y-3"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      {(record.hasApproximateRollback ||
                        record.hasMssqlIdentityRestore ||
                        record.unrollbackableCount > 0) && (
                        <div
                          className="px-3 py-2 rounded-lg border flex items-start gap-2 text-xs leading-relaxed"
                          style={{
                            background: 'var(--warning-soft)',
                            borderColor: 'color-mix(in srgb, var(--warning) 40%, transparent)',
                            color: 'var(--warning)',
                          }}
                        >
                          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                          <div className="space-y-0.5">
                            {record.hasApproximateRollback && (
                              <div>
                                本次提交包含未显式指定主键的新增行，回滚时将按插入字段值匹配删除，请在确认预览后执行。
                              </div>
                            )}
                            {record.unrollbackableCount > 0 && (
                              <div>
                                其中 {record.unrollbackableCount} 条空值新增行无法自动构造定位条件，已从自动回滚语句中略过。
                              </div>
                            )}
                            {record.hasMssqlIdentityRestore && (
                              <div>
                                SQL Server 恢复含自增标识列的已删除行时，若数据库拒绝显式插入自增值，请复制 SQL 并在前置加上{' '}
                                <code className="font-mono">SET IDENTITY_INSERT {tableName} ON;</code>。
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Structured Diff List */}
                      <div className="space-y-2 max-h-[240px] overflow-y-auto nice-scroll pr-1">
                        {shownItems.map((item, idx) => (
                          <div
                            key={`${record.id}-item-${idx}`}
                            className="rounded-lg border px-3 py-2 text-xs space-y-1.5"
                            style={{
                              borderColor: 'var(--border-color)',
                              background: 'var(--surface-elevated)',
                            }}
                          >
                            <div className="flex items-center gap-2 flex-wrap">
                              {renderKindBadge(item.kind)}
                              <span
                                className="font-mono text-[11px]"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {item.pkSummary}
                              </span>
                            </div>

                            {item.kind === 'update' ? (
                              <div className="space-y-1">
                                {item.fieldDiffs.map((diff) => (
                                  <div
                                    key={diff.col}
                                    className="flex items-center gap-2 flex-wrap font-mono text-[11px]"
                                  >
                                    <span style={{ color: 'var(--text-muted)' }}>{diff.col}:</span>
                                    <span
                                      className="px-1.5 py-0.5 rounded line-through"
                                      style={{
                                        background: 'color-mix(in srgb, var(--danger) 12%, transparent)',
                                        color: 'var(--danger)',
                                      }}
                                    >
                                      {formatDiffCell(diff.before)}
                                    </span>
                                    <span style={{ color: 'var(--text-muted)' }}>→</span>
                                    <span
                                      className="px-1.5 py-0.5 rounded"
                                      style={{
                                        background: 'var(--accent-soft)',
                                        color: 'var(--accent)',
                                      }}
                                    >
                                      {formatDiffCell(diff.after)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px]">
                                {item.fieldDiffs.map((diff) => {
                                  const shownVal = item.kind === 'delete' ? diff.before : diff.after;
                                  return (
                                    <span key={diff.col} style={{ color: 'var(--text-secondary)' }}>
                                      <span style={{ color: 'var(--text-muted)' }}>{diff.col}=</span>
                                      <span>{formatDiffCell(shownVal)}</span>
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        ))}
                        {hiddenItemCount > 0 && (
                          <div className="text-[11px] font-mono px-1" style={{ color: 'var(--text-muted)' }}>
                            另有 {hiddenItemCount} 行变更未在摘要中展开，完整 SQL 可在下方查看
                          </div>
                        )}
                      </div>

                      {/* SQL Preview Tabs */}
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setSqlTabById((prev) => ({ ...prev, [record.id]: 'rollback' }))
                            }
                            className="btn-ferro text-xs"
                            style={
                              sqlTab === 'rollback'
                                ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                                : undefined
                            }
                          >
                            反向回滚 SQL
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setSqlTabById((prev) => ({ ...prev, [record.id]: 'forward' }))
                            }
                            className="btn-ferro text-xs"
                            style={
                              sqlTab === 'forward'
                                ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                                : undefined
                            }
                          >
                            原提交 SQL
                          </button>
                        </div>

                        <pre
                          className="p-3 rounded-lg border font-mono text-[12px] leading-relaxed overflow-auto nice-scroll max-h-[160px] whitespace-pre-wrap break-all"
                          style={{
                            borderColor: 'var(--border-color)',
                            background: 'var(--surface-elevated)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          {sqlTab === 'rollback'
                            ? record.rollbackSql || '-- 无可执行回滚 SQL'
                            : record.forwardSql}
                        </pre>
                      </div>

                      {/* Footer Actions */}
                      <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCopyRollbackSql(record)}
                            className="btn-ferro"
                          >
                            <Copy size={12} />
                            <span>复制回滚 SQL</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeleteRecord(record.id)}
                            className="btn-ferro"
                            style={{ color: 'var(--text-muted)' }}
                            title="删除该条快照记录"
                          >
                            <Trash2 size={12} />
                            <span>删除记录</span>
                          </button>
                        </div>

                        <button
                          type="button"
                          disabled={record.rollbackMutations.length === 0}
                          onClick={() => onRequestRollback(record)}
                          className="btn-ferro btn-ferro-accent disabled:opacity-45 disabled:cursor-not-allowed"
                          title={
                            record.rollbackMutations.length === 0
                              ? '没有可自动执行的回滚语句'
                              : '预览反向 SQL 并回滚本次提交'
                          }
                        >
                          <RotateCcw size={13} />
                          <span>{record.rolledBackAt ? '再次回滚' : '回滚本次提交'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-3"
          style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
        >
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            提示：建议优先回滚最新一次提交；Esc 关闭面板
          </span>
          <button type="button" onClick={onClose} className="btn-ferro">
            关闭
          </button>
        </div>
      </div>
    </div>
  );
};
