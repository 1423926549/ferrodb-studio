import React from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { CapsuleMetrics } from '../types/ferro';

interface ExecutionCapsuleProps {
  metrics: CapsuleMetrics;
  rightExtra?: React.ReactNode;
}

export const ExecutionCapsule: React.FC<ExecutionCapsuleProps> = ({ metrics, rightExtra }) => {
  return (
    <footer className="execution-capsule-bar">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="flex items-center gap-1.5 font-semibold shrink-0">
          <span className="led-dot led-ok" />
          <span className="mono-num">{metrics.rowLabel}</span>
        </span>

        <span style={{ color: 'var(--border-strong)' }}>|</span>

        <span className="mono-num font-semibold shrink-0" style={{ color: 'var(--success)' }}>
          {metrics.latencyMs}ms
        </span>

        <span
          className="hidden sm:inline truncate max-w-[420px]"
          style={{ color: 'var(--text-muted)' }}
          title={metrics.statusText}
        >
          {metrics.statusText}
        </span>
      </div>

      {(metrics.pendingCount > 0 || rightExtra) && (
        <div className="flex items-center gap-2 shrink-0">
          {metrics.pendingCount > 0 && (
            <button
              type="button"
              onClick={metrics.onPreviewPending}
              className="h-[28px] px-2.5 rounded-full text-xs font-semibold cursor-pointer inline-flex items-center gap-1"
              style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
            >
              <span>待提交 {metrics.pendingCount} 处</span>
              <ArrowUpRight size={12} />
            </button>
          )}
          {rightExtra}
        </div>
      )}
    </footer>
  );
};
