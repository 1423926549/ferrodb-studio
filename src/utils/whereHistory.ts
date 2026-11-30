const STORAGE_KEY = 'ferrodb:where-history:v1';
const MAX_ITEMS_PER_TABLE = 10;
const MAX_TABLES = 100;

function readAllHistory(): Record<string, string[]> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        clean[k] = v.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeAllHistory(map: Record<string, string[]>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or restricted context errors
  }
}

export function getWhereHistory(tableKey: string): string[] {
  if (!tableKey) return [];
  const all = readAllHistory();
  return all[tableKey] ?? [];
}

export function pushWhereHistory(tableKey: string, clause: string): string[] {
  const trimmed = clause.trim();
  if (!tableKey || !trimmed) {
    return getWhereHistory(tableKey);
  }

  const all = readAllHistory();
  const existing = all[tableKey] ?? [];
  const nextList = [trimmed, ...existing.filter((item) => item !== trimmed)].slice(
    0,
    MAX_ITEMS_PER_TABLE,
  );

  // Re-insert current key at the end so eviction drops the oldest unused table
  delete all[tableKey];
  all[tableKey] = nextList;

  const keys = Object.keys(all);
  if (keys.length > MAX_TABLES) {
    const excess = keys.length - MAX_TABLES;
    for (let i = 0; i < excess; i += 1) {
      delete all[keys[i]];
    }
  }

  writeAllHistory(all);
  return nextList;
}

export function removeWhereHistoryItem(tableKey: string, clause: string): string[] {
  if (!tableKey) return [];
  const all = readAllHistory();
  const existing = all[tableKey] ?? [];
  const nextList = existing.filter((item) => item !== clause);
  if (nextList.length === 0) {
    delete all[tableKey];
  } else {
    all[tableKey] = nextList;
  }
  writeAllHistory(all);
  return nextList;
}

export function clearWhereHistory(tableKey: string): string[] {
  if (!tableKey) return [];
  const all = readAllHistory();
  if (Object.prototype.hasOwnProperty.call(all, tableKey)) {
    delete all[tableKey];
    writeAllHistory(all);
  }
  return [];
}
