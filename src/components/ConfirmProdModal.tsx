import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy, X } from 'lucide-react';
import { copyTextToClipboard } from '../utils/clipboard';

interface ConfirmProdModalProps {
  open: boolean;
  isProd: boolean;
  sqlPreview?: string;
  description?: string;
  title?: string;
  danger?: boolean;
  requiredWord?: string;
  confirmLabel?: string;
  confirmPrompt?: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export const ConfirmProdModal: React.FC<ConfirmProdModalProps> = ({
  open,
  isProd,
  sqlPreview,
  description,
  title,
  danger = false,
  requiredWord,
  confirmLabel,
  confirmPrompt,
  onClose,
  onConfirm,
}) => {
  const [confirmWord, setConfirmWord] = useState('');
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setConfirmWord('');
    setCopied(false);
  }, [open, requiredWord]);

  const handleCopySql = async () => {
    if (!sqlPreview?.trim()) return;
    const ok = await copyTextToClipboard(sqlPreview);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, running, onClose]);

  if (!open) return null;

  const effectiveDanger = danger || isProd;
  const expectedWord = requiredWord ?? (isProd ? 'PROD' : null);
  const canConfirm =
    !expectedWord ||
    (requiredWord
      ? confirmWord.trim() === requiredWord
      : confirmWord.trim().toUpperCase() === 'PROD');

  const handleConfirm = async () => {
    if (!canConfirm) return;
    setRunning(true);
    try {
      await onConfirm();
      setConfirmWord('');
      onClose();
    } finally {
      setRunning(false);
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
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{
            borderColor: 'var(--border-color)',
            background: effectiveDanger ? 'var(--danger-soft)' : 'transparent',
          }}
        >
          <div
            className="flex items-center gap-2 font-bold text-sm"
            style={{ color: effectiveDanger ? 'var(--danger)' : 'var(--text-primary)' }}
          >
            {effectiveDanger && <AlertTriangle size={16} />}
            <span>{title ?? (isProd ? '生产环境写入保护 · 请二次确认' : '预览即将执行的 SQL 语句')}</span>
          </div>
          <button type="button" onClick={onClose} className="btn-ferro">
            <X size={14} />
          </button>
        </div>

        <div className="p-5 flex flex-col gap-4 text-xs">
          {isProd && requiredWord && (
            <div
              className="px-3.5 py-2.5 rounded-xl border font-semibold leading-relaxed"
              style={{
                background: 'var(--danger-soft)',
                borderColor: 'var(--danger)',
                color: 'var(--danger)',
              }}
            >
              当前连接为生产环境 (PROD)，请确认以下高危变更影响范围。
            </div>
          )}

          {description && (
            <div
              className="px-3.5 py-3 rounded-xl border leading-relaxed whitespace-pre-line"
              style={{
                background: 'var(--surface-bg)',
                borderColor: 'var(--border-color)',
                color: 'var(--text-secondary)',
              }}
            >
              {description}
            </div>
          )}

          {sqlPreview && sqlPreview.trim().length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  SQL 语句预览
                </span>
                <button
                  type="button"
                  onClick={handleCopySql}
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
                className="p-3.5 rounded-xl border font-mono leading-6 max-h-60 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words nice-scroll select-text cursor-text m-0"
                style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}
              >
                {sqlPreview}
              </pre>
            </div>
          )}

          {expectedWord && (
            <div className="flex flex-col gap-2.5 pt-1">
              <label
                htmlFor="confirm-prod-word-input"
                className="block font-semibold leading-relaxed"
                style={{ color: 'var(--danger)' }}
              >
                {confirmPrompt ?? '请输入 PROD 确认向生产数据库提交上述变更：'}
              </label>
              <input
                id="confirm-prod-word-input"
                autoFocus
                type="text"
                value={confirmWord}
                onChange={(e) => setConfirmWord(e.target.value)}
                placeholder={requiredWord ? `输入 ${requiredWord}` : '输入 PROD'}
                className="input-ferro w-full font-mono py-2"
              />
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="btn-ferro">
              取消
            </button>
            <button
              type="button"
              disabled={!canConfirm || running}
              onClick={handleConfirm}
              className={
                danger
                  ? 'btn-ferro disabled:opacity-40 disabled:cursor-not-allowed'
                  : 'btn-ferro btn-ferro-accent disabled:opacity-40 disabled:cursor-not-allowed'
              }
              style={
                danger
                  ? {
                      background: 'var(--danger)',
                      borderColor: 'var(--danger)',
                      color: '#ffffff',
                    }
                  : undefined
              }
            >
              {running ? '执行中...' : confirmLabel ?? '确认执行'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
