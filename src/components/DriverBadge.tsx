import React from 'react';
import type { DbDriver } from '../types/ferro';

const DRIVER_META: Record<DbDriver, { label: string; bg: string; fg: string }> = {
  sqlite: { label: 'SQLITE', bg: 'var(--success-soft)', fg: 'var(--success)' },
  mysql: { label: 'MYSQL', bg: 'var(--badge-mysql-soft)', fg: 'var(--badge-mysql)' },
  postgres: { label: 'PGSQL', bg: 'var(--badge-postgres-soft)', fg: 'var(--badge-postgres)' },
  redis: { label: 'REDIS', bg: 'var(--danger-soft)', fg: 'var(--danger)' },
  mssql: { label: 'MSSQL', bg: 'var(--warning-soft)', fg: 'var(--warning)' },
  oracle: { label: 'ORACLE', bg: 'var(--badge-oracle-soft)', fg: 'var(--badge-oracle)' },
  mongodb: { label: 'MONGO', bg: 'var(--badge-mongo-soft)', fg: 'var(--badge-mongo)' },
};

export const DriverBadge: React.FC<{ driver: DbDriver }> = ({ driver }) => {
  const m = DRIVER_META[driver] ?? DRIVER_META.mysql;
  return (
    <span
      className="mono-num px-1.5 py-0.5 rounded text-xs font-bold inline-flex items-center justify-center shrink-0"
      style={{ background: m.bg, color: m.fg }}
    >
      {m.label}
    </span>
  );
};
