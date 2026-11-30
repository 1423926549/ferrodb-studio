import type { DbDriver } from '../types/ferro';

export interface SavedSqlScript {
  id: string;
  name: string;
  sql: string;
  driver: DbDriver;
  connectionId?: string;
  database?: string;
  updatedAt: string;
}

const STORAGE_KEY = 'ferrodb_saved_sql_scripts_v1';

export function listSavedSqlScripts(): SavedSqlScript[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedSqlScript =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        typeof item.name === 'string' &&
        typeof item.sql === 'string',
    );
  } catch {
    return [];
  }
}

export function saveSqlScript(input: {
  id?: string;
  name: string;
  sql: string;
  driver: DbDriver;
  connectionId?: string;
  database?: string;
}): SavedSqlScript[] {
  const current = listSavedSqlScripts();
  const now = new Date().toISOString();
  const trimmedName = input.name.trim() || '未命名脚本';

  const existingIdx = input.id
    ? current.findIndex((s) => s.id === input.id)
    : current.findIndex((s) => s.name === trimmedName);

  const entry: SavedSqlScript = {
    id:
      existingIdx >= 0
        ? current[existingIdx].id
        : `script-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: trimmedName,
    sql: input.sql,
    driver: input.driver,
    connectionId:
      input.connectionId ?? (existingIdx >= 0 ? current[existingIdx].connectionId : undefined),
    database: input.database,
    updatedAt: now,
  };

  const next =
    existingIdx >= 0
      ? [entry, ...current.filter((_, idx) => idx !== existingIdx)]
      : [entry, ...current];

  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function renameSqlScript(id: string, name: string): SavedSqlScript[] {
  const trimmed = name.trim();
  if (!trimmed) return listSavedSqlScripts();
  const now = new Date().toISOString();
  const next = listSavedSqlScripts().map((s) =>
    s.id === id ? { ...s, name: trimmed, updatedAt: now } : s,
  );
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function deleteSqlScript(id: string): SavedSqlScript[] {
  const next = listSavedSqlScripts().filter((s) => s.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}
