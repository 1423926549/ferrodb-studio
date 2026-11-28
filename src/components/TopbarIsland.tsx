import React from 'react';
import {
  ArrowLeftRight,
  ArrowUpCircle,
  Lock,
  Moon,
  Plus,
  Search,
  Sun,
  TerminalSquare,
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
  onOpenImportExport: () => void;
  onOpenUpdateModal: () => void;
  onOpenCommandPalette: () => void;
  onOpenNewConnection: () => void;
}

export const TopbarIsland: React.FC<TopbarIslandProps> = ({
  activeConn,
  connectedIds,
  polarity,
  hasAvailableUpdate = false,
  onChangePolarity,
  onNewQuery,
  onOpenImportExport,
  onOpenUpdateModal,
  onOpenCommandPalette,
  onOpenNewConnection,
}) => {
  const isConnected = activeConn ? connectedIds.has(activeConn.id) : false;

  return (
    <header className="island-card px-4 py-2.5 flex items-center justify-between gap-3 shrink-0">
      <div className="flex items-center gap-3 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <img
            src={appIcon}
            alt="FerroDB Studio"
            className="w-8 h-8 rounded-lg shrink-0 select-none"
            draggable={false}
          />
          <div className="leading-tight">
            <div className="text-sm font-bold tracking-tight">FerroDB Studio</div>
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {polarity === 'dark' ? '深海流光 · Bioluminescent' : '悬浮岛屿 · Daylight'}
            </div>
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

      <div className="flex items-center gap-2 flex-wrap">
        {/* Light / Dark Polarity Toggle (2 + 4 Unified Switch) */}
        <div
          className="inline-flex items-center p-0.5 rounded-xl border"
          style={{ background: 'var(--surface-hover)', borderColor: 'var(--border-color)' }}
          role="group"
          aria-label="明暗主题切换"
        >
          <button
            type="button"
            onClick={() => onChangePolarity('light')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer transition"
            style={{
              background: polarity === 'light' ? 'var(--surface-elevated)' : 'transparent',
              color: polarity === 'light' ? 'var(--text-primary)' : 'var(--text-muted)',
              boxShadow: polarity === 'light' ? '0 2px 6px rgba(15,23,42,0.1)' : 'none',
            }}
          >
            <Sun size={13} />
            <span>浅色岛屿</span>
          </button>
          <button
            type="button"
            onClick={() => onChangePolarity('dark')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold cursor-pointer transition"
            style={{
              background: polarity === 'dark' ? 'var(--surface-elevated)' : 'transparent',
              color: polarity === 'dark' ? 'var(--text-primary)' : 'var(--text-muted)',
              boxShadow: polarity === 'dark' ? '0 2px 10px rgba(0,0,0,0.4)' : 'none',
            }}
          >
            <Moon size={13} />
            <span>深海流光</span>
          </button>
        </div>

        <button type="button" onClick={onNewQuery} className="btn-ferro" title="新建 SQL 查询标签">
          <TerminalSquare size={14} />
          <span>新建查询</span>
        </button>

        <button type="button" onClick={onOpenImportExport} className="btn-ferro" title="数据导入与导出">
          <ArrowLeftRight size={14} />
          <span>导入/导出</span>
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
      </div>
    </header>
  );
};
