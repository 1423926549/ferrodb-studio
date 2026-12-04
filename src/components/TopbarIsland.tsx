import React, { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  ArrowUpCircle,
  Lock,
  MessageSquarePlus,
  Minus,
  Moon,
  Plus,
  Search,
  Square,
  Sun,
  TerminalSquare,
  X,
} from 'lucide-react';
import appIcon from '../assets/app-icon.png';
import type { ConnectionConfig, ThemePolarity } from '../types/ferro';
import { DriverBadge } from './DriverBadge';

interface TopbarIslandProps {
  activeConn: ConnectionConfig | null;
  connectedIds: Set<string>;
  polarity: ThemePolarity;
  hasAvailableUpdate?: boolean;
  onChangePolarity: (next: ThemePolarity) => void;
  onNewQuery: () => void;
  onOpenUpdateModal: () => void;
  onOpenFeedbackModal: () => void;
  onOpenCommandPalette: () => void;
  onOpenNewConnection: () => void;
}

const isTauriEnv = () =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export const TopbarIsland: React.FC<TopbarIslandProps> = ({
  activeConn,
  connectedIds,
  polarity,
  hasAvailableUpdate = false,
  onChangePolarity,
  onNewQuery,
  onOpenUpdateModal,
  onOpenFeedbackModal,
  onOpenCommandPalette,
  onOpenNewConnection,
}) => {
  const isConnected = activeConn ? connectedIds.has(activeConn.id) : false;
  const [isMaximized, setIsMaximized] = useState(true);

  useEffect(() => {
    if (!isTauriEnv()) return;
    const appWindow = getCurrentWindow();
    let active = true;

    appWindow
      .isMaximized()
      .then((max) => {
        if (active) setIsMaximized(max);
      })
      .catch(() => {});

    let unlisten: (() => void) | undefined;
    appWindow
      .onResized(() => {
        appWindow
          .isMaximized()
          .then((max) => {
            if (active) setIsMaximized(max);
          })
          .catch(() => {});
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const handleMinimize = () => {
    if (!isTauriEnv()) return;
    getCurrentWindow().minimize().catch(() => {});
  };

  const handleToggleMaximize = async () => {
    if (!isTauriEnv()) return;
    const appWindow = getCurrentWindow();
    try {
      await appWindow.toggleMaximize();
      setIsMaximized(await appWindow.isMaximized());
    } catch {
      // Ignore if window state cannot be queried
    }
  };

  const handleClose = () => {
    if (!isTauriEnv()) return;
    getCurrentWindow().close().catch(() => {});
  };

  return (
    <header
      data-tauri-drag-region
      className="island-card px-4 py-2 flex items-center justify-between gap-3 shrink-0 select-none"
    >
      <div className="flex items-center gap-3 min-w-0">
        <div data-tauri-drag-region className="flex items-center gap-2 shrink-0">
          <img
            src={appIcon}
            alt="FerroDB Studio"
            className="w-8 h-8 rounded-lg shrink-0 select-none pointer-events-none"
            draggable={false}
          />
          <div className="text-sm font-bold tracking-tight pointer-events-none">
            FerroDB Studio
          </div>
        </div>

        {activeConn && (
          <div
            className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs min-w-0"
            style={{ background: 'var(--surface-hover)', borderColor: 'var(--border-color)' }}
          >
            <span
              className={`led-dot ${
                activeConn.env === 'prod'
                  ? 'led-danger'
                  : isConnected
                    ? 'led-ok'
                    : 'led-warn'
              }`}
            />
            <DriverBadge driver={activeConn.driver} />
            <span className="font-semibold truncate max-w-[210px]">{activeConn.name}</span>
            {activeConn.ssh?.enabled && (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono text-xs font-semibold"
                style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
              >
                <Lock size={11} />
                SSH
              </span>
            )}
            {activeConn.env === 'prod' && (
              <span
                className="px-1.5 py-0.5 rounded font-mono text-xs font-bold"
                style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
              >
                PROD · 保护模式
              </span>
            )}
          </div>
        )}
      </div>

      {/* Flexible empty drag strip between left metadata and right actions */}
      <div data-tauri-drag-region className="flex-1 self-stretch min-w-4" />

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={() => onChangePolarity(polarity === 'dark' ? 'light' : 'dark')}
          className="btn-ferro px-2.5"
          title={polarity === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
          aria-label={polarity === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
        >
          {polarity === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>

        <button type="button" onClick={onNewQuery} className="btn-ferro" title="新建 SQL 查询标签">
          <TerminalSquare size={14} />
          <span>新建查询</span>
        </button>

        <button
          type="button"
          onClick={onOpenUpdateModal}
          className="btn-ferro"
          style={
            hasAvailableUpdate
              ? {
                  borderColor: 'var(--accent)',
                  color: 'var(--accent)',
                  background: 'var(--accent-soft)',
                }
              : undefined
          }
          title="检查在线更新 (GitHub Releases)"
        >
          {hasAvailableUpdate ? <span className="led-dot led-ok" /> : <ArrowUpCircle size={14} />}
          <span>{hasAvailableUpdate ? '有新版本' : '检查更新'}</span>
        </button>

        <button
          type="button"
          onClick={onOpenFeedbackModal}
          className="btn-ferro"
          title="意见反馈 (GitHub Issues)"
        >
          <MessageSquarePlus size={14} />
          <span>意见反馈</span>
        </button>

        <button type="button" onClick={onOpenCommandPalette} className="btn-ferro" title="全局命令面板 (Ctrl+K)">
          <Search size={14} />
          <span>命令</span>
          <kbd
            className="font-mono text-xs px-1 rounded border"
            style={{ background: 'var(--surface-hover)', borderColor: 'var(--border-color)' }}
          >
            Ctrl+K
          </kbd>
        </button>

        <button type="button" onClick={onOpenNewConnection} className="btn-ferro btn-ferro-accent">
          <Plus size={14} />
          <span>新建连接</span>
        </button>

        <div
          className="w-px h-5 mx-0.5 shrink-0"
          style={{ background: 'var(--border-color)' }}
        />

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={handleMinimize}
            className="win-ctrl-btn"
            title="最小化"
            aria-label="最小化"
          >
            <Minus size={14} />
          </button>

          <button
            type="button"
            onClick={() => void handleToggleMaximize()}
            className="win-ctrl-btn"
            title={isMaximized ? '向下还原' : '最大化'}
            aria-label={isMaximized ? '向下还原' : '最大化'}
          >
            {isMaximized ? (
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="1.5" y="3.5" width="7" height="7" rx="1" />
                <path d="M3.5 3.5V2.2C3.5 1.8 3.8 1.5 4.2 1.5H9.8C10.2 1.5 10.5 1.8 10.5 2.2V7.8C10.5 8.2 10.2 8.5 9.8 8.5H8.5" />
              </svg>
            ) : (
              <Square size={12} />
            )}
          </button>

          <button
            type="button"
            onClick={handleClose}
            className="win-ctrl-btn win-ctrl-close"
            title="关闭（最小化到托盘）"
            aria-label="关闭（最小化到托盘）"
          >
            <X size={14} />
          </button>
        </div>
      </div>
    </header>
  );
};
