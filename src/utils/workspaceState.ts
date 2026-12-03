const GRID_STATES_KEY = 'ferrodb_grid_states_v1';
const SIDEBAR_EXPAND_KEY = 'ferrodb_sidebar_expand_v1';
const SQL_EDITOR_HEIGHT_KEY = 'ferrodb_sql_editor_height_v1';
const ER_LAYOUT_KEY = 'ferrodb_er_layout_v1';
const MAX_GRID_STATE_ENTRIES = 80;

export interface DataGridPersistedState {
  page: number;
  pageSize: number;
  whereClause: string;
  sortCol: string | null;
  sortDir: 'asc' | 'desc';
  hiddenCols: string[];
  updatedAt: number;
}

export function loadDataGridState(tableKey: string): Partial<DataGridPersistedState> | null {
  try {
    const raw = localStorage.getItem(GRID_STATES_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, DataGridPersistedState>;
    const hit = map?.[tableKey];
    return hit && typeof hit === 'object' ? hit : null;
  } catch {
    return null;
  }
}

export function saveDataGridState(
  tableKey: string,
  state: Omit<DataGridPersistedState, 'updatedAt'>,
): void {
  try {
    const raw = localStorage.getItem(GRID_STATES_KEY);
    const map: Record<string, DataGridPersistedState> = raw ? JSON.parse(raw) : {};
    map[tableKey] = { ...state, updatedAt: Date.now() };
    const entries = Object.entries(map);
    if (entries.length > MAX_GRID_STATE_ENTRIES) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      const trimmed: Record<string, DataGridPersistedState> = {};
      for (const [k, v] of entries.slice(0, MAX_GRID_STATE_ENTRIES)) {
        trimmed[k] = v;
      }
      localStorage.setItem(GRID_STATES_KEY, JSON.stringify(trimmed));
    } else {
      localStorage.setItem(GRID_STATES_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage errors
  }
}

export interface SidebarExpandState {
  expandedDbs: string[];
  categoryFolderOverrides: Record<string, boolean>;
  scriptsExpanded: boolean;
}

export function loadSidebarExpandState(): SidebarExpandState {
  try {
    const raw = localStorage.getItem(SIDEBAR_EXPAND_KEY);
    if (!raw) {
      return { expandedDbs: [], categoryFolderOverrides: {}, scriptsExpanded: true };
    }
    const parsed = JSON.parse(raw) as Partial<SidebarExpandState>;
    return {
      expandedDbs: Array.isArray(parsed.expandedDbs) ? parsed.expandedDbs : [],
      categoryFolderOverrides:
        parsed.categoryFolderOverrides && typeof parsed.categoryFolderOverrides === 'object'
          ? parsed.categoryFolderOverrides
          : {},
      scriptsExpanded: parsed.scriptsExpanded !== false,
    };
  } catch {
    return { expandedDbs: [], categoryFolderOverrides: {}, scriptsExpanded: true };
  }
}

export function saveSidebarExpandState(state: SidebarExpandState): void {
  try {
    localStorage.setItem(SIDEBAR_EXPAND_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors
  }
}

export function loadEditorHeight(defaultHeight = 220): number {
  try {
    const raw = Number(localStorage.getItem(SQL_EDITOR_HEIGHT_KEY));
    return Number.isFinite(raw) && raw >= 96 && raw <= 680 ? raw : defaultHeight;
  } catch {
    return defaultHeight;
  }
}

export function saveEditorHeight(height: number): void {
  try {
    localStorage.setItem(SQL_EDITOR_HEIGHT_KEY, String(Math.round(height)));
  } catch {
    // Ignore storage errors
  }
}

export type ErNodePositions = Record<string, { x: number; y: number }>;

export function loadErLayout(scopeKey: string): ErNodePositions | null {
  try {
    const raw = localStorage.getItem(ER_LAYOUT_KEY);
    if (!raw) return null;
    const all = JSON.parse(raw) as Record<string, ErNodePositions>;
    return all?.[scopeKey] ?? null;
  } catch {
    return null;
  }
}

export function saveErLayout(scopeKey: string, positions: ErNodePositions): void {
  try {
    const raw = localStorage.getItem(ER_LAYOUT_KEY);
    const all: Record<string, ErNodePositions> = raw ? JSON.parse(raw) : {};
    all[scopeKey] = positions;
    const keys = Object.keys(all);
    if (keys.length > 30) {
      delete all[keys[0]];
    }
    localStorage.setItem(ER_LAYOUT_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage errors
  }
}
