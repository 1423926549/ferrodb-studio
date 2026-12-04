import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { AlertTriangle, Database, Plus } from 'lucide-react';
import {
  api,
  buildCallFunctionSql,
  buildCallProcedureSql,
  buildDropDatabaseSql,
  buildDropTableSql,
  buildNewObjectTemplateSql,
} from './api/tauri';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import { ConfirmProdModal } from './components/ConfirmProdModal';
import { ConnectionModal } from './components/ConnectionModal';
import { ConnectionOverviewView } from './components/ConnectionOverviewView';
import { CreateDatabaseModal } from './components/CreateDatabaseModal';
import { DataGridView } from './components/DataGridView';
import { DatabaseOverviewView } from './components/DatabaseOverviewView';
import { ErDiagramView } from './components/ErDiagramView';
import { ExecutionCapsule } from './components/ExecutionCapsule';
import { FeedbackModal } from './components/FeedbackModal';
import { ImportExportModal } from './components/ImportExportModal';
import {
  NotificationBellButton,
  NotificationCenter,
  type NotificationItem,
} from './components/NotificationCenter';
import { RedisBrowserView } from './components/RedisBrowserView';
import { MongoBrowserView } from './components/MongoBrowserView';
import { PasteTableModal } from './components/PasteTableModal';
import { RenameTableModal } from './components/RenameTableModal';
import { SchemaDiffView } from './components/SchemaDiffView';
import { SidebarIsland } from './components/SidebarIsland';
import { SqlWorkbenchView } from './components/SqlWorkbenchView';
import { TableDesignerView } from './components/TableDesignerView';
import { TopbarIsland } from './components/TopbarIsland';
import { UpdateModal } from './components/UpdateModal';
import { WorkspaceTabs } from './components/WorkspaceTabs';
import {
  deleteSqlScript,
  listSavedSqlScripts,
  renameSqlScript,
  type SavedSqlScript,
} from './utils/savedSqlScripts';
import type {
  CapsuleMetrics,
  ConnectionConfig,
  CopiedTableRef,
  DbObjectKind,
  ExportResultSnapshot,
  ObjectTree,
  ThemePolarity,
  WorkspaceTab,
} from './types/ferro';

const POLARITY_STORAGE_KEY = 'ferrodb_polarity';
const WORKSPACE_SESSION_KEY = 'ferrodb_workspace_session_v1';
const SIDEBAR_WIDTH_STORAGE_KEY = 'ferrodb_sidebar_width';
const DEFAULT_SIDEBAR_WIDTH = 285;

interface PersistedSession {
  activeConnId: string | null;
  activeTabId: string | null;
  tabs: WorkspaceTab[];
  sqlDrafts: Record<string, string>;
}

