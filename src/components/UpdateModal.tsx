import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { ArrowUpCircle, Check, CheckCircle2, Copy, Download, RefreshCw, X } from 'lucide-react';
import { copyTextToClipboard } from '../utils/clipboard';

const RELEASES_PAGE_URL = 'https://github.com/1423926549/ferrodb-studio/releases';
const CHECK_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const MAX_DOWNLOAD_ATTEMPTS = 3;

interface UpdateModalProps {
  open: boolean;
  initialUpdate: Update | null;
  onClose: () => void;
  onUpdateFound: (update: Update | null) => void;
}

type UpdateStatus = 'checking' | 'up-to-date' | 'available' | 'downloading' | 'installed' | 'error';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      tokens.push(
        <strong key={key++} className="font-semibold" style={{ color: 'var(--text-primary)' }}>
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      tokens.push(
        <code
          key={key++}
          className="font-mono text-[11px] px-1 py-0.5 rounded"
          style={{
            background: 'var(--surface-hover)',
            color: 'var(--accent)',
          }}
        >
          {token.slice(1, -1)}
        </code>,
      );
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    tokens.push(text.slice(lastIdx));
  }
  return tokens;
}

function renderReleaseNotes(body: string): React.ReactNode[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let key = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      blocks.push(
        <div
          key={key++}
          className="text-[13px] font-bold pt-1 first:pt-0 pb-0.5 border-b"
          style={{ color: 'var(--text-primary)', borderColor: 'var(--border-color)' }}
        >
          {renderInlineMarkdown(headingMatch[2])}
        </div>,
      );
      continue;
    }

    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      blocks.push(
        <div key={key++} className="flex items-start gap-2 pl-0.5" style={{ color: 'var(--text-secondary)' }}>
          <span
            className="mt-[7px] w-1.5 h-1.5 rounded-full shrink-0"
            style={{ background: 'var(--accent)' }}
          />
          <div className="min-w-0 flex-1 break-words">{renderInlineMarkdown(bulletMatch[1])}</div>
        </div>,
      );
      continue;
    }

    blocks.push(
      <p key={key++} className="m-0 break-words" style={{ color: 'var(--text-secondary)' }}>
        {renderInlineMarkdown(line)}
      </p>,
    );
  }

  return blocks;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({
  open,
  initialUpdate,
  onClose,
  onUpdateFound,
}) => {
  const [currentVersion, setCurrentVersion] = useState('0.1.0');
  const [status, setStatus] = useState<UpdateStatus>('checking');
  const [update, setUpdate] = useState<Update | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryNote, setRetryNote] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState<number | null>(null);

  const mountedRef = useRef(true);
  const initialUpdateRef = useRef<Update | null>(initialUpdate);
  initialUpdateRef.current = initialUpdate;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    getVersion()
      .then((v) => setCurrentVersion(v))
      .catch(() => setCurrentVersion('0.1.0'));
  }, []);

  const runCheck = useCallback(async () => {
    setStatus('checking');
    setErrorMsg(null);
    setRetryNote(null);
    setDownloadedBytes(0);
    setTotalBytes(null);
    try {
      const found = await check({ timeout: CHECK_TIMEOUT_MS });
      onUpdateFound(found);
      if (found) {
        setUpdate(found);
        setStatus('available');
      } else {
        setUpdate(null);
        setStatus('up-to-date');
      }
    } catch (err) {
      setErrorMsg(String(err));
      setStatus('error');
    }
  }, [onUpdateFound]);

  useEffect(() => {
    if (!open) return;
    setCopiedLink(false);
    setRetryNote(null);
    if (initialUpdateRef.current) {
      setUpdate(initialUpdateRef.current);
      setStatus('available');
      setErrorMsg(null);
      setDownloadedBytes(0);
      setTotalBytes(null);
    } else {
      void runCheck();
    }
  }, [open, runCheck]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && status !== 'downloading') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, status, onClose]);

  if (!open) return null;

  const manualReleaseUrl = update
    ? `${RELEASES_PAGE_URL}/tag/v${update.version}`
    : RELEASES_PAGE_URL;

  const handleCopyDownloadLink = async () => {
    const ok = await copyTextToClipboard(manualReleaseUrl);
    if (ok) {
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    }
  };

  const handleInstall = async () => {
    if (!update || status === 'downloading') return;
    setStatus('downloading');
    setErrorMsg(null);
    setRetryNote(null);

    for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt += 1) {
      if (!mountedRef.current) return;
      setDownloadedBytes(0);
      setTotalBytes(null);
      try {
        await update.downloadAndInstall(
          (event) => {
            if (!mountedRef.current) return;
            if (event.event === 'Started') {
              setTotalBytes(event.data.contentLength ?? null);
              setDownloadedBytes(0);
              setRetryNote(null);
            } else if (event.event === 'Progress') {
              setDownloadedBytes((prev) => prev + event.data.chunkLength);
            } else if (event.event === 'Finished') {
              setStatus('installed');
            }
          },
          { timeout: DOWNLOAD_TIMEOUT_MS },
        );
        if (!mountedRef.current) return;
        setRetryNote(null);
        setStatus('installed');
        await relaunch();
        return;
      } catch (err) {
        if (!mountedRef.current) return;
        if (attempt < MAX_DOWNLOAD_ATTEMPTS) {
          setRetryNote(
            `下载连接中断，1.5 秒后自动第 ${attempt + 1}/${MAX_DOWNLOAD_ATTEMPTS} 次重试...`,
          );
          await new Promise((resolve) => window.setTimeout(resolve, 1500));
        } else {
          setRetryNote(null);
          setErrorMsg(String(err));
          setStatus('error');
        }
      }
    }
  };

  const progressPct =
    totalBytes && totalBytes > 0
      ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
      : null;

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
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <ArrowUpCircle size={17} style={{ color: 'var(--accent)' }} />
            <span>应用在线更新 · GitHub Releases</span>
          </div>
          <button
            type="button"
            disabled={status === 'downloading'}
            onClick={onClose}
            className="btn-ferro disabled:opacity-40"
          >
            <X size={14} />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border" style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}>
            <span style={{ color: 'var(--text-secondary)' }}>当前安装版本</span>
            <span className="font-mono font-bold px-2 py-0.5 rounded" style={{ background: 'var(--surface-hover)' }}>
              v{currentVersion}
            </span>
          </div>

          {status === 'checking' && (
            <div className="flex items-center gap-2.5 py-4 justify-center" style={{ color: 'var(--text-secondary)' }}>
              <RefreshCw size={15} className="animate-spin" style={{ color: 'var(--accent)' }} />
              <span>正在从 GitHub Releases 检查最新版本...</span>
            </div>
          )}

          {status === 'up-to-date' && (
            <div className="flex items-center gap-2.5 px-3.5 py-3 rounded-xl border" style={{ background: 'var(--success-soft)', borderColor: 'var(--success)', color: 'var(--success)' }}>
              <CheckCircle2 size={16} />
              <span className="font-semibold">当前已是最新版本（v{currentVersion}）</span>
            </div>
          )}

          {status === 'error' && (
            <div className="space-y-2 px-3.5 py-3 rounded-xl border" style={{ background: 'var(--danger-soft)', borderColor: 'var(--danger)', color: 'var(--danger)' }}>
              <div className="font-semibold">检查或安装更新失败</div>
              <div className="font-mono text-[11px] break-all opacity-90">{errorMsg}</div>
              <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                常见原因：访问 GitHub 下载通道（release-assets.githubusercontent.com）时代理或网络瞬时中断/超时。可点击下方「{update ? '重试下载' : '重新检查'}」，或复制链接用浏览器手动下载安装包覆盖安装。
              </div>
            </div>
          )}

          {(status === 'available' || status === 'downloading' || status === 'installed') && update && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border" style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)' }}>
                <div className="flex items-center gap-2 font-semibold" style={{ color: 'var(--accent)' }}>
                  <span className="led-dot led-ok" />
                  <span>发现可用新版本：v{update.version}</span>
                </div>
                {update.date && (
                  <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    {update.date.slice(0, 10)}
                  </span>
                )}
              </div>

              {update.body && (
                <div className="space-y-1.5">
                  <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    更新说明
                  </div>
                  <div
                    className="p-3.5 rounded-xl border max-h-72 overflow-y-auto overflow-x-hidden nice-scroll select-text cursor-text space-y-2 leading-relaxed"
                    style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  >
                    {renderReleaseNotes(update.body)}
                  </div>
                </div>
              )}

              {(status === 'downloading' || status === 'installed') && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    <span>
                      {status === 'installed'
                        ? '下载与签名校验完成，正在重启...'
                        : (retryNote ?? '正在下载并校验安装包...')}
                    </span>
                    <span>
                      {formatBytes(downloadedBytes)}
                      {totalBytes ? ` / ${formatBytes(totalBytes)} (${progressPct}%)` : ''}
                    </span>
                  </div>
                  <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--surface-hover)' }}>
                    <div
                      className="h-full transition-all duration-150"
                      style={{
                        width: `${status === 'installed' ? 100 : (progressPct ?? 35)}%`,
                        background: 'var(--accent)',
                      }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={status === 'checking' || status === 'downloading' || status === 'installed'}
                onClick={() => void runCheck()}
                className="btn-ferro disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RefreshCw size={13} className={status === 'checking' ? 'animate-spin' : ''} />
                <span>重新检查</span>
              </button>

              {status === 'error' && (
                <button
                  type="button"
                  onClick={() => void handleCopyDownloadLink()}
                  className="btn-ferro"
                  title={manualReleaseUrl}
                >
                  {copiedLink ? (
                    <Check size={13} style={{ color: 'var(--success)' }} />
                  ) : (
                    <Copy size={13} />
                  )}
                  <span>
                    {copiedLink ? '已复制链接' : update ? '复制下载链接' : '复制发布页链接'}
                  </span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={status === 'downloading' || status === 'installed'}
                onClick={onClose}
                className="btn-ferro disabled:opacity-40"
              >
                {status === 'available' ? '稍后提醒' : '关闭'}
              </button>

              {(status === 'available' || status === 'error') && update && (
                <button
                  type="button"
                  onClick={() => void handleInstall()}
                  className="btn-ferro btn-ferro-accent"
                >
                  <Download size={13} />
                  <span>{status === 'error' ? '重试下载' : '立即下载并安装'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
