import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Braces,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Code2,
  Columns3,
  Copy,
  Database,
  Download,
  Edit3,
  Eye,
  FileCode2,
  FolderMinus,
  FolderOpen,
  GitCompareArrows,
  KeyRound,
  ListTree,
  Network,
  Play,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TerminalSquare,
  Trash2,
  Unplug,
  Upload,
  Wrench,
  Zap,
} from 'lucide-react';
import type {
  ConnectionConfig,
  CopiedTableRef,
  DbObjectKind,
  ObjectTree,
  OverviewKindFilter,
  TableObject,
  TableSchema,
  WorkspaceTab,
} from '../types/ferro';
import { api, getSupportedObjectCategories } from '../api/tauri';
import { copyTextToClipboard } from '../utils/clipboard';
import type { SavedSqlScript } from '../utils/savedSqlScripts';
import { loadSidebarExpandState, saveSidebarExpandState } from '../utils/workspaceState';
import { DriverBadge } from './DriverBadge';

interface SidebarIslandProps {
  connections: ConnectionConfig[];
  activeConnId: string | null;
  activeTab?: WorkspaceTab | null;
  trees: Record<string, ObjectTree>;
  connectedIds: Set<string>;
  connectingId: string | null;
  loadingDbKeys: Set<string>;
  refreshingConnIds: Set<string>;
  connRefreshEpoch?: Record<string, number>;
  width?: number;
  savedScripts: SavedSqlScript[];
  onOpenSavedScript: (script: SavedSqlScript) => void;
  onRenameSavedScript: (id: string, nextName: string) => void;
  onDeleteSavedScript: (id: string) => void;
  onConnect: (conn: ConnectionConfig) => void;
  onOpenConnectionOverview: (conn: ConnectionConfig) => void;
  onOpenDatabaseOverview: (
    conn: ConnectionConfig,
    database: string,
    kindFilter?: OverviewKindFilter,
  ) => void;
  onOpenRedisDb: (conn: ConnectionConfig, dbName: string) => void;
  onSelectConnection: (connId: string) => void;
  onDisconnect: (connId: string) => void;
  onRefreshTree: (connId: string) => void;
  onLoadDatabaseTables: (connId: string, database: string, force?: boolean) => Promise<void>;
  onEditConnection: (conn: ConnectionConfig) => void;
  onDeleteConnection: (conn: ConnectionConfig) => void;
  onOpenTableData: (conn: ConnectionConfig, database: string, tableName: string) => void;
  onOpenTableDesigner: (conn: ConnectionConfig, database: string, tableName: string) => void;
  onRenameTable: (conn: ConnectionConfig, database: string, tableName: string) => void;
  copiedTable?: CopiedTableRef | null;
  onCopyTable?: (
    conn: ConnectionConfig,
    database: string,
    tableName: string,
    rowEstimate?: number | null,
  ) => void;
  onPasteTable?: (conn: ConnectionConfig, database: string) => void;
  onNewTable: (conn: ConnectionConfig, database: string) => void;
  onOpenObjectDefinition: (
    conn: ConnectionConfig,
    database: string,
    objectKind: DbObjectKind,
    objectName: string,
  ) => void;
  onCallProcedure: (conn: ConnectionConfig, database: string, procName: string) => void;
  onCallFunction: (conn: ConnectionConfig, database: string, fnName: string) => void;
  onNewObject: (
    conn: ConnectionConfig,
    database: string,
    objectKind: 'procedure' | 'function' | 'trigger' | 'event',
  ) => void;
  onNewDatabase: (conn: ConnectionConfig) => void;
  onDropDatabase: (conn: ConnectionConfig, database: string) => void;
  onDropTable: (
    conn: ConnectionConfig,
    database: string,
    tableName: string,
    tableKind: DbObjectKind,
    extraComment?: string | null,
  ) => void;
  onNewSqlForConn: (conn: ConnectionConfig, database?: string, initialSql?: string) => void;
  onImportData: (conn: ConnectionConfig, database: string, tableName?: string) => void;
  onExportData: (conn: ConnectionConfig, database: string, tableName?: string) => void;
  onOpenSchemaDiff?: (conn: ConnectionConfig, database?: string, tableName?: string) => void;
  onOpenErDiagram?: (conn: ConnectionConfig, database: string) => void;
  onNotify?: (msg: string, isErr?: boolean) => void;
}

type ContextTarget =
  | { kind: 'connection'; conn: ConnectionConfig }
  | { kind: 'database'; conn: ConnectionConfig; database: string }
  | {
      kind: 'folder';
      conn: ConnectionConfig;
      database: string;
      folderKind: DbObjectKind;
    }
  | {
      kind: 'table';
      conn: ConnectionConfig;
      database: string;
      tableName: string;
      tableKind: DbObjectKind;
      extraComment?: string | null;
    }
  | { kind: 'script'; script: SavedSqlScript };

interface ContextMenuState {
  x: number;
  y: number;
  target: ContextTarget;
}

interface MenuItem {
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  dividerBefore?: boolean;
  onClick: () => void;
}