export const App: React.FC = () => {
  const [polarity, setPolarity] = useState<ThemePolarity>(() => {
    const saved = localStorage.getItem(POLARITY_STORAGE_KEY);
    return saved === 'light' ? 'light' : 'dark';
  });

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
    return Number.isFinite(raw) && raw >= 210 && raw <= 520 ? raw : DEFAULT_SIDEBAR_WIDTH;
  });
  const sidebarResizingRef = useRef(false);

  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [activeConnId, setActiveConnId] = useState<string | null>(null);
  const [trees, setTrees] = useState<Record<string, ObjectTree>>({});
  const [connectedIds, setConnectedIds] = useState<Set<string>>(new Set());
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [loadingDbKeys, setLoadingDbKeys] = useState<Set<string>>(new Set());
  const [refreshingConnIds, setRefreshingConnIds] = useState<Set<string>>(new Set());
  const [connRefreshEpoch, setConnRefreshEpoch] = useState<Record<string, number>>({});
  const treesRef = useRef(trees);
  treesRef.current = trees;
  const loadingDbKeysRef = useRef<Set<string>>(new Set());
  const refreshingConnIdsRef = useRef<Set<string>>(new Set());
  const handleLoadDatabaseTablesRef = useRef<
    (connId: string, database: string, force?: boolean) => Promise<void>
  >(async () => {});
  const sessionRestoredRef = useRef(false);
  const sqlDraftsRef = useRef<Record<string, string>>({});
  const draftSaveTimerRef = useRef<number | null>(null);
  const activeConnIdRef = useRef(activeConnId);
  activeConnIdRef.current = activeConnId;

  const [tabs, setTabs] = useState<WorkspaceTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [metricsByTab, setMetricsByTab] = useState<Record<string, CapsuleMetrics>>({});
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;

  const [savedScripts, setSavedScripts] = useState<SavedSqlScript[]>(() => listSavedSqlScripts());

  // Modals & Toast
  const [connModalOpen, setConnModalOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<ConnectionConfig | null>(null);
  const [createDbConn, setCreateDbConn] = useState<ConnectionConfig | null>(null);
  const [createCollectionTarget, setCreateCollectionTarget] = useState<{
    conn: ConnectionConfig;
    database: string;
  } | null>(null);
  const [newCollectionName, setNewCollectionName] = useState('');
  const [creatingCollection, setCreatingCollection] = useState(false);
  const [renameTableTarget, setRenameTableTarget] = useState<{
    conn: ConnectionConfig;
    database?: string;
    tableName: string;
  } | null>(null);
  const [copiedTable, setCopiedTable] = useState<CopiedTableRef | null>(null);
  const [pasteTableTarget, setPasteTableTarget] = useState<{
    conn: ConnectionConfig;
    database: string;
  } | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [transferState, setTransferState] = useState<{
    open: boolean;
    mode: 'export' | 'import';
    conn?: ConnectionConfig;
    database?: string;
    table?: string;
    sql?: string;
    resultSnapshot?: ExportResultSnapshot;
  }>({ open: false, mode: 'export' });
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    isProd: boolean;
    sql: string;
    description?: string;
    title?: string;
    danger?: boolean;
    requiredWord?: string;
    confirmLabel?: string;
    confirmPrompt?: string;
    onConfirm: () => Promise<void>;
  }>({ open: false, isProd: false, sql: '', onConfirm: async () => {} });

  const [activeToasts, setActiveToasts] = useState<NotificationItem[]>([]);
  const [notificationHistory, setNotificationHistory] = useState<NotificationItem[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyOpenRef = useRef(false);
  historyOpenRef.current = historyOpen;

  const notify = useCallback((msg: string, isError = false) => {
    const item: NotificationItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      msg,
      isError,
      timestamp: Date.now(),
      read: historyOpenRef.current,
    };
    setNotificationHistory((prev) => [item, ...prev].slice(0, 30));
    setActiveToasts((prev) => {
      const next = [...prev];
      if (next.length >= 3) {
        const dropIdx = next.findIndex((n) => !n.isError);
        next.splice(dropIdx >= 0 ? dropIdx : 0, 1);
      }
      next.push(item);
      return next;
    });
  }, []);

  const handleDismissToast = useCallback((id: string) => {
    setActiveToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const handleDismissAllToasts = useCallback(() => {
    setActiveToasts([]);
  }, []);

  const handleCloseHistory = useCallback(() => {
    setHistoryOpen(false);
  }, []);

  const handleRemoveHistoryItem = useCallback((id: string) => {
    setNotificationHistory((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const handleClearHistory = useCallback(() => {
    setNotificationHistory([]);
  }, []);

  const handleRequestProdConfirm = useCallback(
    (sqlPreview: string, onConfirm: () => Promise<void>) => {
      setConfirmState({ open: true, isProd: true, sql: sqlPreview, onConfirm });
    },
    [],
  );

  const handleShowSqlPreview = useCallback(
    (sqlPreview: string, onConfirm: () => Promise<void>) => {
      setConfirmState({ open: true, isProd: false, sql: sqlPreview, onConfirm });
    },
    [],
  );

  const unreadErrorCount = useMemo(
    () => notificationHistory.filter((n) => n.isError && !n.read).length,
    [notificationHistory],
  );

  const toggleNotificationHistory = useCallback(() => {
    setHistoryOpen((prev) => {
      const next = !prev;
      if (next) {
        setNotificationHistory((hist) => hist.map((n) => (n.read ? n : { ...n, read: true })));
      }
      return next;
    });
  }, []);

  const handleChangePolarity = useCallback((next: ThemePolarity) => {
    setPolarity(next);
    localStorage.setItem(POLARITY_STORAGE_KEY, next);
  }, []);

  useEffect(() => {
    api.setWindowTheme(polarity).catch(() => {});
  }, [polarity]);

  const updateTabMetrics = useCallback((tabId: string, metrics: CapsuleMetrics) => {
    setMetricsByTab((prev) => {
      const cur = prev[tabId];
      if (
        cur &&
        cur.rowLabel === metrics.rowLabel &&
        cur.latencyMs === metrics.latencyMs &&
        cur.statusText === metrics.statusText &&
        cur.pendingCount === metrics.pendingCount &&
        cur.onPreviewPending === metrics.onPreviewPending
      ) {
        return prev;
      }
      return { ...prev, [tabId]: metrics };
    });
  }, []);

  const openOrFocusTab = useCallback((newTab: WorkspaceTab) => {
    setTabs((prev) => {
      const existing = prev.find((t) => t.id === newTab.id);
      if (existing) return prev;
      return [...prev, newTab];
    });
    setActiveTabId(newTab.id);
  }, []);

  const openConnectionOverview = useCallback(
    (conn: ConnectionConfig) => {
      setActiveConnId(conn.id);
      openOrFocusTab({
        id: `conn:${conn.id}`,
        kind: 'conn-overview',
        title: conn.name,
        connectionId: conn.id,
        driver: conn.driver,
      });
    },
    [openOrFocusTab],
  );

  const connectAndOpen = useCallback(
    async (
      conn: ConnectionConfig,
      autoOpenFirst = true,
      forceReconnect = false,
    ): Promise<ObjectTree | null> => {
      setActiveConnId(conn.id);
      if (!forceReconnect && connectedIds.has(conn.id)) {
        if (autoOpenFirst) {
          openConnectionOverview(conn);
        }
        return treesRef.current[conn.id] ?? null;
      }

      const prevLoadedDbNames = forceReconnect
        ? new Set(
            (treesRef.current[conn.id]?.databases ?? [])
              .filter((d) => d.tablesLoaded !== false)
              .map((d) => d.name),
          )
        : new Set<string>();

      setConnectingId(conn.id);
      try {
        const tree = await api.connectSession(conn.id);
        setTrees((prev) => ({ ...prev, [conn.id]: tree }));
        setConnectedIds((prev) => new Set(prev).add(conn.id));

        const firstDb = tree.databases[0]?.name;
        if (firstDb) {
          setTabs((prev) =>
            prev.map((t) =>
              t.kind === 'sql' && t.connectionId === conn.id && !t.database
                ? { ...t, database: firstDb }
                : t,
            ),
          );
        }

        if (forceReconnect) {
          setConnRefreshEpoch((prev) => ({
            ...prev,
            [conn.id]: (prev[conn.id] ?? 0) + 1,
          }));
          const toReload = tree.databases
            .filter((d) => d.tablesLoaded === false && prevLoadedDbNames.has(d.name))
            .map((d) => d.name);
          if (toReload.length > 0) {
            void Promise.all(
              toReload.map((db) => handleLoadDatabaseTablesRef.current(conn.id, db, true)),
            );
          }
        }

        if (autoOpenFirst) {
          openConnectionOverview(conn);
        }
        return tree;
      } catch (err) {
        if (forceReconnect) {
          setConnectedIds((prev) => {
            if (!prev.has(conn.id)) return prev;
            const next = new Set(prev);
            next.delete(conn.id);
            return next;
          });
          notify(`刷新连接 "${conn.name}" 失败: ${String(err)}`, true);
        } else {
          notify(`连接 "${conn.name}" 失败: ${String(err)}`, true);
        }
        return null;
      } finally {
        setConnectingId(null);
      }
    },
    [connectedIds, notify, openConnectionOverview],
  );

  // Initial startup load & restore previous workspace session
  useEffect(() => {
    let mounted = true;
    async function bootstrap() {
      try {
        const list = await api.listConnections();
        if (!mounted) return;
        setConnections(list);

        const raw = localStorage.getItem(WORKSPACE_SESSION_KEY);
        if (!raw) return;

        const saved = JSON.parse(raw) as Partial<PersistedSession>;
        const connById = new Map(list.map((c) => [c.id, c]));
        const validTabs = (Array.isArray(saved.tabs) ? saved.tabs : [])
          .filter((t) => t && typeof t.id === 'string' && connById.has(t.connectionId))
          .map((t) => ({
            ...t,
            driver: connById.get(t.connectionId)!.driver,
          }));

        if (validTabs.length === 0) {
          if (saved.activeConnId && connById.has(saved.activeConnId)) {
            setActiveConnId(saved.activeConnId);
          }
          return;
        }

        const connIdsToConnect = Array.from(
          new Set(validTabs.map((t) => t.connectionId)),
        );
        const results = await Promise.allSettled(
          connIdsToConnect.map(async (cid) => ({
            cid,
            tree: await api.connectSession(cid),
          })),
        );
        if (!mounted) return;

        const restoredTrees: Record<string, ObjectTree> = {};
        const restoredConnectedIds = new Set<string>();
        for (const r of results) {
          if (r.status === 'fulfilled') {
            restoredTrees[r.value.cid] = r.value.tree;
            restoredConnectedIds.add(r.value.cid);
          }
        }

        const finalTabs = validTabs.filter(
          (t) => t.kind === 'sql' || restoredConnectedIds.has(t.connectionId),
        );

        const nextDrafts: Record<string, string> = {};
        if (saved.sqlDrafts && typeof saved.sqlDrafts === 'object') {
          for (const t of finalTabs) {
            const draft = saved.sqlDrafts[t.id];
            if (typeof draft === 'string') {
              nextDrafts[t.id] = draft;
            }
          }
        }
        sqlDraftsRef.current = nextDrafts;

        const hydratedTabs = finalTabs.map((t) =>
          t.kind === 'sql' && nextDrafts[t.id] !== undefined
            ? { ...t, initialSql: nextDrafts[t.id] }
            : t,
        );

        const nextActiveTabId =
          saved.activeTabId && hydratedTabs.some((t) => t.id === saved.activeTabId)
            ? saved.activeTabId
            : (hydratedTabs[hydratedTabs.length - 1]?.id ?? null);

        const nextActiveConnId =
          saved.activeConnId && connById.has(saved.activeConnId)
            ? saved.activeConnId
            : (hydratedTabs.find((t) => t.id === nextActiveTabId)?.connectionId ?? null);

        setTrees((prev) => ({ ...prev, ...restoredTrees }));
        setConnectedIds(restoredConnectedIds);
        setTabs(hydratedTabs);
        setActiveTabId(nextActiveTabId);
        if (nextActiveConnId) {
          setActiveConnId(nextActiveConnId);
        }
      } catch (err) {
        if (mounted) notify(`初始化连接列表失败: ${String(err)}`, true);
      } finally {
        sessionRestoredRef.current = true;
      }
    }
    void bootstrap();
    return () => {
      mounted = false;
      if (draftSaveTimerRef.current) window.clearTimeout(draftSaveTimerRef.current);
    };
  }, [notify]);

  const persistWorkspaceSession = useCallback(
    (
      nextTabs: WorkspaceTab[],
      nextActiveTabId: string | null,
      nextActiveConnId: string | null,
    ) => {
      try {
        const cleanTabs = nextTabs
          .filter((t) => !(t.kind === 'designer' && t.isNewTable))
          .map((t) =>
            t.kind === 'sql'
              ? { ...t, initialSql: sqlDraftsRef.current[t.id] ?? t.initialSql, isDirty: undefined }
              : { ...t, isDirty: undefined },
          );
        const cleanIds = new Set(cleanTabs.map((t) => t.id));
        const cleanDrafts: Record<string, string> = {};
        for (const [k, v] of Object.entries(sqlDraftsRef.current)) {
          if (cleanIds.has(k)) cleanDrafts[k] = v;
        }
        sqlDraftsRef.current = cleanDrafts;
        const payload: PersistedSession = {
          activeConnId: nextActiveConnId,
          activeTabId:
            nextActiveTabId && cleanIds.has(nextActiveTabId) ? nextActiveTabId : null,
          tabs: cleanTabs,
          sqlDrafts: cleanDrafts,
        };
        localStorage.setItem(WORKSPACE_SESSION_KEY, JSON.stringify(payload));
      } catch {
        // Ignore storage errors
      }
    },
    [],
  );

  useEffect(() => {
    if (!sessionRestoredRef.current) return;
    persistWorkspaceSession(tabs, activeTabId, activeConnId);
  }, [tabs, activeTabId, activeConnId, persistWorkspaceSession]);

  const handleSqlDraftChange = useCallback(
    (tabId: string, sql: string) => {
      sqlDraftsRef.current[tabId] = sql;
      if (!sessionRestoredRef.current) return;
      if (draftSaveTimerRef.current) window.clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = window.setTimeout(() => {
        persistWorkspaceSession(
          tabsRef.current,
          activeTabIdRef.current,
          activeConnIdRef.current,
        );
      }, 400);
    },
    [persistWorkspaceSession],
  );

  // Global desktop shortcuts + suppress default WebView2 browser context menu
  const hasAnyModalOpenRef = useRef(false);
  hasAnyModalOpenRef.current =
    connModalOpen ||
    createDbConn !== null ||
    renameTableTarget !== null ||
    updateModalOpen ||
    cmdOpen ||
    transferState.open ||
    confirmState.open;

  const activeConnForShortcutsRef = useRef<ConnectionConfig | null>(null);
  const openSqlTabRef = useRef<
    (conn: ConnectionConfig | null, database?: string, initialSql?: string) => void
  >(() => {});
  const handleCloseTabRef = useRef<(tabId: string) => void>(() => {});

  const startSidebarResize = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    sidebarResizingRef.current = true;
    let latestW = startW;

    const handleMouseMove = (ev: MouseEvent) => {
      const next = Math.max(210, Math.min(520, startW + (ev.clientX - startX)));
      latestW = next;
      setSidebarWidth(next);
    };

    const handleMouseUp = () => {
      sidebarResizingRef.current = false;
      localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(latestW));
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  }, [sidebarWidth]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      const lower = e.key.toLowerCase();

      if (mod && lower === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
        return;
      }

      if (hasAnyModalOpenRef.current || document.querySelector('.fixed.inset-0.z-50')) return;

      if (mod && lower === 't' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        openSqlTabRef.current(activeConnForShortcutsRef.current);
        return;
      }

      if (mod && lower === 'w' && !e.shiftKey && !e.altKey) {
        const curId = activeTabIdRef.current;
        if (curId) {
          e.preventDefault();
          handleCloseTabRef.current(curId);
        }
        return;
      }

      if (e.ctrlKey && e.key === 'Tab') {
        const curTabs = tabsRef.current;
        if (curTabs.length > 1) {
          e.preventDefault();
          const idx = curTabs.findIndex((t) => t.id === activeTabIdRef.current);
          const nextIdx = e.shiftKey
            ? (idx <= 0 ? curTabs.length - 1 : idx - 1)
            : (idx + 1) % curTabs.length;
          const nextTab = curTabs[nextIdx];
          if (nextTab) {
            setActiveTabId(nextTab.id);
            setActiveConnId(nextTab.connectionId);
          }
        }
        return;
      }

      if (e.key === 'F5' && !mod && !e.altKey) {
        e.preventDefault();
        const curId = activeTabIdRef.current;
        if (curId) {
          window.dispatchEvent(
            new CustomEvent('ferro:refresh-active-tab', { detail: { tabId: curId } }),
          );
        }
      }
    };
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        !target.closest('.cm-editor') &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
      ) {
        return;
      }
      e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('contextmenu', onContextMenu);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  // Silent startup check for updates on GitHub Releases
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const found = await check({ timeout: 30_000 });
        if (!cancelled && found) {
          setAvailableUpdate(found);
          setUpdateModalOpen(true);
        }
      } catch {
        // Ignore offline/network errors during background check
      }
    }, 3000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  const activeConn = useMemo(() => {
    const cid = activeTab?.connectionId ?? activeConnId;
    return connections.find((c) => c.id === cid) ?? connections[0] ?? null;
  }, [activeTab, activeConnId, connections]);

  const handleDisconnect = async (connId: string): Promise<boolean> => {
    try {
      await api.disconnectSession(connId);
      setConnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(connId);
        return next;
      });
      setTabs((prev) => prev.filter((t) => t.connectionId !== connId));
      notify('已断开数据库会话');
      return true;
    } catch (err) {
      notify(`断开失败: ${String(err)}`, true);
      return false;
    }
  };

  const handleLoadDatabaseTables = useCallback(
    async (connId: string, database: string, force = false) => {
      const dbKey = `${connId}:${database}`;
      if (loadingDbKeysRef.current.has(dbKey)) return;
      const curDb = treesRef.current[connId]?.databases.find((d) => d.name === database);
      if (!force && curDb && curDb.tablesLoaded !== false) return;

      loadingDbKeysRef.current.add(dbKey);
      setLoadingDbKeys(new Set(loadingDbKeysRef.current));
      try {
        const tables = await api.listDatabaseTables(connId, database);
        setTrees((prev) => {
          const existing = prev[connId];
          if (!existing) return prev;
          return {
            ...prev,
            [connId]: {
              ...existing,
              databases: existing.databases.map((db) =>
                db.name === database ? { ...db, tables, tablesLoaded: true } : db,
              ),
            },
          };
        });
      } catch (err) {
        notify(`加载库 "${database}" 表清单失败: ${String(err)}`, true);
      } finally {
        loadingDbKeysRef.current.delete(dbKey);
        setLoadingDbKeys(new Set(loadingDbKeysRef.current));
      }
    },
    [notify],
  );
  handleLoadDatabaseTablesRef.current = handleLoadDatabaseTables;

  const sqlConnections = useMemo(
    () => connections.filter((c) => c.driver !== 'redis' && c.driver !== 'mongodb'),
    [connections],
  );

  const handleChangeSqlTabTarget = useCallback(
    async (tabId: string, nextConnId: string, nextDatabase?: string) => {
      const targetConn = connections.find((c) => c.id === nextConnId);
      if (!targetConn) return;
      setActiveConnId(targetConn.id);

      if (!connectedIds.has(targetConn.id)) {
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  connectionId: targetConn.id,
                  driver: targetConn.driver,
                  database: undefined,
                  title: t.scriptName || `查询 · ${targetConn.name}`,
                }
              : t,
          ),
        );
        const tree = await connectAndOpen(targetConn, false);
        const resolvedDb = nextDatabase ?? tree?.databases?.[0]?.name;
        setTabs((prev) =>
          prev.map((t) => (t.id === tabId ? { ...t, database: resolvedDb } : t)),
        );
        const dbNode = tree?.databases.find((d) => d.name === resolvedDb);
        if (resolvedDb && dbNode?.tablesLoaded === false) {
          void handleLoadDatabaseTables(targetConn.id, resolvedDb);
        }
        return;
      }

      const tree = treesRef.current[targetConn.id];
      const resolvedDb =
        nextDatabase !== undefined ? nextDatabase : tree?.databases?.[0]?.name;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                connectionId: targetConn.id,
                driver: targetConn.driver,
                database: resolvedDb,
                title: t.scriptName || `查询 · ${targetConn.name}`,
              }
            : t,
        ),
      );
      const dbNode = tree?.databases.find((d) => d.name === resolvedDb);
      if (resolvedDb && dbNode?.tablesLoaded === false) {
        void handleLoadDatabaseTables(targetConn.id, resolvedDb);
      }
    },
    [connections, connectedIds, connectAndOpen, handleLoadDatabaseTables],
  );

  const handleRefreshTree = async (connId: string) => {
    if (refreshingConnIdsRef.current.has(connId)) return;
    refreshingConnIdsRef.current.add(connId);
    setRefreshingConnIds(new Set(refreshingConnIdsRef.current));
    try {
      const prevTree = treesRef.current[connId];
      const prevLoadedByName = new Map(
        (prevTree?.databases ?? [])
          .filter((d) => d.tablesLoaded !== false)
          .map((d) => [d.name, d.tables] as const),
      );
      const freshTree = await api.listObjectTree(connId);
      const mergedTree: ObjectTree = {
        ...freshTree,
        databases: freshTree.databases.map((db) => {
          const prevTables = prevLoadedByName.get(db.name);
          if (db.tablesLoaded === false && prevTables !== undefined) {
            return { ...db, tables: prevTables, tablesLoaded: true };
          }
          return db;
        }),
      };
      setTrees((prev) => ({ ...prev, [connId]: mergedTree }));
      setConnRefreshEpoch((prev) => ({ ...prev, [connId]: (prev[connId] ?? 0) + 1 }));
      if (mergedTree.driver === 'sqlite') {
        notify('对象树已刷新');
      } else {
        notify(`数据库列表已刷新（共 ${mergedTree.databases.length} 个数据库）`);
      }
    } catch (err) {
      notify(`刷新数据库列表失败: ${String(err)}`, true);
    } finally {
      refreshingConnIdsRef.current.delete(connId);
      setRefreshingConnIds(new Set(refreshingConnIdsRef.current));
    }
  };

  useEffect(() => {
    if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[tabs.length - 1]?.id ?? null);
    }
  }, [tabs, activeTabId]);

  const closeTabsMatching = useCallback((predicate: (t: WorkspaceTab) => boolean) => {
    setTabs((prev) => prev.filter((t) => !predicate(t)));
  }, []);

  const handleReorderTabs = useCallback((fromIndex: number, toIndex: number) => {
    setTabs((prev) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex >= prev.length ||
        fromIndex === toIndex
      ) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);

  const handleDropDatabase = useCallback(
    (conn: ConnectionConfig, database: string) => {
      const sql = buildDropDatabaseSql(conn.driver, database);
      setConfirmState({
        open: true,
        isProd: conn.env === 'prod',
        danger: true,
        sql,
        title: `删除数据库 "${database}"`,
        requiredWord: database,
        confirmPrompt: `请输入数据库名 "${database}" 确认永久删除（不可恢复）：`,
        confirmLabel: '永久删除数据库',
        onConfirm: async () => {
          try {
            await api.applyDdl({ connectionId: conn.id, ddlSql: sql });
            closeTabsMatching((t) => t.connectionId === conn.id && t.database === database);
            const tree = await api.listObjectTree(conn.id);
            setTrees((prev) => ({ ...prev, [conn.id]: tree }));
            notify(`已删除数据库 "${database}"`);
          } catch (err) {
            notify(`删除数据库失败: ${String(err)}`, true);
          }
        },
      });
    },
    [closeTabsMatching, notify],
  );

  const handleDropTable = useCallback(
    (
      conn: ConnectionConfig,
      database: string,
      tableName: string,
      tableKind: DbObjectKind,
      extraComment?: string | null,
    ) => {
      if (conn.driver === 'mongodb') {
        const sql = `db.getCollection("${tableName}").drop();`;
        setConfirmState({
          open: true,
          isProd: conn.env === 'prod',
          danger: true,
          sql,
          title: `删除集合 "${tableName}"`,
          requiredWord: tableName,
          confirmPrompt: `请输入集合名 "${tableName}" 确认永久删除（不可恢复）：`,
          confirmLabel: '删除集合',
          onConfirm: async () => {
            try {
              await api.mongoDropCollection({
                connectionId: conn.id,
                database,
                collection: tableName,
              });
              closeTabsMatching(
                (t) =>
                  t.connectionId === conn.id &&
                  t.database === database &&
                  t.tableName === tableName,
              );
              await handleLoadDatabaseTables(conn.id, database, true);
              notify(`已删除集合 "${tableName}"`);
            } catch (err) {
              notify(`删除集合失败: ${String(err)}`, true);
            }
          },
        });
        return;
      }

      const sql = buildDropTableSql(conn.driver, database, tableName, tableKind, extraComment);
      const kindLabelMap: Record<DbObjectKind, string> = {
        table: '数据表',
        view: '视图',
        procedure: '存储过程',
        function: '函数',
        trigger: '触发器',
        event: '事件',
      };
      const kindLabel = kindLabelMap[tableKind] ?? '对象';
      setConfirmState({
        open: true,
        isProd: conn.env === 'prod',
        danger: true,
        sql,
        title: `删除${kindLabel} "${tableName}"`,
        requiredWord: tableName,
        confirmPrompt: `请输入${kindLabel}名 "${tableName}" 确认永久删除（不可恢复）：`,
        confirmLabel: `删除${kindLabel}`,
        onConfirm: async () => {
          try {
            await api.applyDdl({ connectionId: conn.id, database, ddlSql: sql });
            closeTabsMatching(
              (t) =>
                t.connectionId === conn.id &&
                t.database === database &&
                t.tableName === tableName,
            );
            await handleLoadDatabaseTables(conn.id, database, true);
            notify(`已删除${kindLabel} "${tableName}"`);
          } catch (err) {
            notify(`删除${kindLabel}失败: ${String(err)}`, true);
          }
        },
      });
    },
    [closeTabsMatching, notify],
  );

  const handleDeleteConnection = (conn: ConnectionConfig) => {
    const targetLabel =
      conn.driver === 'sqlite'
        ? conn.filePath || '(未指定 SQLite 文件路径)'
        : `${conn.host ?? '127.0.0.1'}:${conn.port ?? ''}${conn.database ? `/${conn.database}` : ''}`;

    setConfirmState({
      open: true,
      isProd: conn.env === 'prod',
      danger: true,
      title: `删除数据库连接 "${conn.name}"`,
      sql: '',
      description: [
        `连接类型：${conn.driver.toUpperCase()}`,
        `连接目标：${targetLabel}`,
        '删除后将移除本地加密保存的连接配置与凭证，并关闭该连接下已打开的标签页（不会删除远端数据库中的任何数据）。',
      ].join('\n'),
      requiredWord: undefined,
      confirmPrompt:
        conn.env === 'prod'
          ? '该连接标记为生产环境 (PROD)，请输入 PROD 确认删除此连接配置：'
          : undefined,
      confirmLabel: '确认删除',
      onConfirm: async () => {
        try {
          await api.deleteConnection(conn.id);
          setConnections((prev) => prev.filter((c) => c.id !== conn.id));
          setConnectedIds((prev) => {
            const next = new Set(prev);
            next.delete(conn.id);
            return next;
          });
          setTrees((prev) => {
            if (!(conn.id in prev)) return prev;
            const next = { ...prev };
            delete next[conn.id];
            return next;
          });
          setTabs((prev) => prev.filter((t) => t.connectionId !== conn.id));
          notify(`已删除连接 "${conn.name}"`);
        } catch (err) {
          notify(`删除失败: ${String(err)}`, true);
        }
      },
    });
  };

  const handleCopyTable = useCallback(
    (
      conn: ConnectionConfig,
      database: string,
      tableName: string,
      rowEstimate?: number | null,
    ) => {
      if (conn.driver === 'redis' || conn.driver === 'mongodb') {
        notify('当前仅支持关系型数据表的复制与粘贴', true);
        return;
      }
      setCopiedTable({ conn, database, tableName, rowEstimate });
      notify(`已复制表「${tableName}」，可在目标数据库右键或按 Ctrl+V 粘贴`);
    },
    [notify],
  );

  const handleRequestPasteTable = useCallback(
    (targetConn: ConnectionConfig, targetDatabase: string) => {
      if (!copiedTable) {
        notify('剪贴板中没有已复制的数据表', true);
        return;
      }
      if (targetConn.driver === 'redis' || targetConn.driver === 'mongodb') {
        notify('目标连接不是关系型 SQL 数据库，无法粘贴数据表', true);
        return;
      }
      const dbNode = treesRef.current[targetConn.id]?.databases.find(
        (d) => d.name === targetDatabase,
      );
      if (dbNode?.tablesLoaded === false) {
        void handleLoadDatabaseTables(targetConn.id, targetDatabase);
      }
      setPasteTableTarget({ conn: targetConn, database: targetDatabase });
    },
    [copiedTable, handleLoadDatabaseTables, notify],
  );

  const openSqlTab = useCallback(
    (
      conn: ConnectionConfig | null,
      database?: string,
      initialSql?: string,
      customTitle?: string,
    ) => {
      if (!conn) {
        notify('请先选择或新建一个数据库连接', true);
        return;
      }
      const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      const preferredDb =
        database ??
        (currentTab?.connectionId === conn.id && currentTab.database
          ? currentTab.database
          : undefined) ??
        [...tabsRef.current]
          .reverse()
          .find((t) => t.connectionId === conn.id && t.database)?.database;

      if (conn.driver === 'redis') {
        const dbName = preferredDb ?? trees[conn.id]?.databases?.[0]?.name ?? 'db0';
        openOrFocusTab({
          id: `redis:${conn.id}:${dbName}`,
          kind: 'redis',
          title: `${conn.name} · ${dbName}`,
          connectionId: conn.id,
          driver: 'redis',
          database: dbName,
        });
        return;
      }
      if (conn.driver === 'mongodb') {
        const dbName = preferredDb ?? trees[conn.id]?.databases?.[0]?.name ?? 'admin';
        openOrFocusTab({
          id: `mongo-console:${conn.id}:${dbName}`,
          kind: 'mongo',
          title: `${conn.name} · ${dbName} 终端`,
          connectionId: conn.id,
          driver: 'mongodb',
          database: dbName,
        });
        return;
      }
      const id = `sql:${conn.id}:${Date.now()}`;
      const db = preferredDb ?? trees[conn.id]?.databases?.[0]?.name;
      openOrFocusTab({
        id,
        kind: 'sql',
        title: customTitle || `查询 · ${conn.name}`,
        connectionId: conn.id,
        driver: conn.driver,
        database: db,
        initialSql,
      });
    },
    [notify, openOrFocusTab, trees],
  );

  const openSchemaDiffTab = useCallback(
    (conn: ConnectionConfig, database?: string, tableName?: string) => {
      setActiveConnId(conn.id);
      const dbLabel = database || trees[conn.id]?.databases?.[0]?.name || '';
      openOrFocusTab({
        id: `diff:${conn.id}:${dbLabel}:${tableName ?? 'all'}`,
        kind: 'schema-diff',
        title: tableName ? `结构对比 · ${tableName}` : `结构对比 · ${dbLabel || conn.name}`,
        connectionId: conn.id,
        driver: conn.driver,
        database: dbLabel || undefined,
        tableName,
      });
    },
    [openOrFocusTab, trees],
  );

  const openErDiagramTab = useCallback(
    (conn: ConnectionConfig, database: string) => {
      setActiveConnId(conn.id);
      openOrFocusTab({
        id: `er:${conn.id}:${database}`,
        kind: 'er-diagram',
        title: `ER 关系图 · ${database}`,
        connectionId: conn.id,
        driver: conn.driver,
        database,
      });
    },
    [openOrFocusTab],
  );

  const handleOpenObjectDefinition = useCallback(
    async (
      conn: ConnectionConfig,
      database: string,
      objectKind: DbObjectKind,
      objectName: string,
    ) => {
      setActiveConnId(conn.id);
      const labelMap: Record<DbObjectKind, string> = {
        table: '表',
        view: '视图',
        procedure: '过程',
        function: '函数',
        trigger: '触发器',
        event: '事件',
      };
      try {
        const ddl = await api.getObjectDefinition(conn.id, database, objectKind, objectName);
        openSqlTab(
          conn,
          database,
          ddl,
          `${labelMap[objectKind] ?? '对象'} · ${objectName}`,
        );
      } catch (err) {
        notify(`获取${labelMap[objectKind] ?? '对象'} "${objectName}" 定义失败: ${String(err)}`, true);
      }
    },
    [notify, openSqlTab],
  );

  const handleCallProcedure = useCallback(
    (conn: ConnectionConfig, database: string, procName: string) => {
      setActiveConnId(conn.id);
      const sql = buildCallProcedureSql(conn.driver, database, procName);
      openSqlTab(conn, database, sql, `调用 · ${procName}`);
    },
    [openSqlTab],
  );

  const handleCallFunction = useCallback(
    (conn: ConnectionConfig, database: string, funcName: string) => {
      setActiveConnId(conn.id);
      const sql = buildCallFunctionSql(conn.driver, database, funcName);
      openSqlTab(conn, database, sql, `调用函数 · ${funcName}`);
    },
    [openSqlTab],
  );

  const handleNewObject = useCallback(
    (
      conn: ConnectionConfig,
      database: string,
      objectKind: 'procedure' | 'function' | 'trigger' | 'event',
    ) => {
      setActiveConnId(conn.id);
      const titleMap = {
        procedure: `新建存储过程 · ${database}`,
        function: `新建函数 · ${database}`,
        trigger: `新建触发器 · ${database}`,
        event: `新建事件 · ${database}`,
      };
      const sql = buildNewObjectTemplateSql(conn.driver, database, objectKind);
      openSqlTab(conn, database, sql, titleMap[objectKind]);
    },
    [openSqlTab],
  );

  const handleOpenSavedScript = useCallback(
    (script: SavedSqlScript) => {
      const existing = tabsRef.current.find((t) => t.scriptId === script.id);
      if (existing) {
        setActiveTabId(existing.id);
        setActiveConnId(existing.connectionId);
        return;
      }
      const targetConn =
        (script.connectionId
          ? sqlConnections.find((c) => c.id === script.connectionId)
          : undefined) ??
        (activeConn && activeConn.driver !== 'redis' && activeConn.driver !== 'mongodb'
          ? activeConn
          : undefined) ??
        sqlConnections.find((c) => c.driver === script.driver) ??
        sqlConnections[0];
      if (!targetConn) {
        notify('请先创建一个 SQL 数据库连接后再打开脚本', true);
        return;
      }
      setActiveConnId(targetConn.id);
      const db = script.database ?? trees[targetConn.id]?.databases?.[0]?.name;
      openOrFocusTab({
        id: `script:${script.id}`,
        kind: 'sql',
        title: script.name,
        connectionId: targetConn.id,
        driver: targetConn.driver,
        database: db,
        initialSql: script.sql,
        scriptId: script.id,
        scriptName: script.name,
      });
    },
    [activeConn, notify, openOrFocusTab, sqlConnections, trees],
  );

  const handleSqlScriptSaved = useCallback(
    (tabId: string, script: SavedSqlScript, allScripts: SavedSqlScript[]) => {
      setSavedScripts(allScripts);
      sqlDraftsRef.current[tabId] = script.sql;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                title: script.name,
                scriptId: script.id,
                scriptName: script.name,
                initialSql: script.sql,
                isDirty: false,
              }
            : t,
        ),
      );
    },
    [],
  );

  const handleSqlTabDirtyChange = useCallback((tabId: string, dirty: boolean) => {
    setTabs((prev) => {
      const target = prev.find((t) => t.id === tabId);
      if (!target || Boolean(target.isDirty) === dirty) return prev;
      return prev.map((t) => (t.id === tabId ? { ...t, isDirty: dirty } : t));
    });
  }, []);

  const handleRenameSavedScript = useCallback(
    (id: string, nextName: string) => {
      const trimmed = nextName.trim();
      if (!trimmed) return;
      setSavedScripts(renameSqlScript(id, trimmed));
      setTabs((prev) =>
        prev.map((t) => (t.scriptId === id ? { ...t, title: trimmed, scriptName: trimmed } : t)),
      );
      notify(`已重命名脚本为「${trimmed}」`);
    },
    [notify],
  );

  const handleDeleteSavedScript = useCallback(
    (id: string) => {
      const target = savedScripts.find((s) => s.id === id);
      setSavedScripts(deleteSqlScript(id));
      setTabs((prev) =>
        prev.map((t) =>
          t.scriptId === id
            ? {
                ...t,
                scriptId: undefined,
                scriptName: undefined,
                isDirty: false,
                title: t.title || 'SQL 查询',
              }
            : t,
        ),
      );
      notify(target ? `已删除脚本「${target.name}」` : '已删除脚本');
    },
    [savedScripts, notify],
  );

  const handleCloseTab = (tabId: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (activeTabId === tabId) {
        const fallback = next[Math.min(idx, next.length - 1)] ?? null;
        setActiveTabId(fallback ? fallback.id : null);
      }
      return next;
    });
  };

  activeConnForShortcutsRef.current = activeConn;
  openSqlTabRef.current = openSqlTab;
  handleCloseTabRef.current = handleCloseTab;

  const handleCloseOtherTabs = (tabId: string) => {
    setTabs((prev) => prev.filter((t) => t.id === tabId));
    setActiveTabId(tabId);
    const target = tabsRef.current.find((t) => t.id === tabId);
    if (target) setActiveConnId(target.connectionId);
  };

  const handleCloseLeftTabs = (tabId: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx <= 0) return prev;
      const next = prev.slice(idx);
      if (activeTabId && !next.some((t) => t.id === activeTabId)) {
        setActiveTabId(tabId);
      }
      return next;
    });
  };

  const handleCloseRightTabs = (tabId: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx < 0 || idx >= prev.length - 1) return prev;
      const next = prev.slice(0, idx + 1);
      if (activeTabId && !next.some((t) => t.id === activeTabId)) {
        setActiveTabId(tabId);
      }
      return next;
    });
  };

  const handleCloseAllTabs = () => {
    setTabs([]);
    setActiveTabId(null);
  };

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    const cmds: PaletteCommand[] = [
      {
        id: 'theme-dark',
        label: '切换为 深海流光玻璃主题 (Bioluminescent Dark)',
        group: '主题外观',
        action: () => handleChangePolarity('dark'),
      },
      {
        id: 'theme-light',
        label: '切换为 悬浮岛屿浅色主题 (Floating Islands Light)',
        group: '主题外观',
        action: () => handleChangePolarity('light'),
      },
      {
        id: 'new-conn',
        label: '新建数据库连接 (MySQL / PostgreSQL / SQLite / Redis / MSSQL / Oracle / MongoDB)',
        group: '连接',
        action: () => {
          setEditingConn(null);
          setConnModalOpen(true);
        },
      },
      {
        id: 'new-sql',
        label: '打开新的 SQL 查询工作台',
        group: '工作台',
        action: () => openSqlTab(activeConn),
      },
      ...(activeConn &&
      activeConn.driver !== 'redis' &&
      activeConn.driver !== 'mongodb'
        ? [
            {
              id: 'open-schema-diff',
              label: `结构对比 (Schema Diff) · ${activeConn.name}`,
              group: '工作台',
              action: () =>
                openSchemaDiffTab(
                  activeConn,
                  activeTab?.connectionId === activeConn.id ? activeTab.database : undefined,
                ),
            },
            ...(trees[activeConn.id]?.databases?.[0]?.name ||
            (activeTab?.connectionId === activeConn.id && activeTab.database)
              ? [
                  {
                    id: 'open-er-diagram',
                    label: `查看 ER 关系图 · ${
                      (activeTab?.connectionId === activeConn.id && activeTab.database) ||
                      trees[activeConn.id]?.databases?.[0]?.name
                    }`,
                    group: '工作台',
                    action: () => {
                      const db =
                        (activeTab?.connectionId === activeConn.id && activeTab.database) ||
                        trees[activeConn.id]?.databases?.[0]?.name;
                      if (db) openErDiagramTab(activeConn, db);
                    },
                  },
                ]
              : []),
          ]
        : []),
      {
        id: 'notif-history',
        label: '打开消息与报错记录',
        group: '工作台',
        action: () => {
          setHistoryOpen(true);
          setNotificationHistory((hist) => hist.map((n) => (n.read ? n : { ...n, read: true })));
        },
      },
      {
        id: 'check-update',
        label: '检查应用更新 (GitHub Releases)',
        group: '应用',
        action: () => setUpdateModalOpen(true),
      },
      {
        id: 'open-feedback',
        label: '意见反馈 / 提交问题 (GitHub Issues)',
        group: '应用',
        action: () => setFeedbackModalOpen(true),
      },
      ...(activeConn &&
      connectedIds.has(activeConn.id) &&
      (activeConn.driver === 'mysql' ||
        activeConn.driver === 'postgres' ||
        activeConn.driver === 'mssql')
        ? [
            {
              id: 'new-db',
              label: `新建数据库 · ${activeConn.name}`,
              group: '数据库',
              action: () => setCreateDbConn(activeConn),
            },
          ]
        : []),
    ];

    for (const c of connections) {
      cmds.push({
        id: `conn-${c.id}`,
        label: `连接并打开 · ${c.name} (${c.driver.toUpperCase()})`,
        group: '连接',
        action: () => connectAndOpen(c, true),
      });
      const tree = trees[c.id];
      if (tree) {
        let tableCmdCount = 0;
        for (const db of tree.databases) {
          for (const t of db.tables) {
            if (tableCmdCount >= 300) break;
            tableCmdCount += 1;
            const kind = t.kind;
            if (
              kind === 'procedure' ||
              kind === 'function' ||
              kind === 'trigger' ||
              kind === 'event'
            ) {
              const groupLabel =
                kind === 'procedure'
                  ? '存储过程'
                  : kind === 'function'
                    ? '函数'
                    : kind === 'trigger'
                      ? '触发器'
                      : '事件';
              cmds.push({
                id: `${kind}-${c.id}-${db.name}-${t.name}`,
                label: `${c.name} / ${db.name} → ${t.name}`,
                group: groupLabel,
                action: () => void handleOpenObjectDefinition(c, db.name, kind, t.name),
              });
            } else {
              cmds.push({
                id: `tbl-${c.id}-${db.name}-${t.name}`,
                label: `${c.name} / ${db.name} → ${t.name}`,
                group: '数据表',
                action: () =>
                  openOrFocusTab({
                    id: `data:${c.id}:${db.name}:${t.name}`,
                    kind: 'data',
                    title: t.name,
                    connectionId: c.id,
                    driver: c.driver,
                    database: db.name,
                    tableName: t.name,
                  }),
              });
            }
          }
          if (tableCmdCount >= 300) break;
        }
      }
    }
    for (const sc of savedScripts) {
      cmds.push({
        id: `script-${sc.id}`,
        label: `打开脚本 · ${sc.name} (${sc.driver.toUpperCase()})`,
        group: '已保存脚本',
        action: () => handleOpenSavedScript(sc),
      });
    }

    return cmds;
  }, [
    activeConn,
    activeTab?.connectionId,
    activeTab?.database,
    connectAndOpen,
    connectedIds,
    connections,
    handleChangePolarity,
    handleOpenObjectDefinition,
    handleOpenSavedScript,
    openErDiagramTab,
    openOrFocusTab,
    openSchemaDiffTab,
    openSqlTab,
    savedScripts,
    trees,
  ]);

  const transferConn = transferState.conn ?? activeConn;

  const openTransferModal = useCallback(
    (
      mode: 'export' | 'import',
      conn: ConnectionConfig,
      database?: string,
      table?: string,
    ) => {
      setActiveConnId(conn.id);
      if (database) {
        const dbNode = treesRef.current[conn.id]?.databases.find((d) => d.name === database);
        if (dbNode?.tablesLoaded === false) {
          void handleLoadDatabaseTables(conn.id, database);
        }
      }
      setTransferState({
        open: true,
        mode,
        conn,
        database,
        table,
      });
    },
    [handleLoadDatabaseTables],
  );

  const activeMetrics: CapsuleMetrics = (activeTab && metricsByTab[activeTab.id]) || {
    rowLabel: activeConn ? activeConn.driver.toUpperCase() : '未连接',
    latencyMs: 0,
    statusText: 'Rust 引擎就绪',
    pendingCount: 0,
  };

  const notificationBellNode = (
    <NotificationBellButton
      totalCount={notificationHistory.length}
      unreadErrorCount={unreadErrorCount}
      active={historyOpen}
      onClick={toggleNotificationHistory}
    />
  );

  return (
    <div
      className="ferro-shell"
      data-polarity={polarity}
      data-driver={activeConn?.driver ?? 'sqlite'}
      data-env={activeConn?.env ?? 'dev'}
    >
      <div className="bio-aura" />
      <div id="ferro-tooltip-layer" className="fixed inset-0 pointer-events-none z-[100]" />
      {activeConn?.env === 'prod' && <div className="prod-beacon-bar" />}

      <TopbarIsland
        activeConn={activeConn}
        connectedIds={connectedIds}
        polarity={polarity}
        hasAvailableUpdate={availableUpdate !== null}
        onChangePolarity={handleChangePolarity}
        onNewQuery={() => openSqlTab(activeConn)}
        onOpenUpdateModal={() => setUpdateModalOpen(true)}
        onOpenFeedbackModal={() => setFeedbackModalOpen(true)}
        onOpenCommandPalette={() => setCmdOpen(true)}
        onOpenNewConnection={() => {
          setEditingConn(null);
          setConnModalOpen(true);
        }}
      />

      <div className="flex-1 min-h-0 flex">
        <SidebarIsland
          connections={connections}
          activeConnId={activeConn?.id ?? null}
          activeTab={activeTab}
          trees={trees}
          connectedIds={connectedIds}
          connectingId={connectingId}
          loadingDbKeys={loadingDbKeys}
          refreshingConnIds={refreshingConnIds}
          connRefreshEpoch={connRefreshEpoch}
          width={sidebarWidth}
          savedScripts={savedScripts}
          onOpenSavedScript={handleOpenSavedScript}
            onRenameSavedScript={handleRenameSavedScript}
            onDeleteSavedScript={handleDeleteSavedScript}
          onConnect={(c) => connectAndOpen(c, true)}
          onOpenConnectionOverview={openConnectionOverview}
          onOpenDatabaseOverview={(conn, database, kindFilter = 'all') => {
            setActiveConnId(conn.id);
            const dbNode = treesRef.current[conn.id]?.databases.find((d) => d.name === database);
            if (dbNode?.tablesLoaded === false) {
              void handleLoadDatabaseTables(conn.id, database);
            }
            const tabId = `db:${conn.id}:${database}`;
            setTabs((prev) => {
              const existing = prev.find((t) => t.id === tabId);
              if (existing) {
                return prev.map((t) =>
                  t.id === tabId ? { ...t, overviewKindFilter: kindFilter } : t,
                );
              }
              return [
                ...prev,
                {
                  id: tabId,
                  kind: 'db-overview',
                  title: database,
                  connectionId: conn.id,
                  driver: conn.driver,
                  database,
                  overviewKindFilter: kindFilter,
                },
              ];
            });
            setActiveTabId(tabId);
          }}
          onNotify={notify}
          onOpenRedisDb={(conn, dbName) => {
            setActiveConnId(conn.id);
            openOrFocusTab({
              id: `redis:${conn.id}:${dbName}`,
              kind: 'redis',
              title: `${conn.name} · ${dbName}`,
              connectionId: conn.id,
              driver: 'redis',
              database: dbName,
            });
          }}
          onSelectConnection={(id) => setActiveConnId(id)}
          onDisconnect={handleDisconnect}
          onRefreshTree={handleRefreshTree}
          onLoadDatabaseTables={handleLoadDatabaseTables}
          onEditConnection={(c) => {
            if (connectingId === c.id) {
              notify(`连接 "${c.name}" 正在建立中，请稍候再编辑`, true);
              return;
            }
            setEditingConn(c);
            setConnModalOpen(true);
          }}
          onDeleteConnection={handleDeleteConnection}
          onOpenTableData={(conn, database, tableName) => {
            setActiveConnId(conn.id);
            if (conn.driver === 'mongodb') {
              openOrFocusTab({
                id: `mongo:${conn.id}:${database}:${tableName}`,
                kind: 'mongo',
                title: tableName,
                connectionId: conn.id,
                driver: 'mongodb',
                database,
                tableName,
              });
              return;
            }
            openOrFocusTab({
              id: `data:${conn.id}:${database}:${tableName}`,
              kind: 'data',
              title: tableName,
              connectionId: conn.id,
              driver: conn.driver,
              database,
              tableName,
            });
          }}
          onOpenTableDesigner={(conn, database, tableName) => {
            setActiveConnId(conn.id);
            openOrFocusTab({
              id: `designer:${conn.id}:${database}:${tableName}`,
              kind: 'designer',
              title: `结构 · ${tableName}`,
              connectionId: conn.id,
              driver: conn.driver,
              database,
              tableName,
            });
          }}
          onRenameTable={(conn, database, tableName) =>
            setRenameTableTarget({ conn, database, tableName })
          }
          copiedTable={copiedTable}
          onCopyTable={handleCopyTable}
          onPasteTable={handleRequestPasteTable}
          onNewTable={(conn, database) => {
            setActiveConnId(conn.id);
            if (conn.driver === 'mongodb') {
              setNewCollectionName('');
              setCreateCollectionTarget({ conn, database });
              return;
            }
            openOrFocusTab({
              id: `newtable:${conn.id}:${database}:${Date.now()}`,
              kind: 'designer',
              title: `新建表 · ${database}`,
              connectionId: conn.id,
              driver: conn.driver,
              database,
              tableName: 'new_table',
              isNewTable: true,
            });
          }}
          onOpenObjectDefinition={handleOpenObjectDefinition}
          onCallProcedure={handleCallProcedure}
          onCallFunction={handleCallFunction}
          onNewObject={handleNewObject}
          onNewDatabase={(conn) => {
            setActiveConnId(conn.id);
            setCreateDbConn(conn);
          }}
          onDropDatabase={handleDropDatabase}
          onDropTable={handleDropTable}
          onNewSqlForConn={(conn, db, initialSql) => openSqlTab(conn, db, initialSql)}
          onImportData={(conn, database, tableName) =>
            openTransferModal('import', conn, database, tableName)
          }
          onExportData={(conn, database, tableName) =>
            openTransferModal('export', conn, database, tableName)
          }
          onOpenSchemaDiff={openSchemaDiffTab}
          onOpenErDiagram={openErDiagramTab}
        />

        <div
          role="separator"
          aria-orientation="vertical"
          title="左右拖拽调整侧边栏宽度（双击重置）"
          onMouseDown={startSidebarResize}
          onDoubleClick={() => {
            setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
            localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(DEFAULT_SIDEBAR_WIDTH));
          }}
          className="w-3 shrink-0 cursor-col-resize flex items-center justify-center group select-none"
        >
          <span
            className="w-0.5 h-12 rounded-full opacity-0 group-hover:opacity-100 transition-opacity"
            style={{ background: 'var(--border-strong)' }}
          />
        </div>

        <main className="workspace-island flex-1 min-w-0 min-h-0 flex flex-col">
          {activeConn?.env === 'prod' && (
            <div
              className="px-4 py-1.5 border-b flex items-center justify-between text-xs font-medium shrink-0"
              style={{
                background: 'var(--danger-soft)',
                color: 'var(--danger)',
                borderColor: 'var(--border-color)',
              }}
            >
              <span className="flex items-center gap-2">
                <AlertTriangle size={14} />
                <span>
                  <strong>生产环境警示 (PROD)：</strong>所有数据修改与 DDL 变更将强制弹出 SQL 预览与二次确认。
                </span>
              </span>
              <span className="font-mono font-bold">SAFE MODE</span>
            </div>
          )}

          {tabs.length > 0 && (
            <WorkspaceTabs
              tabs={tabs}
              activeTabId={activeTabId}
              onSelectTab={(id) => {
                setActiveTabId(id);
                const picked = tabs.find((t) => t.id === id);
                if (picked) setActiveConnId(picked.connectionId);
              }}
              onReorderTabs={handleReorderTabs}
              onCloseTab={handleCloseTab}
              onCloseOtherTabs={handleCloseOtherTabs}
              onCloseLeftTabs={handleCloseLeftTabs}
              onCloseRightTabs={handleCloseRightTabs}
              onCloseAllTabs={handleCloseAllTabs}
              onNewQueryTab={() => openSqlTab(activeConn)}
            />
          )}

          {/* Active Tab Content (all open tabs stay mounted to preserve state) */}
          {tabs.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-4">
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center border"
                style={{
                  background: 'var(--accent-soft)',
                  borderColor: 'var(--border-strong)',
                  color: 'var(--accent)',
                }}
              >
                <Database size={28} />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-bold">欢迎使用 FerroDB Studio</h2>
                <p className="text-xs max-w-md" style={{ color: 'var(--text-muted)' }}>
                  从左侧选择已保存的连接与数据表，或新建 MySQL / PostgreSQL / SQLite / Redis / SQL Server / Oracle / MongoDB 连接开始工作。
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditingConn(null);
                    setConnModalOpen(true);
                  }}
                  className="btn-ferro btn-ferro-accent"
                >
                  <Plus size={14} />
                  <span>新建连接</span>
                </button>
                <button type="button" onClick={() => setCmdOpen(true)} className="btn-ferro">
                  打开 Ctrl+K 命令面板
                </button>
              </div>
            </div>
          ) : (
            tabs.map((tab) => {
              const tabConn = connections.find((c) => c.id === tab.connectionId);
              if (!tabConn) return null;
              const isVisible = tab.id === activeTabId;

              return (
                <div
                  key={tab.id}
                  className={isVisible ? 'flex-1 min-h-0 flex flex-col' : 'hidden'}
                >
                  {tab.kind === 'data' && tab.tableName && (
                    <DataGridView
                      tabId={tab.id}
                      isActive={isVisible}
                      conn={tabConn}
                      database={tab.database}
                      tableName={tab.tableName}
                      onMetricsChange={updateTabMetrics}
                      onOpenDesigner={() =>
                        openOrFocusTab({
                          id: `designer:${tabConn.id}:${tab.database}:${tab.tableName}`,
                          kind: 'designer',
                          title: `结构 · ${tab.tableName}`,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database: tab.database,
                          tableName: tab.tableName,
                        })
                      }
                      onRequestProdConfirm={handleRequestProdConfirm}
                      onShowSqlPreview={handleShowSqlPreview}
                      onNotify={notify}
                      footerExtra={notificationBellNode}
                    />
                  )}

                  {tab.kind === 'sql' && (
                    <SqlWorkbenchView
                      tabId={tab.id}
                      conn={tabConn}
                      connections={sqlConnections}
                      connectedIds={connectedIds}
                      connectingId={connectingId}
                      database={tab.database}
                      initialSql={tab.initialSql}
                      scriptId={tab.scriptId}
                      scriptName={tab.scriptName}
                      objectTree={trees[tabConn.id]}
                      polarity={polarity}
                      onChangeTarget={handleChangeSqlTabTarget}
                      onConnectConn={(c) => void connectAndOpen(c, false)}
                      onSqlChange={handleSqlDraftChange}
                      onSavedScript={handleSqlScriptSaved}
                      onDirtyChange={handleSqlTabDirtyChange}
                      onMetricsChange={updateTabMetrics}
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'designer' && tab.tableName && (
                    <TableDesignerView
                      tabId={tab.id}
                      conn={tabConn}
                      database={tab.database}
                      tableName={tab.tableName}
                      isNewTable={tab.isNewTable}
                      onMetricsChange={updateTabMetrics}
                      onTableCreatedOrAltered={(createdTableName) => {
                        if (tab.database) {
                          void handleLoadDatabaseTables(tabConn.id, tab.database, true);
                        } else {
                          void handleRefreshTree(tabConn.id);
                        }
                        if (tab.isNewTable && createdTableName) {
                          const dataTabId = `data:${tabConn.id}:${tab.database ?? ''}:${createdTableName}`;
                          const nextDataTab: WorkspaceTab = {
                            id: dataTabId,
                            kind: 'data',
                            title: createdTableName,
                            connectionId: tabConn.id,
                            driver: tabConn.driver,
                            database: tab.database,
                            tableName: createdTableName,
                          };
                          setTabs((prev) => {
                            const alreadyExists = prev.some((t) => t.id === dataTabId);
                            if (alreadyExists) {
                              return prev.filter((t) => t.id !== tab.id);
                            }
                            return prev.map((t) => (t.id === tab.id ? nextDataTab : t));
                          });
                          setActiveTabId(dataTabId);
                          setMetricsByTab((prev) => {
                            if (!(tab.id in prev)) return prev;
                            const next = { ...prev };
                            delete next[tab.id];
                            return next;
                          });
                        }
                      }}
                      onRequestRename={
                        !tab.isNewTable
                          ? () =>
                              setRenameTableTarget({
                                conn: tabConn,
                                database: tab.database,
                                tableName: tab.tableName!,
                              })
                          : undefined
                      }
                      onRequestProdConfirm={(ddlSql, onConfirm) =>
                        setConfirmState({ open: true, isProd: true, sql: ddlSql, onConfirm })
                      }
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'conn-overview' && (
                    <ConnectionOverviewView
                      tabId={tab.id}
                      conn={tabConn}
                      tree={trees[tabConn.id]}
                      isRefreshing={refreshingConnIds.has(tabConn.id)}
                      onMetricsChange={updateTabMetrics}
                      onOpenDatabase={(database) => {
                        if (tabConn.driver === 'redis') {
                          openOrFocusTab({
                            id: `redis:${tabConn.id}:${database}`,
                            kind: 'redis',
                            title: `${tabConn.name} · ${database}`,
                            connectionId: tabConn.id,
                            driver: 'redis',
                            database,
                          });
                          return;
                        }
                        const dbNode = treesRef.current[tabConn.id]?.databases.find(
                          (d) => d.name === database,
                        );
                        if (dbNode?.tablesLoaded === false) {
                          void handleLoadDatabaseTables(tabConn.id, database);
                        }
                        openOrFocusTab({
                          id: `db:${tabConn.id}:${database}`,
                          kind: 'db-overview',
                          title: database,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database,
                        });
                      }}
                      onNewDatabase={() => setCreateDbConn(tabConn)}
                      onDropDatabase={(database) => handleDropDatabase(tabConn, database)}
                      onNewQuery={(database) => openSqlTab(tabConn, database)}
                      onRefreshTree={() => void handleRefreshTree(tabConn.id)}
                    />
                  )}

                  {tab.kind === 'db-overview' && tab.database && (
                    <DatabaseOverviewView
                      tabId={tab.id}
                      isActive={tab.id === activeTabId}
                      conn={tabConn}
                      database={tab.database}
                      dbNode={trees[tabConn.id]?.databases.find((d) => d.name === tab.database)}
                      isLoadingTables={loadingDbKeys.has(`${tabConn.id}:${tab.database}`)}
                      initialKindFilter={tab.overviewKindFilter}
                      copiedTable={copiedTable}
                      onMetricsChange={updateTabMetrics}
                      onEnsureTablesLoaded={() =>
                        void handleLoadDatabaseTables(tabConn.id, tab.database!)
                      }
                      onRefreshTables={() =>
                        void handleLoadDatabaseTables(tabConn.id, tab.database!, true)
                      }
                      onOpenTableData={(tableName) => {
                        if (tabConn.driver === 'mongodb') {
                          openOrFocusTab({
                            id: `mongo:${tabConn.id}:${tab.database}:${tableName}`,
                            kind: 'mongo',
                            title: tableName,
                            connectionId: tabConn.id,
                            driver: 'mongodb',
                            database: tab.database,
                            tableName,
                          });
                          return;
                        }
                        openOrFocusTab({
                          id: `data:${tabConn.id}:${tab.database}:${tableName}`,
                          kind: 'data',
                          title: tableName,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database: tab.database,
                          tableName,
                        });
                      }}
                      onOpenTableDesigner={(tableName) =>
                        openOrFocusTab({
                          id: `designer:${tabConn.id}:${tab.database}:${tableName}`,
                          kind: 'designer',
                          title: `结构 · ${tableName}`,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database: tab.database,
                          tableName,
                        })
                      }
                      onOpenObjectDefinition={(objectKind, objectName) =>
                        void handleOpenObjectDefinition(
                          tabConn,
                          tab.database!,
                          objectKind,
                          objectName,
                        )
                      }
                      onNewObject={(objectKind) =>
                        handleNewObject(tabConn, tab.database!, objectKind)
                      }
                      onRenameTable={(tableName) =>
                        setRenameTableTarget({
                          conn: tabConn,
                          database: tab.database,
                          tableName,
                        })
                      }
                      onCopyTable={(tableName, rowEstimate) =>
                        handleCopyTable(tabConn, tab.database!, tableName, rowEstimate)
                      }
                      onPasteTable={() => handleRequestPasteTable(tabConn, tab.database!)}
                      onNewTable={() => {
                        if (tabConn.driver === 'mongodb') {
                          setNewCollectionName('');
                          setCreateCollectionTarget({ conn: tabConn, database: tab.database! });
                          return;
                        }
                        openOrFocusTab({
                          id: `newtable:${tabConn.id}:${tab.database}:${Date.now()}`,
                          kind: 'designer',
                          title: `新建表 · ${tab.database}`,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database: tab.database,
                          tableName: 'new_table',
                          isNewTable: true,
                        });
                      }}
                      onDropTable={(tableName, tableKind, extraComment) =>
                        handleDropTable(tabConn, tab.database!, tableName, tableKind, extraComment)
                      }
                      onNewQuery={(initialSql) => openSqlTab(tabConn, tab.database, initialSql)}
                      onOpenImport={() =>
                        setTransferState({
                          open: true,
                          mode: 'import',
                          conn: tabConn,
                          database: tab.database,
                        })
                      }
                      onOpenExport={(tableName) =>
                        setTransferState({
                          open: true,
                          mode: 'export',
                          conn: tabConn,
                          database: tab.database,
                          table: tableName,
                        })
                      }
                      onOpenSchemaDiff={(tbl) =>
                        openSchemaDiffTab(tabConn, tab.database, tbl)
                      }
                      onOpenErDiagram={() =>
                        openErDiagramTab(tabConn, tab.database!)
                      }
                    />
                  )}

                  {tab.kind === 'schema-diff' && (
                    <SchemaDiffView
                      tabId={tab.id}
                      connections={connections}
                      connectedIds={connectedIds}
                      trees={trees}
                      initialSourceConnId={tab.connectionId}
                      initialSourceDb={tab.database}
                      initialSourceTable={tab.tableName}
                      onConnectConn={(c) => connectAndOpen(c, false)}
                      onLoadDatabaseTables={handleLoadDatabaseTables}
                      onOpenSqlTab={openSqlTab}
                      onRequestProdConfirm={handleRequestProdConfirm}
                      onMetricsChange={updateTabMetrics}
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'er-diagram' && tab.database && (
                    <ErDiagramView
                      tabId={tab.id}
                      conn={tabConn}
                      database={tab.database}
                      dbNode={trees[tabConn.id]?.databases.find((d) => d.name === tab.database)}
                      onEnsureTablesLoaded={() =>
                        void handleLoadDatabaseTables(tabConn.id, tab.database!)
                      }
                      onOpenTableDesigner={(tableName) =>
                        openOrFocusTab({
                          id: `designer:${tabConn.id}:${tab.database}:${tableName}`,
                          kind: 'designer',
                          title: `结构 · ${tableName}`,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database: tab.database,
                          tableName,
                        })
                      }
                      onOpenTableData={(tableName) =>
                        openOrFocusTab({
                          id: `data:${tabConn.id}:${tab.database}:${tableName}`,
                          kind: 'data',
                          title: tableName,
                          connectionId: tabConn.id,
                          driver: tabConn.driver,
                          database: tab.database,
                          tableName,
                        })
                      }
                      onMetricsChange={updateTabMetrics}
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'redis' && (
                    <RedisBrowserView
                      tabId={tab.id}
                      conn={tabConn}
                      database={tab.database}
                      onMetricsChange={updateTabMetrics}
                      onNotify={notify}
                    />
                  )}

                  {tab.kind === 'mongo' && tab.database && (
                    <MongoBrowserView
                      tabId={tab.id}
                      conn={tabConn}
                      database={tab.database}
                      collection={tab.tableName}
                      onMetricsChange={updateTabMetrics}
                      onNotify={notify}
                    />
                  )}
                </div>
              );
            })
          )}

          {activeTab?.kind !== 'data' && (
            <ExecutionCapsule metrics={activeMetrics} rightExtra={notificationBellNode} />
          )}
        </main>
      </div>

      <ConnectionModal
        open={connModalOpen}
        editingConn={editingConn}
        onClose={() => setConnModalOpen(false)}
        onSaved={async (saved) => {
          const list = await api.listConnections();
          setConnections(list);
          const wasConnected = connectedIds.has(saved.id);
          const driverChanged = Boolean(
            editingConn && editingConn.id === saved.id && editingConn.driver !== saved.driver,
          );

          setTabs((prev) => {
            if (driverChanged) {
              return prev.filter((t) => t.connectionId !== saved.id);
            }
            return prev.map((t) => {
              if (t.connectionId !== saved.id) return t;
              let title = t.title;
              if (t.kind === 'conn-overview') title = saved.name;
              else if (t.kind === 'sql') title = `查询 · ${saved.name}`;
              else if (t.kind === 'redis') title = `${saved.name} · ${t.database ?? 'db0'}`;
              else if (t.kind === 'mongo' && !t.tableName)
                title = `${saved.name} · ${t.database ?? 'admin'} 终端`;
              return { ...t, driver: saved.driver, title };
            });
          });

          if (wasConnected) {
            const refreshed = await connectAndOpen(saved, driverChanged, true);
            if (refreshed) {
              notify(`连接 "${saved.name}" 已保存并刷新连接`);
            }
          } else {
            notify(`连接 "${saved.name}" 已加密保存`);
            void connectAndOpen(saved, true, false);
          }
        }}
      />

      <ImportExportModal
        open={transferState.open}
        initialMode={transferState.mode}
        conn={transferConn}
        objectTree={transferConn ? trees[transferConn.id] : undefined}
        defaultDatabase={transferState.database}
        defaultTable={transferState.table}
        defaultSql={transferState.sql}
        resultSnapshot={transferState.resultSnapshot}
        onClose={() => setTransferState((s) => ({ ...s, open: false }))}
        onNotify={notify}
        onCompleted={() => {
          if (!transferConn) return;
          if (transferState.database) {
            void handleLoadDatabaseTables(transferConn.id, transferState.database, true);
          } else {
            void handleRefreshTree(transferConn.id);
          }
        }}
      />

      <CommandPalette
        open={cmdOpen}
        commands={paletteCommands}
        onClose={() => setCmdOpen(false)}
      />

      <ConfirmProdModal
        open={confirmState.open}
        isProd={confirmState.isProd}
        sqlPreview={confirmState.sql}
        description={confirmState.description}
        title={confirmState.title}
        danger={confirmState.danger}
        requiredWord={confirmState.requiredWord}
        confirmLabel={confirmState.confirmLabel}
        confirmPrompt={confirmState.confirmPrompt}
        onClose={() => setConfirmState((s) => ({ ...s, open: false }))}
        onConfirm={confirmState.onConfirm}
      />

      <CreateDatabaseModal
        open={createDbConn !== null}
        conn={createDbConn}
        onClose={() => setCreateDbConn(null)}
        onNotify={notify}
        onCreated={async (conn, dbName) => {
          const tree = await api.listObjectTree(conn.id);
          setTrees((prev) => ({ ...prev, [conn.id]: tree }));
          notify(`已创建数据库 "${dbName}"`);
        }}
      />

      {createCollectionTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div
            className="w-full max-w-md rounded-2xl border overflow-hidden shadow-2xl"
            style={{ background: 'var(--surface-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <div
              className="px-4 py-3 border-b flex items-center gap-2 text-sm font-semibold"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <Database size={15} style={{ color: 'var(--accent)' }} />
              <span>新建集合 · {createCollectionTarget.database}</span>
            </div>
            <div className="p-4 space-y-2">
              <label className="block space-y-1 text-xs">
                <span style={{ color: 'var(--text-secondary)' }}>集合名称</span>
                <input
                  type="text"
                  autoFocus
                  value={newCollectionName}
                  onChange={(e) => setNewCollectionName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && !creatingCollection) {
                      setCreateCollectionTarget(null);
                    }
                  }}
                  placeholder="例如 users 或 order_events"
                  className="input-ferro w-full font-mono"
                />
              </label>
            </div>
            <div
              className="px-4 py-2.5 border-t flex items-center justify-end gap-2"
              style={{ borderColor: 'var(--border-color)' }}
            >
              <button
                type="button"
                disabled={creatingCollection}
                onClick={() => setCreateCollectionTarget(null)}
                className="btn-ferro text-xs px-3 py-1.5"
              >
                取消
              </button>
              <button
                type="button"
                disabled={creatingCollection || !newCollectionName.trim()}
                onClick={async () => {
                  const colName = newCollectionName.trim();
                  if (!colName || !createCollectionTarget) return;
                  const { conn, database } = createCollectionTarget;
                  setCreatingCollection(true);
                  try {
                    await api.mongoCreateCollection({
                      connectionId: conn.id,
                      database,
                      collection: colName,
                    });
                    await handleLoadDatabaseTables(conn.id, database, true);
                    setCreateCollectionTarget(null);
                    openOrFocusTab({
                      id: `mongo:${conn.id}:${database}:${colName}`,
                      kind: 'mongo',
                      title: colName,
                      connectionId: conn.id,
                      driver: 'mongodb',
                      database,
                      tableName: colName,
                    });
                    notify(`已创建集合 "${database}.${colName}"`);
                  } catch (err) {
                    notify(`创建集合失败: ${String(err)}`, true);
                  } finally {
                    setCreatingCollection(false);
                  }
                }}
                className="btn-ferro btn-ferro-accent text-xs px-3 py-1.5"
              >
                {creatingCollection ? '创建中...' : '创建集合'}
              </button>
            </div>
          </div>
        </div>
      )}

      <RenameTableModal
        open={renameTableTarget !== null}
        conn={renameTableTarget?.conn ?? null}
        database={renameTableTarget?.database}
        tableName={renameTableTarget?.tableName ?? ''}
        onClose={() => setRenameTableTarget(null)}
        onNotify={notify}
        onRenamed={async (conn, database, oldTableName, newFullTableName) => {
          if (database) {
            await handleLoadDatabaseTables(conn.id, database, true);
          } else {
            await handleRefreshTree(conn.id);
          }

          let redirectedActiveId: string | null = null;
          setTabs((prev) =>
            prev.map((t) => {
              if (
                t.connectionId === conn.id &&
                t.database === database &&
                t.tableName === oldTableName &&
                (t.kind === 'data' || (t.kind === 'designer' && !t.isNewTable))
              ) {
                const nextId =
                  t.kind === 'data'
                    ? `data:${conn.id}:${database ?? ''}:${newFullTableName}`
                    : `designer:${conn.id}:${database ?? ''}:${newFullTableName}`;
                const nextTitle =
                  t.kind === 'data' ? newFullTableName : `结构 · ${newFullTableName}`;
                if (activeTabIdRef.current === t.id) {
                  redirectedActiveId = nextId;
                }
                return {
                  ...t,
                  id: nextId,
                  title: nextTitle,
                  tableName: newFullTableName,
                };
              }
              return t;
            }),
          );
          if (redirectedActiveId) {
            setActiveTabId(redirectedActiveId);
          }
          notify(`已将表 "${oldTableName}" 重命名为 "${newFullTableName}"`);
        }}
      />

      <PasteTableModal
        open={pasteTableTarget !== null}
        source={copiedTable}
        targetConn={pasteTableTarget?.conn ?? null}
        targetDatabase={pasteTableTarget?.database}
        existingTableNames={
          pasteTableTarget
            ? (trees[pasteTableTarget.conn.id]?.databases
                .find((d) => d.name === pasteTableTarget.database)
                ?.tables.filter((t) => !t.kind || t.kind === 'table' || t.kind === 'view')
                .map((t) => t.name) ?? [])
            : []
        }
        onClose={() => setPasteTableTarget(null)}
        onNotify={notify}
        onCopied={async (targetConn, targetDatabase) => {
          if (targetDatabase) {
            await handleLoadDatabaseTables(targetConn.id, targetDatabase, true);
          } else {
            await handleRefreshTree(targetConn.id);
          }
        }}
      />

      <UpdateModal
        open={updateModalOpen}
        initialUpdate={availableUpdate}
        onClose={() => setUpdateModalOpen(false)}
        onUpdateFound={setAvailableUpdate}
      />

      <FeedbackModal
        open={feedbackModalOpen}
        activeDriver={activeConn?.driver ?? null}
        onClose={() => setFeedbackModalOpen(false)}
        onNotify={notify}
      />

      {/* Global Notification Toasts & History Center (above all modals) */}
      <NotificationCenter
        activeToasts={activeToasts}
        history={notificationHistory}
        historyOpen={historyOpen}
        onDismissToast={handleDismissToast}
        onDismissAllToasts={handleDismissAllToasts}
        onCloseHistory={handleCloseHistory}
        onRemoveHistoryItem={handleRemoveHistoryItem}
        onClearHistory={handleClearHistory}
      />
    </div>
  );
};
