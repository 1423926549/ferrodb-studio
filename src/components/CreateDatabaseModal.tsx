import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, Database, X } from 'lucide-react';
import { api, buildCreateDatabaseSql } from '../api/tauri';
import type { ConnectionConfig } from '../types/ferro';
import { copyTextToClipboard } from '../utils/clipboard';
import { DriverBadge } from './DriverBadge';
import { FerroSelect } from './FerroSelect';

interface CreateDatabaseModalProps {
  open: boolean;
  conn: ConnectionConfig | null;
  onClose: () => void;
  onCreated: (conn: ConnectionConfig, dbName: string) => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

const MYSQL_CHARSET_COLLATIONS: Record<string, string[]> = {
  utf8mb4: ['utf8mb4_unicode_ci', 'utf8mb4_0900_ai_ci', 'utf8mb4_general_ci', 'utf8mb4_bin'],
  utf8mb3: ['utf8mb3_general_ci', 'utf8mb3_unicode_ci', 'utf8mb3_bin'],
  latin1: ['latin1_swedish_ci', 'latin1_general_ci', 'latin1_bin'],
  gbk: ['gbk_chinese_ci', 'gbk_bin'],
  ascii: ['ascii_general_ci', 'ascii_bin'],
};

const PG_ENCODINGS = ['UTF8', 'SQL_ASCII', 'LATIN1'];

export const CreateDatabaseModal: React.FC<CreateDatabaseModalProps> = ({
  open,
  conn,
  onClose,
  onCreated,
  onNotify,
}) => {
  const [name, setName] = useState('');
  const [charset, setCharset] = useState('utf8mb4');
  const [collation, setCollation] = useState('utf8mb4_unicode_ci');
  const [encoding, setEncoding] = useState('UTF8');
  const [template, setTemplate] = useState('');
  const [mssqlCollation, setMssqlCollation] = useState('');
  const [prodConfirm, setProdConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setCharset('utf8mb4');
    setCollation('utf8mb4_unicode_ci');
    setEncoding('UTF8');
    setTemplate('');
    setMssqlCollation('');
    setProdConfirm('');
    setSubmitting(false);
    setCopied(false);
  }, [open, conn?.id]);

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

  const trimmedName = name.trim();

  const ddlPreview = useMemo(() => {
    if (!conn) return '';
    const displayName = trimmedName || '<database_name>';
    if (conn.driver === 'mysql') {
      return buildCreateDatabaseSql('mysql', { name: displayName, charset, collation });
    }
    if (conn.driver === 'postgres') {
      return buildCreateDatabaseSql('postgres', {
        name: displayName,
        encoding,
        template: template.trim() || undefined,
      });
    }
    if (conn.driver === 'mssql') {
      return buildCreateDatabaseSql('mssql', {
        name: displayName,
        collation: mssqlCollation.trim() || undefined,
      });
    }
    return buildCreateDatabaseSql(conn.driver, { name: displayName });
  }, [conn, trimmedName, charset, collation, encoding, template, mssqlCollation]);

  if (!open || !conn) return null;

  const isProd = conn.env === 'prod';
  const prodOk = !isProd || prodConfirm.trim().toUpperCase() === 'PROD';
  const canSubmit = trimmedName.length > 0 && prodOk && !submitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const ddlSql =
        conn.driver === 'mysql'
          ? buildCreateDatabaseSql('mysql', { name: trimmedName, charset, collation })
          : conn.driver === 'postgres'
            ? buildCreateDatabaseSql('postgres', {
                name: trimmedName,
                encoding,
                template: template.trim() || undefined,
              })
            : conn.driver === 'mssql'
              ? buildCreateDatabaseSql('mssql', {
                  name: trimmedName,
                  collation: mssqlCollation.trim() || undefined,
                })
              : buildCreateDatabaseSql(conn.driver, { name: trimmedName });

      await api.applyDdl({ connectionId: conn.id, ddlSql });
      await onCreated(conn, trimmedName);
      onClose();
    } catch (err) {
      onNotify(`创建数据库失败: ${String(err)}`, true);
    } finally {
      setSubmitting(false);
    }
  };

  const mysqlCollations = MYSQL_CHARSET_COLLATIONS[charset] ?? [];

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
            <Database size={16} style={{ color: isProd ? 'var(--danger)' : 'var(--accent)' }} />
            <span>新建数据库</span>
            <DriverBadge driver={conn.driver} />
            <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
              {conn.name}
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

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          <label className="block space-y-1.5">
            <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
              数据库名称 *
            </span>
            <input
              autoFocus
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如: app_analytics"
              className="input-ferro w-full font-mono"
            />
          </label>

          {conn.driver === 'mysql' && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  字符集 (Charset)
                </span>
                <FerroSelect
                  value={charset}
                  options={Object.keys(MYSQL_CHARSET_COLLATIONS).map((cs) => ({
                    value: cs,
                    label: cs,
                  }))}
                  onChange={(nextCharset) => {
                    setCharset(nextCharset);
                    const presets = MYSQL_CHARSET_COLLATIONS[nextCharset];
                    if (presets && presets.length > 0) {
                      setCollation(presets[0]);
                    }
                  }}
                  mono
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5">
                <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  排序规则 (Collation)
                </span>
                <FerroSelect
                  value={collation}
                  options={mysqlCollations.map((col) => ({
                    value: col,
                    label: col,
                  }))}
                  onChange={setCollation}
                  mono
                  className="w-full"
                />
              </div>
            </div>
          )}

          {conn.driver === 'postgres' && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="block font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  字符编码 (ENCODING)
                </span>
                <FerroSelect
                  value={encoding}
                  options={PG_ENCODINGS.map((enc) => ({
                    value: enc,
                    label: enc,
                  }))}
                  onChange={setEncoding}
                  mono
                  className="w-full"
                />
              </div>

              <label className="block space-y-1.5">
                <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  模板库 (TEMPLATE，可选)
                </span>
                <input
                  type="text"
                  value={template}
                  onChange={(e) => setTemplate(e.target.value)}
                  placeholder="默认留空 (如 template0)"
                  className="input-ferro w-full font-mono"
                />
              </label>
            </div>
          )}

          {conn.driver === 'mssql' && (
            <label className="block space-y-1.5">
              <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                排序规则 (COLLATE，可选)
              </span>
              <input
                type="text"
                value={mssqlCollation}
                onChange={(e) => setMssqlCollation(e.target.value)}
                placeholder="默认留空，例如 SQL_Latin1_General_CP1_CI_AS"
                className="input-ferro w-full font-mono"
              />
            </label>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                DDL SQL 预览
              </span>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyTextToClipboard(ddlPreview);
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
              {ddlPreview}
            </pre>
          </div>

          {isProd && (
            <label className="block space-y-1.5">
              <span
                className="font-semibold flex items-center gap-1.5"
                style={{ color: 'var(--danger)' }}
              >
                <AlertTriangle size={13} />
                <span>当前为生产环境 (PROD)，请输入 PROD 确认建库：</span>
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
              {submitting ? '创建中...' : '确认创建'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
