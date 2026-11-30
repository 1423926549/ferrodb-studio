import React, { useEffect, useState } from 'react';
import { Braces, Check, Copy, Minimize2, X } from 'lucide-react';
import type { CellValue } from '../types/ferro';
import { copyTextToClipboard } from '../utils/clipboard';

interface CellDetailModalProps {
  open: boolean;
  columnName: string;
  dataType?: string;
  comment?: string | null;
  initialValue: CellValue;
  readOnly?: boolean;
  onClose: () => void;
  onApply?: (val: string, asNull: boolean) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

function serializeInitialValue(val: CellValue): { text: string; isNull: boolean } {
  if (val === null || val === undefined) {
    return { text: '', isNull: true };
  }
  if (typeof val === 'object') {
    return { text: JSON.stringify(val, null, 2), isNull: false };
  }
  return { text: String(val), isNull: false };
}

export const CellDetailModal: React.FC<CellDetailModalProps> = ({
  open,
  columnName,
  dataType,
  comment,
  initialValue,
  readOnly = false,
  onClose,
  onApply,
  onNotify,
}) => {
  const [draft, setDraft] = useState('');
  const [isNull, setIsNull] = useState(false);

  useEffect(() => {
    if (!open) return;
    const init = serializeInitialValue(initialValue);
    setDraft(init.text);
    setIsNull(init.isNull);
  }, [open, initialValue, columnName]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (!readOnly && onApply && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        onApply(draft, isNull);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, draft, isNull, readOnly, onClose, onApply]);

  if (!open) return null;

  const handleFormatJson = () => {
    if (isNull || !draft.trim()) {
      onNotify('当前内容为空，无法格式化 JSON', true);
      return;
    }
    try {
      const parsed = JSON.parse(draft);
      setDraft(JSON.stringify(parsed, null, 2));
      setIsNull(false);
    } catch {
      onNotify('当前内容不是有效的 JSON', true);
    }
  };

  const handleMinifyJson = () => {
    if (isNull || !draft.trim()) {
      onNotify('当前内容为空，无法压缩 JSON', true);
      return;
    }
    try {
      const parsed = JSON.parse(draft);
      setDraft(JSON.stringify(parsed));
      setIsNull(false);
    } catch {
      onNotify('当前内容不是有效的 JSON', true);
    }
  };

  const handleCopy = async () => {
    const text = isNull ? 'NULL' : draft;
    const ok = await copyTextToClipboard(text);
    if (ok) {
      onNotify('已复制单元格内容');
    } else {
      onNotify('复制失败，请检查剪贴板权限', true);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(2, 6, 16, 0.7)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="w-full max-w-2xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col"
        style={{
          background: 'var(--surface-elevated)',
          borderColor: 'var(--border-strong)',
          maxHeight: '84vh',
        }}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between gap-3"
          style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
        >
          <div className="min-w-0 flex items-center gap-2 flex-wrap">
            <span className="font-mono font-bold text-sm truncate" style={{ color: 'var(--text-primary)' }}>
              {columnName}
            </span>
            {dataType && (
              <span
                className="px-1.5 py-0.5 rounded font-mono text-[11px]"
                style={{ background: 'var(--surface-hover)', color: 'var(--text-secondary)' }}
              >
                {dataType}
              </span>
            )}
            {isNull && (
              <span
                className="px-1.5 py-0.5 rounded font-mono text-[11px] font-semibold"
                style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
              >
                NULL
              </span>
            )}
            <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
              {isNull ? '0 字符' : `${draft.length} 字符`}
            </span>
            {comment && (
              <span className="text-xs truncate max-w-[260px]" style={{ color: 'var(--text-muted)' }} title={comment}>
                · {comment}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg cursor-pointer hover:opacity-80 shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="关闭 (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 py-2.5 border-b flex items-center justify-between gap-2 flex-wrap" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex items-center gap-1.5 flex-wrap">
            <button type="button" onClick={handleFormatJson} className="btn-ferro">
              <Braces size={12} />
              <span>格式化 JSON</span>
            </button>
            <button type="button" onClick={handleMinifyJson} className="btn-ferro">
              <Minimize2 size={12} />
              <span>压缩 JSON</span>
            </button>
            <button type="button" onClick={() => void handleCopy()} className="btn-ferro">
              <Copy size={12} />
              <span>复制内容</span>
            </button>
          </div>
          {!readOnly && (
            <button
              type="button"
              onClick={() => {
                setDraft('');
                setIsNull(true);
              }}
              className="btn-ferro"
              style={
                isNull
                  ? { borderColor: 'var(--warning)', color: 'var(--warning)', background: 'var(--warning-soft)' }
                  : undefined
              }
            >
              设为 NULL
            </button>
          )}
        </div>

        <div className="p-4 flex-1 min-h-0 flex flex-col">
          <textarea
            autoFocus
            readOnly={readOnly}
            value={draft}
            placeholder={
              readOnly
                ? isNull
                  ? 'NULL'
                  : ''
                : isNull
                  ? '当前值为 NULL（直接输入即可转为非空文本）'
                  : '输入单元格内容...'
            }
            onChange={(e) => {
              if (readOnly) return;
              setDraft(e.target.value);
              setIsNull(false);
            }}
            spellCheck={false}
            className="input-ferro nice-scroll w-full flex-1 min-h-[280px] p-3 font-mono text-[13px] leading-relaxed resize-y"
          />
        </div>

        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-3"
          style={{ borderColor: 'var(--border-color)', background: 'var(--island-bg)' }}
        >
          <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
            {readOnly ? 'Esc 关闭（只读结果集，支持格式化 JSON 与复制）' : 'Ctrl + Enter 应用修改 · Esc 取消'}
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="btn-ferro">
              {readOnly ? '关闭' : '取消'}
            </button>
            {!readOnly && onApply && (
              <button
                type="button"
                onClick={() => onApply(draft, isNull)}
                className="btn-ferro btn-ferro-accent"
              >
                <Check size={13} />
                <span>应用修改</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
