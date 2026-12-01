import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, Edit3, X } from 'lucide-react';
import { api, buildRenameTableSql, resolveRenamedTableName } from '../api/tauri';
import type { ConnectionConfig } from '../types/ferro';
import { copyTextToClipboard } from '../utils/clipboard';
import { DriverBadge } from './DriverBadge';

interface RenameTableModalProps {
  open: boolean;
  conn: ConnectionConfig | null;
  database?: string;
  tableName: string;
  onClose: () => void;
  onRenamed: (
    conn: ConnectionConfig,
    database: string | undefined,
    oldTableName: string,
    newFullTableName: string,
  ) => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const RenameTableModal: React.FC<RenameTableModalProps> = ({
  open,
  conn,
  database,
  tableName,
  onClose,
  onRenamed,
  onNotify,
}) => {
  const { schemaPrefix, shortOldName } = useMemo(() => {
    const dotIdx = tableName.lastIndexOf('.');
    if (dotIdx > 0 && (conn?.driver === 'postgres' || conn?.driver === 'mssql' || conn?.driver === 'oracle')) {
      return {
        schemaPrefix: tableName.slice(0, dotIdx + 1),
        shortOldName: tableName.slice(dotIdx + 1),
      };
    }
    return { schemaPrefix: '', shortOldName: tableName };
  }, [tableName, conn?.driver]);

  const [newName, setNewName] = useState(shortOldName);
  const [prodConfirm, setProdConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setNewName(shortOldName);
    setProdConfirm('');
    setSubmitting(false);
    setCopied(false);
  }, [open, shortOldName, conn?.id, database]);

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

  const trimmedNewShort = useMemo(() => {
    const t = newName.trim();
    const dotIdx = t.lastIndexOf('.');
    return dotIdx >= 0 ? t.slice(dotIdx + 1).trim() : t;
  }, [newName]);

  const resolvedNewFullName = useMemo(() => {
    if (!conn) return trimmedNewShort;
    return resolveRenamedTableName(conn.driver, tableName, trimmedNewShort || shortOldName);
  }, [conn, tableName, trimmedNewShort, shortOldName]);

  const sqlPreview = useMemo(() => {
    if (!conn) return '';
    return buildRenameTableSql(
      conn.driver,
      database,
      tableName,
      trimmedNewShort || '<new_table_name>',
    );
  }, [conn, database, tableName, trimmedNewShort]);

  if (!open || !conn) return null;

  const isProd = conn.env === 'prod';
  const prodOk = !isProd || prodConfirm.trim().toUpperCase() === 'PROD';
  const changed = trimmedNewShort.length > 0 && trimmedNewShort !== shortOldName;
  const canSubmit = changed && prodOk && !submitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const ddlSql = buildRenameTableSql(conn.driver, database, tableName, trimmedNewShort);
      await api.applyDdl({ connectionId: conn.id, database, ddlSql });
      await onRenamed(conn, database, tableName, resolvedNewFullName);
      onClose();
    } catch (err) {
      onNotify(`重命名数据表失败: ${String(err)}`, true);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(5, 8, 16, 0.62)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="island-card w-full max-w-lg overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{
            borderColor: 'var(--border-color)',
            background: isProd ? 'var(--danger-soft)' : 'transparent',
          }}
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <Edit3 size={16} style={{ color: isProd ? 'var(--danger)' : 'var(--accent)' }} />
            <span>重命名数据表</span>
            <DriverBadge driver={conn.driver} />
            <span className="text-xs font-medium truncate max-w-[140px]" style={{ color: 'var(--text-muted)' }}>
              {database ?? conn.name}
            </span>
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

        <form onSubmit={handleSubmit} className="p-5 flex flex-col gap-4 text-xs">
          <div className="space-y-1.5">
            <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
              原表名
            </span>
            <div
              className="px-3 py-2 rounded-lg border font-mono"
              style={{
                background: 'var(--surface-bg)',
                borderColor: 'var(--border-color)',
                color: 'var(--text-muted)',
              }}
            >
              {tableName}
            </div>
          </div>

          <label className="block space-y-1.5">
            <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
              新表名 *
            </span>
            <div className="flex items-center gap-1.5">
              {schemaPrefix && (
                <span
                  className="px-2.5 py-2 rounded-lg border font-mono shrink-0"
                  style={{
                    background: 'var(--surface-bg)',
                    borderColor: 'var(--border-color)',
                    color: 'var(--text-muted)',
                  }}
                >
                  {schemaPrefix}
                </span>
              )}
              <input
                autoFocus
                type="text"
                value={newName}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="请输入新表名"
                className="input-ferro w-full font-mono"
              />
            </div>
          </label>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                SQL 语句预览
              </span>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyTextToClipboard(sqlPreview);
                  if (ok) {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1800);
                  }
                }}
                className="btn-ferro py-1 px-2.5"
              >
                {copied ? (
                  <Check size={12} style={{ color: 'var(--success)' }} />
                ) : (
                  <Copy size={12} />
                )}
                <span>{copied ? '已复制' : '复制 SQL'}</span>
              </button>
            </div>
            <pre
              className="p-3 rounded-xl border font-mono leading-6 max-h-40 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words nice-scroll select-text cursor-text m-0"
              style={{
                background: 'var(--surface-bg)',
                borderColor: 'var(--border-color)',
                color: 'var(--text-primary)',
              }}
            >
              {sqlPreview}
            </pre>
          </div>

          {isProd && (
            <label className="block space-y-1.5">
              <span
                className="font-semibold flex items-center gap-1.5"
                style={{ color: 'var(--danger)' }}
              >
                <AlertTriangle size={13} />
                <span>当前为生产环境 (PROD)，请输入 PROD 确认重命名：</span>
              </span>
              <input
                type="text"
                value={prodConfirm}
                onChange={(e) => setProdConfirm(e.target.value)}
                placeholder="输入 PROD"
                className="input-ferro w-full font-mono"
              />
            </label>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="btn-ferro disabled:opacity-40"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="btn-ferro btn-ferro-accent disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {submitting ? '执行中...' : '确认重命名'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