export const SidebarIsland: React.FC<SidebarIslandProps> = ({
  connections,
  activeConnId,
  activeTab,
  trees,
  connectedIds,
  connectingId,
  loadingDbKeys,
  refreshingConnIds,
  connRefreshEpoch,
  width = 285,
  savedScripts,
  onOpenSavedScript,
  onRenameSavedScript,
  onDeleteSavedScript,
  onConnect,
  onOpenConnectionOverview,
  onOpenDatabaseOverview,
  onOpenRedisDb,
  onSelectConnection,
  onDisconnect,
  onRefreshTree,
  onLoadDatabaseTables,
  onEditConnection,
  onDeleteConnection,
  onOpenTableData,
  onOpenTableDesigner,
  onRenameTable,
  copiedTable,
  onCopyTable,
  onPasteTable,
  onNewTable,
  onOpenObjectDefinition,
  onCallProcedure,
  onCallFunction,
  onNewObject,
  onNewDatabase,
  onDropDatabase,
  onDropTable,
  onNewSqlForConn,
  onImportData,
  onExportData,
  onOpenSchemaDiff,
  onOpenErDiagram,
  onNotify,
}) => {
  const initialExpand = useMemo(() => loadSidebarExpandState(), []);
  const [filter, setFilter] = useState('');
  const [expandedConns, setExpandedConns] = useState<Set<string>>(new Set());
  const [expandedDbs, setExpandedDbs] = useState<Set<string>>(
    () => new Set(initialExpand.expandedDbs),
  );
  const [categoryFolderOverrides, setCategoryFolderOverrides] = useState<Record<string, boolean>>(
    () => initialExpand.categoryFolderOverrides,
  );
  const [expandedTables, setExpandedTables] = useState<Set<string>>(new Set());
  const [expandedMetaFolders, setExpandedMetaFolders] = useState<Set<string>>(new Set());
  const [tableSchemas, setTableSchemas] = useState<Record<string, TableSchema>>({});
  const [loadingTableKeys, setLoadingTableKeys] = useState<Set<string>>(new Set());
  const [tableSchemaErrors, setTableSchemaErrors] = useState<Record<string, string>>({});
  const [selectedTreeTable, setSelectedTreeTable] = useState<string | null>(null);
  const focusedNodeRef = useRef<{
    kind: 'table' | 'database' | 'folder';
    conn: ConnectionConfig;
    database: string;
    tableName?: string;
    tableKind?: DbObjectKind;
    rowEstimate?: number | null;
  } | null>(null);
  const [scriptsExpanded, setScriptsExpanded] = useState<boolean>(initialExpand.scriptsExpanded);
  const [editingScriptId, setEditingScriptId] = useState<string | null>(null);
  const [editingScriptName, setEditingScriptName] = useState('');
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  useEffect(() => {
    saveSidebarExpandState({
      expandedDbs: Array.from(expandedDbs),
      categoryFolderOverrides,
      scriptsExpanded,
    });
  }, [expandedDbs, categoryFolderOverrides, scriptsExpanded]);

  useEffect(() => {
    for (const [connId, tree] of Object.entries(trees)) {
      if (!connectedIds.has(connId)) continue;
      for (const db of tree.databases) {
        const dbKey = `${connId}:${db.name}`;
        if (expandedDbs.has(dbKey) && db.tablesLoaded === false) {
          void onLoadDatabaseTables(connId, db.name);
        }
      }
    }
  }, [trees, connectedIds, expandedDbs, onLoadDatabaseTables]);

  const prevConnectedRef = useRef<Set<string>>(new Set());
  const prevRefreshEpochRef = useRef<Record<string, number>>({});
  const loadingTableKeysRef = useRef<Set<string>>(new Set());
  const tableSchemasRef = useRef<Record<string, TableSchema>>({});
  tableSchemasRef.current = tableSchemas;

  const invalidateSchemasByPrefix = useCallback((prefix: string) => {
    setTableSchemas((prev) => {
      let changed = false;
      const next: Record<string, TableSchema> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setTableSchemaErrors((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
  }, []);

  // Automatically expand connections when they become connected, and remove/prune when disconnected
  useEffect(() => {
    const prev = prevConnectedRef.current;
    const newlyConnected: string[] = [];
    const disconnected: string[] = [];

    for (const id of connectedIds) {
      if (!prev.has(id)) newlyConnected.push(id);
    }
    for (const id of prev) {
      if (!connectedIds.has(id)) disconnected.push(id);
    }

    if (newlyConnected.length > 0 || disconnected.length > 0) {
      setExpandedConns((curr) => {
        const next = new Set(curr);
        for (const id of newlyConnected) next.add(id);
        for (const id of disconnected) next.delete(id);
        return next;
      });
    }

    if (disconnected.length > 0) {
      const prefixes = disconnected.map((id) => `${id}:`);
      const matchesDisconnected = (key: string) => prefixes.some((p) => key.startsWith(p));

      setExpandedDbs((curr) => {
        const next = new Set(Array.from(curr).filter((k) => !matchesDisconnected(k)));
        return next.size === curr.size ? curr : next;
      });
      setCategoryFolderOverrides((curr) => {
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(curr)) {
          if (matchesDisconnected(k)) changed = true;
          else next[k] = v;
        }
        return changed ? next : curr;
      });
      setExpandedTables((curr) => {
        const next = new Set(Array.from(curr).filter((k) => !matchesDisconnected(k)));
        return next.size === curr.size ? curr : next;
      });
      setExpandedMetaFolders((curr) => {
        const next = new Set(Array.from(curr).filter((k) => !matchesDisconnected(k)));
        return next.size === curr.size ? curr : next;
      });
      for (const prefix of prefixes) {
        invalidateSchemasByPrefix(prefix);
      }
    }

    prevConnectedRef.current = new Set(connectedIds);
  }, [connectedIds, invalidateSchemasByPrefix]);

  useEffect(() => {
    if (!connRefreshEpoch) return;
    const prev = prevRefreshEpochRef.current;
    for (const [connId, epoch] of Object.entries(connRefreshEpoch)) {
      if ((prev[connId] ?? 0) !== epoch) {
        invalidateSchemasByPrefix(`${connId}:`);
      }
    }
    prevRefreshEpochRef.current = { ...connRefreshEpoch };
  }, [connRefreshEpoch, invalidateSchemasByPrefix]);

  // Dismiss context menu on outside click / right-click / Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onContextElsewhere = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-ferro-ctx-target="true"]')) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', onContextElsewhere);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', onContextElsewhere);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ctxMenu]);

  const grouped = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const map = new Map<string, ConnectionConfig[]>();
    for (const c of connections) {
      const tree = trees[c.id];
      const connHit =
        !q || c.name.toLowerCase().includes(q) || c.driver.toLowerCase().includes(q);
      const tableHit = tree?.databases.some(
        (db) =>
          db.name.toLowerCase().includes(q) ||
          db.tables.some((t) => t.name.toLowerCase().includes(q)),
      );
      if (!connHit && !tableHit) continue;
      const g = c.group || '默认分组';
      const arr = map.get(g) ?? [];
      arr.push(c);
      map.set(g, arr);
    }
    return Array.from(map.entries());
  }, [connections, trees, filter]);

  const toggleConn = (connId: string) => {
    setExpandedConns((prev) => {
      const next = new Set(prev);
      if (next.has(connId)) next.delete(connId);
      else next.add(connId);
      return next;
    });
  };

  const loadTableSchema = useCallback(
    async (connId: string, database: string, tableName: string, force = false) => {
      const tableKey = `${connId}:${database}:${tableName}`;
      if (loadingTableKeysRef.current.has(tableKey)) return;
      if (!force && tableSchemasRef.current[tableKey]) return;

      loadingTableKeysRef.current.add(tableKey);
      setLoadingTableKeys(new Set(loadingTableKeysRef.current));
      setTableSchemaErrors((prev) => {
        if (!(tableKey in prev)) return prev;
        const next = { ...prev };
        delete next[tableKey];
        return next;
      });
      try {
        const schema = await api.getTableSchema(connId, database, tableName);
        setTableSchemas((prev) => ({ ...prev, [tableKey]: schema }));
      } catch (err) {
        setTableSchemaErrors((prev) => ({ ...prev, [tableKey]: String(err) }));
      } finally {
        loadingTableKeysRef.current.delete(tableKey);
        setLoadingTableKeys(new Set(loadingTableKeysRef.current));
      }
    },
    [],
  );

  const toggleTableExpand = useCallback(
    (connId: string, database: string, tableName: string) => {
      const tableKey = `${connId}:${database}:${tableName}`;
      const willExpand = !expandedTables.has(tableKey);
      setExpandedTables((prev) => {
        const next = new Set(prev);
        if (willExpand) next.add(tableKey);
        else next.delete(tableKey);
        return next;
      });
      if (willExpand) {
        setExpandedMetaFolders((prev) => {
          const colsKey = `${tableKey}:cols`;
          if (prev.has(colsKey)) return prev;
          const next = new Set(prev);
          next.add(colsKey);
          return next;
        });
        void loadTableSchema(connId, database, tableName);
      }
    },
    [expandedTables, loadTableSchema],
  );

  const toggleMetaFolder = useCallback((metaKey: string) => {
    setExpandedMetaFolders((prev) => {
      const next = new Set(prev);
      if (next.has(metaKey)) next.delete(metaKey);
      else next.add(metaKey);
      return next;
    });
  }, []);

  const toggleCategoryFolder = useCallback((folderKey: string, currentOpen: boolean) => {
    setCategoryFolderOverrides((prev) => ({ ...prev, [folderKey]: !currentOpen }));
  }, []);

  const toggleDb = (connId: string, dbName: string, tablesLoaded?: boolean) => {
    const key = `${connId}:${dbName}`;
    const willExpand = !expandedDbs.has(key);
    setExpandedDbs((prev) => {
      const next = new Set(prev);
      if (willExpand) next.add(key);
      else next.delete(key);
      return next;
    });
    if (willExpand && tablesLoaded === false) {
      void onLoadDatabaseTables(connId, dbName);
    }
  };

  const openContextMenu = (e: React.MouseEvent, target: ContextTarget) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 204;
    const menuHeight = 380;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight);
    setCtxMenu({ x: Math.max(8, x), y: Math.max(8, y), target });
  };

  const menuItems: MenuItem[] = useMemo(() => {
    if (!ctxMenu) return [];
    const t = ctxMenu.target;

    if (t.kind === 'connection') {
      const { conn } = t;
      const isConnected = connectedIds.has(conn.id);
      const isExpanded = expandedConns.has(conn.id);
      const items: MenuItem[] = [];

      if (!isConnected) {
        items.push({
          label: '打开连接',
          icon: <Play size={13} />,
          onClick: () => onConnect(conn),
        });
      } else {
        items.push({
          label: isExpanded ? '收起对象树' : '展开对象树',
          icon: isExpanded ? <FolderMinus size={13} /> : <FolderOpen size={13} />,
          onClick: () => {
            onSelectConnection(conn.id);
            toggleConn(conn.id);
          },
        });
        if (
          conn.driver === 'mysql' ||
          conn.driver === 'postgres' ||
          conn.driver === 'mssql'
        ) {
          items.push({
            label: '新建数据库',
            icon: <Database size={13} />,
            onClick: () => onNewDatabase(conn),
          });
        }
        items.push({
          label: conn.driver === 'mongodb' ? '打开命令终端' : '新建查询 (SQL)',
          icon: <TerminalSquare size={13} />,
          onClick: () => onNewSqlForConn(conn),
        });
        if (conn.driver !== 'redis') {
          items.push({
            label: conn.driver === 'sqlite' ? '刷新对象树' : '刷新数据库列表',
            icon: <RefreshCw size={13} />,
            onClick: () => {
              invalidateSchemasByPrefix(`${conn.id}:`);
              onRefreshTree(conn.id);
            },
          });
        }
        items.push({
          label: '断开连接',
          icon: <Unplug size={13} />,
          onClick: () => onDisconnect(conn.id),
        });
      }

      items.push({
        label: '编辑连接',
        icon: <Edit3 size={13} />,
        title: '编辑连接配置',
        dividerBefore: true,
        onClick: () => onEditConnection(conn),
      });
      items.push({
        label: '删除连接',
        icon: <Trash2 size={13} />,
        danger: true,
        onClick: () => onDeleteConnection(conn),
      });
      return items;
    }

    if (t.kind === 'database') {
      const dbKey = `${t.conn.id}:${t.database}`;
      const isExpanded = expandedDbs.has(dbKey);
      const dbNode = trees[t.conn.id]?.databases.find((d) => d.name === t.database);
      if (t.conn.driver === 'mongodb') {
        return [
          {
            label: isExpanded ? '收起数据库' : '展开数据库',
            icon: isExpanded ? <FolderMinus size={13} /> : <FolderOpen size={13} />,
            onClick: () => toggleDb(t.conn.id, t.database, dbNode?.tablesLoaded),
          },
          {
            label: '新建集合',
            icon: <Plus size={13} />,
            onClick: () => onNewTable(t.conn, t.database),
          },
          {
            label: '命令终端',
            icon: <TerminalSquare size={13} />,
            onClick: () => onNewSqlForConn(t.conn, t.database),
          },
          {
            label: '刷新集合清单',
            icon: <RefreshCw size={13} />,
            dividerBefore: true,
            onClick: () => void onLoadDatabaseTables(t.conn.id, t.database, true),
          },
        ];
      }
      const items: MenuItem[] = [
        {
          label: isExpanded ? '收起数据库' : '展开数据库',
          icon: isExpanded ? <FolderMinus size={13} /> : <FolderOpen size={13} />,
          onClick: () => toggleDb(t.conn.id, t.database, dbNode?.tablesLoaded),
        },
        {
          label: '新建数据表',
          icon: <Plus size={13} />,
          onClick: () => onNewTable(t.conn, t.database),
        },
        {
          label: '新建查询 (SQL)',
          icon: <TerminalSquare size={13} />,
          onClick: () => onNewSqlForConn(t.conn, t.database),
        },
        ...(onOpenErDiagram
          ? [
              {
                label: '查看 ER 关系图',
                icon: <Network size={13} />,
                onClick: () => onOpenErDiagram(t.conn, t.database),
              },
            ]
          : []),
        ...(onOpenSchemaDiff
          ? [
              {
                label: '结构对比 (Schema Diff)',
                icon: <GitCompareArrows size={13} />,
                onClick: () => onOpenSchemaDiff(t.conn, t.database),
              },
            ]
          : []),
        ...(copiedTable && onPasteTable
          ? [
              {
                label: `粘贴表 (${copiedTable.tableName})`,
                icon: <ClipboardPaste size={13} />,
                dividerBefore: true,
                onClick: () => onPasteTable(t.conn, t.database),
              },
            ]
          : []),
        {
          label: '导入数据 (CSV / Excel / SQL)',
          icon: <Upload size={13} />,
          dividerBefore: !(copiedTable && onPasteTable),
          onClick: () => onImportData(t.conn, t.database),
        },
        {
          label: '导出数据 (CSV / Excel / JSON / SQL)',
          icon: <Download size={13} />,
          onClick: () => onExportData(t.conn, t.database),
        },
        {
          label: '刷新表清单',
          icon: <RefreshCw size={13} />,
          dividerBefore: true,
          onClick: () => {
            invalidateSchemasByPrefix(`${t.conn.id}:${t.database}:`);
            void onLoadDatabaseTables(t.conn.id, t.database, true);
          },
        },
      ];
      if (
        t.conn.driver === 'mysql' ||
        t.conn.driver === 'postgres' ||
        t.conn.driver === 'mssql'
      ) {
        items.push({
          label: '删除数据库',
          icon: <Trash2 size={13} />,
          danger: true,
          dividerBefore: true,
          onClick: () => onDropDatabase(t.conn, t.database),
        });
      }
      return items;
    }

    if (t.kind === 'folder') {
      const folderMeta: Record<
        DbObjectKind,
        { keySuffix: string; label: string; createLabel?: string }
      > = {
        table: { keySuffix: 'tables', label: '表', createLabel: '新建数据表' },
        view: { keySuffix: 'views', label: '视图' },
        procedure: { keySuffix: 'procedures', label: '存储过程', createLabel: '新建存储过程' },
        function: { keySuffix: 'functions', label: '函数', createLabel: '新建函数' },
        trigger: { keySuffix: 'triggers', label: '触发器', createLabel: '新建触发器' },
        event: { keySuffix: 'events', label: '事件', createLabel: '新建事件' },
      };
      const meta = folderMeta[t.folderKind];
      const isTables = t.folderKind === 'table';
      const folderKey = `${t.conn.id}:${t.database}:${meta.keySuffix}`;
      const isOpen = categoryFolderOverrides[folderKey] ?? isTables;
      if (t.conn.driver === 'mongodb') {
        return [
          {
            label: isOpen ? '收起集合列表' : '展开集合列表',
            icon: isOpen ? <FolderMinus size={13} /> : <FolderOpen size={13} />,
            onClick: () => toggleCategoryFolder(folderKey, isOpen),
          },
          {
            label: '新建集合',
            icon: <Plus size={13} />,
            onClick: () => onNewTable(t.conn, t.database),
          },
          {
            label: '命令终端',
            icon: <TerminalSquare size={13} />,
            onClick: () => onNewSqlForConn(t.conn, t.database),
          },
          {
            label: '刷新集合清单',
            icon: <RefreshCw size={13} />,
            dividerBefore: true,
            onClick: () => void onLoadDatabaseTables(t.conn.id, t.database, true),
          },
        ];
      }
      const items: MenuItem[] = [
        {
          label: isOpen ? `收起${meta.label}列表` : `展开${meta.label}列表`,
          icon: isOpen ? <FolderMinus size={13} /> : <FolderOpen size={13} />,
          onClick: () => toggleCategoryFolder(folderKey, isOpen),
        },
      ];
      if (isTables) {
        items.push({
          label: '新建数据表',
          icon: <Plus size={13} />,
          onClick: () => onNewTable(t.conn, t.database),
        });
        if (copiedTable && onPasteTable) {
          items.push({
            label: `粘贴表 (${copiedTable.tableName})`,
            icon: <ClipboardPaste size={13} />,
            onClick: () => onPasteTable(t.conn, t.database),
          });
        }
      } else if (
        (t.folderKind === 'procedure' ||
          t.folderKind === 'function' ||
          t.folderKind === 'trigger' ||
          t.folderKind === 'event') &&
        meta.createLabel
      ) {
        const createKind = t.folderKind;
        items.push({
          label: meta.createLabel,
          icon: <Plus size={13} />,
          onClick: () => onNewObject(t.conn, t.database, createKind),
        });
      }
      items.push({
        label: '新建查询 (SQL)',
        icon: <TerminalSquare size={13} />,
        onClick: () => onNewSqlForConn(t.conn, t.database),
      });
      if (isTables) {
        items.push({
          label: '导入数据 (CSV / SQL)',
          icon: <Upload size={13} />,
          dividerBefore: true,
          onClick: () => onImportData(t.conn, t.database),
        });
        items.push({
          label: '导出数据 (CSV / JSON / SQL)',
          icon: <Download size={13} />,
          onClick: () => onExportData(t.conn, t.database),
        });
      }
      items.push({
        label: '刷新对象清单',
        icon: <RefreshCw size={13} />,
        dividerBefore: true,
        onClick: () => {
          invalidateSchemasByPrefix(`${t.conn.id}:${t.database}:`);
          void onLoadDatabaseTables(t.conn.id, t.database, true);
        },
      });
      return items;
    }

    if (t.kind === 'script') {
      return [
        {
          label: '打开脚本',
          icon: <FileCode2 size={13} />,
          onClick: () => onOpenSavedScript(t.script),
        },
        {
          label: '重命名',
          icon: <Edit3 size={13} />,
          onClick: () => {
            setEditingScriptId(t.script.id);
            setEditingScriptName(t.script.name);
          },
        },
        {
          label: '删除脚本',
          icon: <Trash2 size={13} />,
          danger: true,
          dividerBefore: true,
          onClick: () => onDeleteSavedScript(t.script.id),
        },
      ];
    }

    if (t.conn.driver === 'mongodb') {
      return [
        {
          label: '浏览文档',
          icon: <Table2 size={13} />,
          onClick: () => onOpenTableData(t.conn, t.database, t.tableName),
        },
        {
          label: '命令终端',
          icon: <TerminalSquare size={13} />,
          onClick: () => onNewSqlForConn(t.conn, t.database),
        },
        {
          label: '删除集合',
          icon: <Trash2 size={13} />,
          danger: true,
          dividerBefore: true,
          onClick: () => onDropTable(t.conn, t.database, t.tableName, 'table'),
        },
      ];
    }

    if (
      t.tableKind === 'procedure' ||
      t.tableKind === 'function' ||
      t.tableKind === 'trigger' ||
      t.tableKind === 'event'
    ) {
      const objLabel =
        t.tableKind === 'procedure'
          ? '存储过程'
          : t.tableKind === 'function'
            ? '函数'
            : t.tableKind === 'trigger'
              ? '触发器'
              : '事件';
      const items: MenuItem[] = [
        {
          label: '查看 / 编辑定义 (DDL)',
          icon: <FileCode2 size={13} />,
          onClick: () =>
            onOpenObjectDefinition(t.conn, t.database, t.tableKind, t.tableName),
        },
      ];
      if (t.tableKind === 'procedure') {
        items.push({
          label: '调用存储过程 (CALL)',
          icon: <Play size={13} />,
          onClick: () => onCallProcedure(t.conn, t.database, t.tableName),
        });
      } else if (t.tableKind === 'function') {
        items.push({
          label: '调用函数 (SELECT)',
          icon: <Play size={13} />,
          onClick: () => onCallFunction(t.conn, t.database, t.tableName),
        });
      }
      items.push({
        label: '复制对象名称',
        icon: <ListTree size={13} />,
        onClick: () => {
          void copyTextToClipboard(t.tableName).then((ok) => {
            onNotify?.(ok ? `已复制 ${t.tableName}` : '复制失败，请检查剪贴板权限', !ok);
          });
        },
      });
      items.push({
        label: `删除${objLabel}`,
        icon: <Trash2 size={13} />,
        danger: true,
        dividerBefore: true,
        onClick: () =>
          onDropTable(t.conn, t.database, t.tableName, t.tableKind, t.extraComment),
      });
      return items;
    }

    return [
      {
        label: t.tableKind === 'view' ? '打开视图' : '打开数据表',
        icon: <Table2 size={13} />,
        onClick: () => onOpenTableData(t.conn, t.database, t.tableName),
      },
      {
        label: '设计表结构 / 查看 DDL',
        icon: <Wrench size={13} />,
        onClick: () => onOpenTableDesigner(t.conn, t.database, t.tableName),
      },
      {
        label: '刷新表结构 (列/索引)',
        icon: <RefreshCw size={13} />,
        onClick: () => {
          const tableKey = `${t.conn.id}:${t.database}:${t.tableName}`;
          setExpandedTables((prev) => {
            if (prev.has(tableKey)) return prev;
            const next = new Set(prev);
            next.add(tableKey);
            return next;
          });
          setExpandedMetaFolders((prev) => {
            const colsKey = `${tableKey}:cols`;
            if (prev.has(colsKey)) return prev;
            const next = new Set(prev);
            next.add(colsKey);
            return next;
          });
          void loadTableSchema(t.conn.id, t.database, t.tableName, true);
        },
      },
      ...(t.tableKind === 'table'
        ? [
            ...(onCopyTable
              ? [
                  {
                    label: '复制表',
                    icon: <Copy size={13} />,
                    onClick: () => {
                      const est =
                        trees[t.conn.id]?.databases
                          .find((d) => d.name === t.database)
                          ?.tables.find((x) => x.name === t.tableName)?.rowEstimate ?? null;
                      onCopyTable(t.conn, t.database, t.tableName, est);
                    },
                  },
                ]
              : []),
            ...(copiedTable && onPasteTable
              ? [
                  {
                    label: `粘贴表到此库 (${copiedTable.tableName})`,
                    icon: <ClipboardPaste size={13} />,
                    onClick: () => onPasteTable(t.conn, t.database),
                  },
                ]
              : []),
            {
              label: '重命名表',
              icon: <Edit3 size={13} />,
              onClick: () => onRenameTable(t.conn, t.database, t.tableName),
            },
          ]
        : []),
      {
        label: '新建查询 (SELECT)',
        icon: <TerminalSquare size={13} />,
        onClick: () =>
          onNewSqlForConn(
            t.conn,
            t.database,
            `SELECT *\nFROM ${t.tableName}\nLIMIT 100;`,
          ),
      },
      ...(t.tableKind === 'table'
        ? [
            {
              label: '导入数据到此表',
              icon: <Upload size={13} />,
              dividerBefore: true,
              onClick: () => onImportData(t.conn, t.database, t.tableName),
            },
            {
              label: '导出此表数据',
              icon: <Download size={13} />,
              onClick: () => onExportData(t.conn, t.database, t.tableName),
            },
          ]
        : [
            {
              label: '导出视图数据',
              icon: <Download size={13} />,
              dividerBefore: true,
              onClick: () => onExportData(t.conn, t.database, t.tableName),
            },
          ]),
      {
        label: t.tableKind === 'view' ? '删除视图' : '删除数据表',
        icon: <Trash2 size={13} />,
        danger: true,
        dividerBefore: true,
        onClick: () =>
          onDropTable(t.conn, t.database, t.tableName, t.tableKind, t.extraComment),
      },
    ];
  }, [
    ctxMenu,
    trees,
    connectedIds,
    expandedConns,
    expandedDbs,
    categoryFolderOverrides,
    invalidateSchemasByPrefix,
    loadTableSchema,
    toggleCategoryFolder,
    onConnect,
    onSelectConnection,
    onNewDatabase,
    onDropDatabase,
    onDropTable,
    onLoadDatabaseTables,
    onNewSqlForConn,
    onImportData,
    onExportData,
    onOpenSchemaDiff,
    onOpenErDiagram,
    onRefreshTree,
    onDisconnect,
    onEditConnection,
    onDeleteConnection,
    onNewTable,
    onOpenObjectDefinition,
    onCallProcedure,
    onCallFunction,
    onNewObject,
    onOpenTableData,
    onOpenTableDesigner,
    onRenameTable,
    copiedTable,
    onCopyTable,
    onPasteTable,
    onOpenSavedScript,
    onDeleteSavedScript,
    onNotify,
  ]);

  const hasFilter = filter.trim().length > 0;

  const filteredSavedScripts = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return savedScripts;
    return savedScripts.filter(
      (sc) =>
        sc.name.toLowerCase().includes(q) ||
        sc.sql.toLowerCase().includes(q) ||
        (sc.database ?? '').toLowerCase().includes(q),
    );
  }, [savedScripts, filter]);

  const renderTableOrViewNode = (
    conn: ConnectionConfig,
    dbName: string,
    tbl: TableObject,
  ) => {
    const isMongo = conn.driver === 'mongodb';
    const objKind: DbObjectKind =
      tbl.kind === 'view' ||
      tbl.kind === 'procedure' ||
      tbl.kind === 'function' ||
      tbl.kind === 'trigger' ||
      tbl.kind === 'event'
        ? tbl.kind
        : 'table';
    const isTableOrView = objKind === 'table' || objKind === 'view';
    const isActiveTable = Boolean(
      activeTab &&
        activeTab.connectionId === conn.id &&
        (activeTab.kind === 'data' ||
          activeTab.kind === 'mongo' ||
          (activeTab.kind === 'designer' && !activeTab.isNewTable)) &&
        activeTab.database === dbName &&
        activeTab.tableName === tbl.name,
    );
    const tableKey = `${conn.id}:${dbName}:${tbl.name}`;
    const isSelectedRow = selectedTreeTable === tableKey;
    const isTableExpanded = isTableOrView && expandedTables.has(tableKey);
    const isLoadingSchema = loadingTableKeys.has(tableKey);
    const schema = tableSchemas[tableKey];
    const schemaError = tableSchemaErrors[tableKey];
    const colsKey = `${tableKey}:cols`;
    const idxKey = `${tableKey}:idx`;
    const isColsExpanded = expandedMetaFolders.has(colsKey);
    const isIdxExpanded = expandedMetaFolders.has(idxKey);

    return (
      <div key={`${objKind}:${tbl.name}`} className="space-y-0.5">
        <div
          data-ferro-ctx-target="true"
          className={`tree-row flex items-center justify-between gap-1 px-1.5 py-1 rounded-lg border text-xs cursor-pointer transition select-none ${
            isActiveTable ? 'font-semibold' : ''
          }`}
          style={{
            color: isActiveTable
              ? 'var(--accent)'
              : isSelectedRow
                ? 'var(--text-primary)'
                : 'var(--text-secondary)',
            background: isActiveTable
              ? 'var(--accent-soft)'
              : isSelectedRow
                ? 'var(--surface-active)'
                : 'transparent',
            borderColor: isActiveTable
              ? 'var(--border-strong)'
              : isSelectedRow
                ? 'var(--border-color)'
                : 'transparent',
          }}
          title={
            isMongo
              ? `${tbl.name}（点击浏览集合文档）`
              : isTableOrView
                ? `${tbl.name}（单击选中，双击打开，展开可查看列与索引）`
                : `${tbl.name}${tbl.comment ? ` — ${tbl.comment}` : ''}（双击查看定义，右键更多操作）`
          }
          onClick={() => {
            setSelectedTreeTable(tableKey);
            if (!isMongo) {
              focusedNodeRef.current = {
                kind: 'table',
                conn,
                database: dbName,
                tableName: tbl.name,
                tableKind: objKind,
                rowEstimate: tbl.rowEstimate ?? null,
              };
            }
            if (isMongo) {
              onOpenTableData(conn, dbName, tbl.name);
            }
          }}
          onDoubleClick={() => {
            if (isTableOrView) {
              onOpenTableData(conn, dbName, tbl.name);
            } else {
              onOpenObjectDefinition(conn, dbName, objKind, tbl.name);
            }
          }}
          onContextMenu={(e) =>
            openContextMenu(e, {
              kind: 'table',
              conn,
              database: dbName,
              tableName: tbl.name,
              tableKind: objKind,
              extraComment: tbl.comment,
            })
          }
        >
          <div className="flex items-center gap-1 min-w-0">
            {!isMongo && isTableOrView && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleTableExpand(conn.id, dbName, tbl.name);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                className="p-0.5 -ml-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 shrink-0 cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
                title={isTableExpanded ? '收起列与索引' : '展开列与索引'}
              >
                {isLoadingSchema ? (
                  <RefreshCw
                    size={11}
                    className="animate-spin shrink-0"
                    style={{ color: 'var(--accent)' }}
                  />
                ) : isTableExpanded ? (
                  <ChevronDown size={12} className="shrink-0" />
                ) : (
                  <ChevronRight size={12} className="shrink-0" />
                )}
              </button>
            )}
            {objKind === 'view' ? (
              <Eye size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
            ) : objKind === 'procedure' ? (
              <Code2 size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
            ) : objKind === 'function' ? (
              <Braces size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
            ) : objKind === 'trigger' ? (
              <Zap size={12} className="shrink-0" style={{ color: 'var(--warning)' }} />
            ) : objKind === 'event' ? (
              <CalendarClock size={12} className="shrink-0" style={{ color: 'var(--success)' }} />
            ) : (
              <Table2
                size={12}
                className="shrink-0"
                style={{
                  color: isActiveTable ? 'var(--accent)' : 'var(--text-muted)',
                }}
              />
            )}
            <span className={`truncate ${isActiveTable ? 'font-semibold' : 'font-medium'}`}>
              {tbl.name}
            </span>
          </div>
          {tbl.rowEstimate !== null && tbl.rowEstimate !== undefined && (
            <span className="mono-num text-[11px] opacity-60 shrink-0">{tbl.rowEstimate}</span>
          )}
        </div>

        {isTableExpanded && (
          <div
            className="pl-2.5 ml-2.5 border-l space-y-0.5"
            style={{ borderColor: 'var(--border-color)' }}
          >
            {isLoadingSchema && !schema ? (
              <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                加载表结构...
              </div>
            ) : schemaError && !schema ? (
              <div
                className="px-2 py-1 text-[11px] flex items-center justify-between gap-2"
                style={{ color: 'var(--danger)' }}
              >
                <span className="truncate" title={schemaError}>
                  加载失败
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void loadTableSchema(conn.id, dbName, tbl.name, true);
                  }}
                  className="underline shrink-0 cursor-pointer"
                >
                  重试
                </button>
              </div>
            ) : schema ? (
              <>
                {/* 列 */}
                <div>
                  <div
                    className="tree-row flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer transition select-none"
                    style={{ color: 'var(--text-secondary)' }}
                    onClick={() => toggleMetaFolder(colsKey)}
                    title={isColsExpanded ? '收起列清单' : '展开列清单'}
                  >
                    {isColsExpanded ? (
                      <ChevronDown size={11} className="shrink-0 opacity-75" />
                    ) : (
                      <ChevronRight size={11} className="shrink-0 opacity-75" />
                    )}
                    <Columns3 size={11} className="shrink-0" style={{ color: 'var(--accent)' }} />
                    <span className="font-medium flex-1 truncate">列</span>
                    <span className="mono-num text-[10px] opacity-55 shrink-0">
                      {schema.columns.length}
                    </span>
                  </div>

                  {isColsExpanded && (
                    <div
                      className="pl-2.5 ml-2 border-l space-y-0.5 mt-0.5"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      {schema.columns.length === 0 ? (
                        <div
                          className="px-1.5 py-0.5 text-[10px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          暂无字段
                        </div>
                      ) : (
                        schema.columns.map((col) => {
                          const typeText = col.length
                            ? `${col.dataType}(${col.length})`
                            : col.dataType;
                          const tipParts = [
                            `${col.name} : ${typeText}`,
                            col.isPrimaryKey ? '主键 (PK)' : null,
                            col.nullable ? 'NULL' : 'NOT NULL',
                            col.defaultValue ? `DEFAULT ${col.defaultValue}` : null,
                            col.comment ? `备注: ${col.comment}` : null,
                            '单击复制字段名，双击打开表结构设计器',
                          ].filter(Boolean);
                          return (
                            <div
                              key={col.name}
                              className="tree-row flex items-center justify-between gap-1.5 px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer transition select-none"
                              style={{ color: 'var(--text-secondary)' }}
                              title={tipParts.join(' · ')}
                              onClick={() => {
                                void copyTextToClipboard(col.name).then((ok) => {
                                  if (ok) onNotify?.(`已复制字段名: ${col.name}`);
                                });
                              }}
                              onDoubleClick={() => onOpenTableDesigner(conn, dbName, tbl.name)}
                            >
                              <div className="flex items-center gap-1 min-w-0 flex-1">
                                {col.isPrimaryKey ? (
                                  <KeyRound
                                    size={10}
                                    className="shrink-0"
                                    style={{ color: '#f59e0b' }}
                                  />
                                ) : (
                                  <span
                                    className="w-1.5 h-1.5 rounded-full shrink-0 opacity-45"
                                    style={{ background: 'var(--text-muted)' }}
                                  />
                                )}
                                <span className="font-mono truncate">{col.name}</span>
                              </div>
                              <span className="font-mono text-[10px] opacity-55 truncate max-w-[78px] shrink-0">
                                {typeText}
                              </span>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                {/* 索引（视图不展示索引） */}
                {objKind === 'table' && (
                  <div>
                    <div
                      className="tree-row flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer transition select-none"
                      style={{ color: 'var(--text-secondary)' }}
                      onClick={() => toggleMetaFolder(idxKey)}
                      title={isIdxExpanded ? '收起索引清单' : '展开索引清单'}
                    >
                      {isIdxExpanded ? (
                        <ChevronDown size={11} className="shrink-0 opacity-75" />
                      ) : (
                        <ChevronRight size={11} className="shrink-0 opacity-75" />
                      )}
                      <ListTree
                        size={11}
                        className="shrink-0"
                        style={{ color: 'var(--text-muted)' }}
                      />
                      <span className="font-medium flex-1 truncate">索引</span>
                      <span className="mono-num text-[10px] opacity-55 shrink-0">
                        {schema.indexes.length}
                      </span>
                    </div>

                    {isIdxExpanded && (
                      <div
                        className="pl-2.5 ml-2 border-l space-y-0.5 mt-0.5"
                        style={{ borderColor: 'var(--border-color)' }}
                      >
                        {schema.indexes.length === 0 ? (
                          <div
                            className="px-1.5 py-0.5 text-[10px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            暂无索引
                          </div>
                        ) : (
                          schema.indexes.map((idx) => {
                            const isPrimaryIdx = idx.name.toUpperCase() === 'PRIMARY';
                            const colsText = idx.columns.join(', ');
                            const tip = `${idx.name} (${colsText}) · ${
                              isPrimaryIdx
                                ? 'PRIMARY'
                                : idx.isUnique
                                  ? 'UNIQUE'
                                  : 'INDEX'
                            }${idx.method ? ` · ${idx.method}` : ''}\n单击复制索引名，双击打开表结构设计器`;
                            return (
                              <div
                                key={idx.name}
                                className="tree-row flex items-center justify-between gap-1 px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer transition select-none"
                                style={{ color: 'var(--text-secondary)' }}
                                title={tip}
                                onClick={() => {
                                  void copyTextToClipboard(idx.name).then((ok) => {
                                    if (ok) onNotify?.(`已复制索引名: ${idx.name}`);
                                  });
                                }}
                                onDoubleClick={() => onOpenTableDesigner(conn, dbName, tbl.name)}
                              >
                                <div className="flex items-center gap-1 min-w-0 flex-1">
                                  <KeyRound
                                    size={10}
                                    className="shrink-0"
                                    style={{
                                      color: isPrimaryIdx
                                        ? '#f59e0b'
                                        : idx.isUnique
                                          ? 'var(--accent)'
                                          : 'var(--text-muted)',
                                    }}
                                  />
                                  <span className="font-mono truncate">{idx.name}</span>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  {(isPrimaryIdx || idx.isUnique) && (
                                    <span
                                      className="font-mono text-[9px] px-1 rounded font-bold"
                                      style={{
                                        background: isPrimaryIdx
                                          ? 'rgba(245, 158, 11, 0.16)'
                                          : 'var(--accent-soft)',
                                        color: isPrimaryIdx ? '#f59e0b' : 'var(--accent)',
                                      }}
                                    >
                                      {isPrimaryIdx ? 'PK' : 'UQ'}
                                    </span>
                                  )}
                                  {colsText && (
                                    <span className="font-mono text-[10px] opacity-55 truncate max-w-[60px]">
                                      ({colsText})
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : null}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      tabIndex={-1}
      className="island-card shrink-0 flex flex-col min-h-0 overflow-hidden outline-none"
      style={{ width: `${width}px` }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (document.querySelector('.fixed.inset-0.z-50')) return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        const mod = e.ctrlKey || e.metaKey;
        if (!mod || e.shiftKey || e.altKey) return;
        const key = e.key.toLowerCase();
        const node = focusedNodeRef.current;
        if (!node) return;
        if (key === 'c') {
          if (window.getSelection()?.toString()) return;
          if (
            node.kind === 'table' &&
            node.tableKind === 'table' &&
            node.tableName &&
            onCopyTable
          ) {
            e.preventDefault();
            onCopyTable(node.conn, node.database, node.tableName, node.rowEstimate ?? null);
          }
        } else if (key === 'v') {
          if (copiedTable && onPasteTable) {
            e.preventDefault();
            onPasteTable(node.conn, node.database);
          }
        }
      }}
    >
      <div className="p-3 border-b space-y-2.5" style={{ borderColor: 'var(--border-color)' }}>
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-xs font-bold tracking-wider uppercase truncate"
            style={{ color: 'var(--text-secondary)' }}
          >
            连接与对象树
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="mono-num text-xs" style={{ color: 'var(--text-muted)' }}>
              {connections.length} 连接
            </span>
          </div>
        </div>

        <div className="relative">
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜索连接、库、表、脚本..."
            className="input-ferro w-full pl-8"
          />
          <Search
            size={14}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--text-muted)' }}
          />
        </div>
      </div>

      <div
        className="flex-1 overflow-y-auto nice-scroll p-2.5 space-y-4"
        onScroll={() => ctxMenu && setCtxMenu(null)}
      >
        {grouped.length === 0 && filteredSavedScripts.length === 0 && (
          <div className="p-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            暂无匹配的连接、表或脚本
          </div>
        )}

        {grouped.map(([groupName, items]) => (
          <div key={groupName} className="space-y-1">
            <div
              className="px-2 text-xs font-bold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              {groupName}
            </div>

            {items.map((conn) => {
              const isConnected = connectedIds.has(conn.id);
              const isConnecting = connectingId === conn.id;
              const isRefreshingConn = refreshingConnIds.has(conn.id);
              const isActive = activeConnId === conn.id;
              const isExpanded = hasFilter ? isConnected : expandedConns.has(conn.id);
              const tree = trees[conn.id];
              const q = filter.trim().toLowerCase();
              const hasActiveTable = Boolean(
                activeTab &&
                  activeTab.connectionId === conn.id &&
                  (activeTab.kind === 'data' ||
                    (activeTab.kind === 'designer' && !activeTab.isNewTable)) &&
                  activeTab.tableName,
              );
              const hasActiveRedisDb = Boolean(
                activeTab &&
                  activeTab.connectionId === conn.id &&
                  (activeTab.kind === 'redis' || activeTab.kind === 'mongo'),
              );
              const hasActiveDbOverview = Boolean(
                activeTab && activeTab.connectionId === conn.id && activeTab.kind === 'db-overview',
              );
              const isActiveConnOverview = Boolean(
                activeTab &&
                  activeTab.connectionId === conn.id &&
                  activeTab.kind === 'conn-overview',
              );
              const showConnHighlight =
                isActiveConnOverview ||
                (isActive && !hasActiveDbOverview && !hasActiveTable && !hasActiveRedisDb);

              return (
                <div key={conn.id} className="space-y-1">
                  {/* Single-line clean connection row; chevron expands/collapses; row click connects or opens DB overview */}
                  <div
                    data-ferro-ctx-target="true"
                    className="rounded-xl px-2 py-2 border transition cursor-pointer flex items-center justify-between gap-1.5"
                    style={{
                      background: showConnHighlight ? 'var(--surface-active)' : 'transparent',
                      borderColor: showConnHighlight ? 'var(--border-strong)' : 'transparent',
                    }}
                    title={`${conn.name}（点击打开所有数据库概览，右键查看更多操作）`}
                    onClick={() => {
                      if (!isConnected) {
                        onConnect(conn);
                      } else {
                        onSelectConnection(conn.id);
                        onOpenConnectionOverview(conn);
                      }
                    }}
                    onContextMenu={(e) => openContextMenu(e, { kind: 'connection', conn })}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isConnected) toggleConn(conn.id);
                          else onConnect(conn);
                        }}
                        className="p-0.5 -ml-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 shrink-0 cursor-pointer"
                        style={{ color: 'var(--text-muted)' }}
                        title={isConnected && isExpanded ? '收起对象树' : '展开对象树'}
                      >
                        {isRefreshingConn ? (
                          <RefreshCw
                            size={13}
                            className="animate-spin shrink-0"
                            style={{ color: 'var(--accent)' }}
                          />
                        ) : isConnected && isExpanded ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )}
                      </button>
                      <span
                        className={`led-dot ${
                          isConnecting
                            ? 'led-warn'
                            : isConnected
                              ? 'led-ok'
                              : 'opacity-30 bg-current'
                        }`}
                      />
                      <DriverBadge driver={conn.driver} />
                      <span className="text-xs font-semibold truncate">{conn.name}</span>
                    </div>

                    {conn.env === 'prod' && (
                      <span
                        className="font-mono text-xs px-1 rounded font-bold shrink-0"
                        style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                      >
                        PROD
                      </span>
                    )}
                  </div>

                  {/* Child databases & tables (collapsed when connection is collapsed) */}
                  {isConnected && isExpanded && tree && conn.driver !== 'redis' && (
                    <div
                      className="pl-3 ml-3 border-l space-y-1"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      {tree.databases.map((db) => {
                        const dbKey = `${conn.id}:${db.name}`;
                        const isLoadingDb = loadingDbKeys.has(dbKey);
                        const dbMatches = db.name.toLowerCase().includes(q);
                        const connMatches = conn.name.toLowerCase().includes(q);
                        const matchingTables = hasFilter
                          ? db.tables.filter((t) => t.name.toLowerCase().includes(q))
                          : db.tables;
                        const isDbExpanded =
                          expandedDbs.has(dbKey) || (hasFilter && matchingTables.length > 0);
                        const tables =
                          hasFilter && !dbMatches && !connMatches ? matchingTables : db.tables;

                        if (hasFilter && !dbMatches && !connMatches && matchingTables.length === 0) {
                          return null;
                        }

                        const isActiveDbOverview = Boolean(
                          activeTab?.kind === 'db-overview' &&
                            activeTab.connectionId === conn.id &&
                            activeTab.database === db.name,
                        );
                        const activeOverviewFilter = isActiveDbOverview
                          ? (activeTab?.overviewKindFilter ?? 'all')
                          : null;
                        const groupedItems: Record<DbObjectKind, TableObject[]> = {
                          table: [],
                          view: [],
                          procedure: [],
                          function: [],
                          trigger: [],
                          event: [],
                        };
                        for (const item of tables) {
                          const k: DbObjectKind =
                            item.kind === 'view' ||
                            item.kind === 'procedure' ||
                            item.kind === 'function' ||
                            item.kind === 'trigger' ||
                            item.kind === 'event'
                              ? item.kind
                              : 'table';
                          groupedItems[k].push(item);
                        }

                        const folderConfig: Record<
                          DbObjectKind,
                          {
                            keySuffix: string;
                            label: string;
                            emptyText: string;
                            defaultOpen: boolean;
                          }
                        > = {
                          table: {
                            keySuffix: 'tables',
                            label: conn.driver === 'mongodb' ? '集合' : '表',
                            emptyText: conn.driver === 'mongodb' ? '暂无集合' : '暂无数据表',
                            defaultOpen: true,
                          },
                          view: {
                            keySuffix: 'views',
                            label: '视图',
                            emptyText: '暂无视图',
                            defaultOpen: false,
                          },
                          procedure: {
                            keySuffix: 'procedures',
                            label: '存储过程',
                            emptyText: '暂无存储过程',
                            defaultOpen: false,
                          },
                          function: {
                            keySuffix: 'functions',
                            label: '函数',
                            emptyText: '暂无函数',
                            defaultOpen: false,
                          },
                          trigger: {
                            keySuffix: 'triggers',
                            label: '触发器',
                            emptyText: '暂无触发器',
                            defaultOpen: false,
                          },
                          event: {
                            keySuffix: 'events',
                            label: '事件',
                            emptyText: '暂无事件',
                            defaultOpen: false,
                          },
                        };

                        const categoryFolders: Array<{
                          folderKind: DbObjectKind;
                          key: string;
                          label: string;
                          emptyText: string;
                          items: TableObject[];
                          isOpen: boolean;
                          isActiveFolder: boolean;
                        }> = getSupportedObjectCategories(conn.driver).map((folderKind) => {
                          const cfg = folderConfig[folderKind];
                          const items = groupedItems[folderKind];
                          const key = `${dbKey}:${cfg.keySuffix}`;
                          return {
                            folderKind,
                            key,
                            label: cfg.label,
                            emptyText: cfg.emptyText,
                            items,
                            isOpen:
                              hasFilter && items.length > 0
                                ? true
                                : (categoryFolderOverrides[key] ?? cfg.defaultOpen),
                            isActiveFolder: activeOverviewFilter === folderKind,
                          };
                        });

                        return (
                          <div key={db.name} className="space-y-0.5">
                            <div
                              data-ferro-ctx-target="true"
                              className={`tree-row flex items-center gap-1.5 px-1.5 py-1 rounded-lg border text-xs cursor-pointer transition ${
                                activeOverviewFilter === 'all' ? 'font-bold' : 'font-semibold'
                              }`}
                              style={{
                                color:
                                  activeOverviewFilter === 'all'
                                    ? 'var(--accent)'
                                    : 'var(--text-secondary)',
                                background:
                                  activeOverviewFilter === 'all'
                                    ? 'var(--accent-soft)'
                                    : 'transparent',
                                borderColor:
                                  activeOverviewFilter === 'all'
                                    ? 'var(--border-strong)'
                                    : 'transparent',
                              }}
                              title={`点击打开 ${db.name} 数据表概览`}
                              onClick={() => {
                                if (conn.driver !== 'mongodb' && conn.driver !== 'redis') {
                                  focusedNodeRef.current = {
                                    kind: 'database',
                                    conn,
                                    database: db.name,
                                  };
                                }
                                onOpenDatabaseOverview(conn, db.name, 'all');
                              }}
                              onContextMenu={(e) =>
                                openContextMenu(e, { kind: 'database', conn, database: db.name })
                              }
                            >
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleDb(conn.id, db.name, db.tablesLoaded);
                                }}
                                onDoubleClick={(e) => e.stopPropagation()}
                                className="p-0.5 -ml-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 shrink-0 cursor-pointer"
                                title={isDbExpanded ? '收起数据库对象' : '展开数据库对象'}
                              >
                                {isLoadingDb ? (
                                  <RefreshCw
                                    size={12}
                                    className="animate-spin shrink-0"
                                    style={{ color: 'var(--accent)' }}
                                  />
                                ) : isDbExpanded ? (
                                  <ChevronDown size={13} className="shrink-0" />
                                ) : (
                                  <ChevronRight size={13} className="shrink-0" />
                                )}
                              </button>
                              <Database size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
                              <span className="truncate flex-1">{db.name}</span>
                              {db.tablesLoaded !== false && db.tables.length > 0 && (
                                <span className="mono-num text-[11px] opacity-55 shrink-0">
                                  {db.tables.length}
                                </span>
                              )}
                            </div>

                            {isDbExpanded && (
                              <div className="pl-2.5 space-y-0.5">
                                {isLoadingDb && tables.length === 0 ? (
                                  <div
                                    className="px-2 py-1 text-[11px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    加载表清单...
                                  </div>
                                ) : (
                                  categoryFolders.map((folder) => {
                                    if (
                                      hasFilter &&
                                      !dbMatches &&
                                      !connMatches &&
                                      folder.items.length === 0
                                    ) {
                                      return null;
                                    }
                                    return (
                                      <div key={folder.key} className="space-y-0.5">
                                        <div
                                          data-ferro-ctx-target="true"
                                          className={`tree-row flex items-center gap-1 px-1.5 py-0.5 rounded-lg border text-xs cursor-pointer transition select-none ${
                                            folder.isActiveFolder ? 'font-semibold' : 'font-medium'
                                          }`}
                                          style={{
                                            color: folder.isActiveFolder
                                              ? 'var(--accent)'
                                              : 'var(--text-secondary)',
                                            background: folder.isActiveFolder
                                              ? 'var(--accent-soft)'
                                              : 'transparent',
                                            borderColor: folder.isActiveFolder
                                              ? 'var(--border-strong)'
                                              : 'transparent',
                                          }}
                                          title={`点击查看 ${db.name} 的全部${folder.label}`}
                                          onClick={() => {
                                            if (conn.driver !== 'mongodb' && conn.driver !== 'redis') {
                                              focusedNodeRef.current = {
                                                kind: 'folder',
                                                conn,
                                                database: db.name,
                                              };
                                            }
                                            onOpenDatabaseOverview(
                                              conn,
                                              db.name,
                                              folder.folderKind,
                                            );
                                          }}
                                          onContextMenu={(e) =>
                                            openContextMenu(e, {
                                              kind: 'folder',
                                              conn,
                                              database: db.name,
                                              folderKind: folder.folderKind,
                                            })
                                          }
                                        >
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              toggleCategoryFolder(folder.key, folder.isOpen);
                                            }}
                                            onDoubleClick={(e) => e.stopPropagation()}
                                            className="p-0.5 -ml-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 shrink-0 cursor-pointer"
                                            title={
                                              folder.isOpen
                                                ? `收起${folder.label}`
                                                : `展开${folder.label}`
                                            }
                                          >
                                            {folder.isOpen ? (
                                              <ChevronDown size={12} className="shrink-0" />
                                            ) : (
                                              <ChevronRight size={12} className="shrink-0" />
                                            )}
                                          </button>
                                          {folder.folderKind === 'view' ? (
                                            <Eye
                                              size={12}
                                              className="shrink-0"
                                              style={{ color: 'var(--accent)' }}
                                            />
                                          ) : folder.folderKind === 'procedure' ? (
                                            <Code2
                                              size={12}
                                              className="shrink-0"
                                              style={{ color: 'var(--accent)' }}
                                            />
                                          ) : folder.folderKind === 'function' ? (
                                            <Braces
                                              size={12}
                                              className="shrink-0"
                                              style={{ color: 'var(--accent)' }}
                                            />
                                          ) : folder.folderKind === 'trigger' ? (
                                            <Zap
                                              size={12}
                                              className="shrink-0"
                                              style={{ color: 'var(--warning)' }}
                                            />
                                          ) : folder.folderKind === 'event' ? (
                                            <CalendarClock
                                              size={12}
                                              className="shrink-0"
                                              style={{ color: 'var(--success)' }}
                                            />
                                          ) : (
                                            <Table2
                                              size={12}
                                              className="shrink-0"
                                              style={{
                                                color: folder.isActiveFolder
                                                  ? 'var(--accent)'
                                                  : 'var(--text-muted)',
                                              }}
                                            />
                                          )}
                                          <span className="truncate flex-1">{folder.label}</span>
                                          {db.tablesLoaded !== false && (
                                            <span className="mono-num text-[11px] opacity-55 shrink-0">
                                              {folder.items.length}
                                            </span>
                                          )}
                                        </div>

                                        {folder.isOpen && (
                                          <div
                                            className="pl-2 ml-2.5 border-l space-y-0.5"
                                            style={{ borderColor: 'var(--border-color)' }}
                                          >
                                            {folder.items.length === 0 &&
                                            db.tablesLoaded !== false ? (
                                              <div
                                                className="px-2 py-0.5 text-[11px]"
                                                style={{ color: 'var(--text-muted)' }}
                                              >
                                                {folder.emptyText}
                                              </div>
                                            ) : (
                                              folder.items.map((tbl) =>
                                                renderTableOrViewNode(conn, db.name, tbl),
                                              )
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {isConnected && isExpanded && conn.driver === 'redis' && (
                    <div
                      className="pl-3 ml-3 border-l space-y-0.5"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      {(tree?.databases?.length
                        ? tree.databases.map((d) => d.name)
                        : [`db${conn.database?.replace(/^db/i, '') || '0'}`]
                      )
                        .filter(
                          (dbName) =>
                            !hasFilter ||
                            dbName.toLowerCase().includes(q) ||
                            conn.name.toLowerCase().includes(q),
                        )
                        .map((dbName) => {
                          const isActiveRedisDb = Boolean(
                            activeTab?.kind === 'redis' &&
                              activeTab.connectionId === conn.id &&
                              (activeTab.database ?? 'db0') === dbName,
                          );
                          return (
                            <div
                              key={dbName}
                              className={`tree-row flex items-center gap-1.5 px-2 py-1 rounded-lg border text-xs cursor-pointer transition ${
                                isActiveRedisDb ? 'font-semibold' : 'font-medium'
                              }`}
                              style={{
                                color: isActiveRedisDb
                                  ? 'var(--accent)'
                                  : 'var(--text-secondary)',
                                background: isActiveRedisDb
                                  ? 'var(--accent-soft)'
                                  : 'transparent',
                                borderColor: isActiveRedisDb
                                  ? 'var(--border-strong)'
                                  : 'transparent',
                              }}
                              onClick={() => onOpenRedisDb(conn, dbName)}
                              title={`打开 Redis ${dbName}`}
                            >
                              <Database
                                size={12}
                                className="shrink-0"
                                style={{ color: 'var(--accent)' }}
                              />
                              <span className="truncate flex-1">{dbName}</span>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}

        {/* Saved SQL Scripts Section */}
        {(savedScripts.length > 0 || hasFilter) && (
          <div className="space-y-1 pt-2 border-t" style={{ borderColor: 'var(--border-color)' }}>
            <button
              type="button"
              onClick={() => setScriptsExpanded((v) => !v)}
              className="w-full px-2 py-1 flex items-center justify-between text-xs font-bold uppercase tracking-wider cursor-pointer hover:opacity-85"
              style={{ color: 'var(--text-muted)' }}
            >
              <span className="flex items-center gap-1">
                {scriptsExpanded || hasFilter ? (
                  <ChevronDown size={13} />
                ) : (
                  <ChevronRight size={13} />
                )}
                <span>已保存脚本</span>
              </span>
              <span className="mono-num font-normal">
                {hasFilter
                  ? `${filteredSavedScripts.length}/${savedScripts.length}`
                  : savedScripts.length}
              </span>
            </button>

            {(scriptsExpanded || hasFilter) && (
              <div className="space-y-0.5">
                {filteredSavedScripts.length === 0 ? (
                  <div className="px-3 py-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    未找到匹配的脚本
                  </div>
                ) : (
                  filteredSavedScripts.map((script) => {
                    const isActiveScript =
                      activeTab?.kind === 'sql' && activeTab.scriptId === script.id;
                    const isRenaming = editingScriptId === script.id;
                    const metaLabel = script.database
                      ? `${script.driver.toUpperCase()} · ${script.database}`
                      : script.driver.toUpperCase();
                    return (
                      <div
                        key={script.id}
                        data-ferro-ctx-target="true"
                        onClick={() => {
                          if (!isRenaming) onOpenSavedScript(script);
                        }}
                        onContextMenu={(e) =>
                          openContextMenu(e, { kind: 'script', script })
                        }
                        title={`${script.name}（${metaLabel}，右键重命名或删除）\n${script.sql.slice(0, 120)}`}
                        className="rounded-lg px-2 py-1.5 border transition cursor-pointer flex items-center justify-between gap-2 text-xs"
                        style={{
                          background: isActiveScript ? 'var(--accent-soft)' : 'transparent',
                          borderColor: isActiveScript ? 'var(--border-strong)' : 'transparent',
                          color: isActiveScript ? 'var(--accent)' : 'var(--text-primary)',
                        }}
                      >
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <FileCode2
                            size={13}
                            className="shrink-0"
                            style={{
                              color: isActiveScript ? 'var(--accent)' : 'var(--text-secondary)',
                            }}
                          />
                          {isRenaming ? (
                            <input
                              autoFocus
                              type="text"
                              value={editingScriptName}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setEditingScriptName(e.target.value)}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Enter') {
                                  const nextName = editingScriptName.trim();
                                  if (nextName) onRenameSavedScript(script.id, nextName);
                                  setEditingScriptId(null);
                                } else if (e.key === 'Escape') {
                                  setEditingScriptId(null);
                                }
                              }}
                              onBlur={() => {
                                const nextName = editingScriptName.trim();
                                if (nextName && nextName !== script.name) {
                                  onRenameSavedScript(script.id, nextName);
                                }
                                setEditingScriptId(null);
                              }}
                              className="input-ferro py-0.5 px-1.5 text-xs flex-1 min-w-0"
                            />
                          ) : (
                            <span className="truncate font-medium">{script.name}</span>
                          )}
                        </div>
                        {!isRenaming && (
                          <span
                            className="font-mono text-[10px] px-1 rounded shrink-0"
                            style={{
                              background: 'var(--surface-hover)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            {script.driver.toUpperCase()}
                          </span>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div
        className="h-[46px] px-3 shrink-0 border-t flex items-center justify-between text-xs"
        style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
      >
        <span className="flex items-center gap-1.5">
          <span className="led-dot led-ok" />
          <span>Rust 7 引擎内核</span>
        </span>
        <span className="mono-num">AES-256-GCM</span>
      </div>

      {/* Right-Click Context Menu Portal (inside .ferro-shell so theme CSS vars apply) */}
      {ctxMenu &&
        createPortal(
          <div
            className="fixed z-50 w-48 rounded-xl border p-1.5 shadow-2xl text-xs space-y-0.5"
            style={{
              left: ctxMenu.x,
              top: ctxMenu.y,
              background: 'var(--surface-elevated)',
              color: 'var(--text-primary)',
              borderColor: 'var(--border-strong)',
              boxShadow: '0 18px 40px -10px rgba(0, 0, 0, 0.55), var(--island-shadow)',
              backdropFilter: 'blur(20px)',
              WebkitBackdropFilter: 'blur(20px)',
            }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            {menuItems.map((item, idx) => (
              <React.Fragment key={idx}>
                {item.dividerBefore && (
                  <div
                    className="my-1 border-t"
                    style={{ borderColor: 'var(--border-color)' }}
                  />
                )}
                <button
                  type="button"
                  disabled={item.disabled}
                  title={item.title}
                  onClick={() => {
                    if (item.disabled) return;
                    setCtxMenu(null);
                    item.onClick();
                  }}
                  className="w-full text-left px-2.5 py-1.5 rounded-lg flex items-center gap-2 cursor-pointer transition font-medium disabled:opacity-45 disabled:cursor-not-allowed"
                  style={{
                    color: item.danger ? 'var(--danger)' : 'var(--text-primary)',
                    background: 'transparent',
                  }}
                  onMouseEnter={(e) => {
                    if (item.disabled) return;
                    e.currentTarget.style.background = item.danger
                      ? 'var(--danger-soft)'
                      : 'var(--surface-hover)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent';
                  }}
                >
                  <span style={{ color: item.danger ? 'var(--danger)' : 'var(--text-secondary)' }}>
                    {item.icon}
                  </span>
                  <span>{item.label}</span>
                </button>
              </React.Fragment>
            ))}
          </div>,
          document.querySelector('.ferro-shell') ?? document.body,
        )}
    </aside>
  );
};
