import React, { useEffect, useState } from 'react';
import { FilePlus2, FolderOpen, ShieldCheck, X } from 'lucide-react';
import { api } from '../api/tauri';
import { FerroSelect } from './FerroSelect';
import type {
  ConnectionConfig,
  ConnectionInput,
  DbDriver,
  EnvKind,
  SshConfig,
  TestConnectionResult,
} from '../types/ferro';

interface ConnectionModalProps {
  open: boolean;
  editingConn: ConnectionConfig | null;
  onClose: () => void;
  onSaved: (saved: ConnectionConfig) => void;
}

const DEFAULT_PORTS: Record<DbDriver, number> = {
  mysql: 3306,
  postgres: 5432,
  sqlite: 0,
  redis: 6379,
  mssql: 1433,
  oracle: 1521,
  mongodb: 27017,
};

export const ConnectionModal: React.FC<ConnectionModalProps> = ({
  open,
  editingConn,
  onClose,
  onSaved,
}) => {
  const [subTab, setSubTab] = useState<'general' | 'ssh' | 'ssl'>('general');
  const [driver, setDriver] = useState<DbDriver>('mysql');
  const [name, setName] = useState('');
  const [group, setGroup] = useState('本地开发');
  const [env, setEnv] = useState<EnvKind>('dev');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState('3306');
  const [database, setDatabase] = useState('');
  const [username, setUsername] = useState('root');
  const [password, setPassword] = useState('');
  const [filePath, setFilePath] = useState('');
  const [useTls, setUseTls] = useState(false);

  const [sshEnabled, setSshEnabled] = useState(false);
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [sshUser, setSshUser] = useState('root');
  const [sshAuthType, setSshAuthType] = useState<'password' | 'key'>('password');
  const [sshPassword, setSshPassword] = useState('');
  const [sshKeyPath, setSshKeyPath] = useState('');
  const [sshPassphrase, setSshPassphrase] = useState('');

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTestResult(null);
    setSubTab('general');
    if (editingConn) {
      setDriver(editingConn.driver);
      setName(editingConn.name);
      setGroup(editingConn.group);
      setEnv(editingConn.env);
      setHost(editingConn.host ?? '127.0.0.1');
      setPort(String(editingConn.port ?? DEFAULT_PORTS[editingConn.driver]));
      setDatabase(editingConn.database ?? '');
      setUsername(editingConn.username ?? '');
      setPassword(editingConn.password ?? '');
      setFilePath(editingConn.filePath ?? '');
      setUseTls(editingConn.useTls);
      const ssh = editingConn.ssh;
      setSshEnabled(Boolean(ssh?.enabled));
      setSshHost(ssh?.host ?? '');
      setSshPort(String(ssh?.port ?? 22));
      setSshUser(ssh?.username ?? 'root');
      setSshAuthType(ssh?.authType ?? 'password');
      setSshPassword(ssh?.password ?? '');
      setSshKeyPath(ssh?.privateKeyPath ?? '');
      setSshPassphrase(ssh?.passphrase ?? '');
    } else {
      setDriver('mysql');
      setName('');
      setGroup('本地开发');
      setEnv('dev');
      setHost('127.0.0.1');
      setPort('3306');
      setDatabase('');
      setUsername('root');
      setPassword('');
      setFilePath('');
      setUseTls(false);
      setSshEnabled(false);
      setSshHost('');
      setSshPort('22');
      setSshUser('root');
      setSshAuthType('password');
      setSshPassword('');
      setSshKeyPath('');
      setSshPassphrase('');
    }
  }, [open, editingConn]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving && !testing) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, saving, testing, onClose]);

  if (!open) return null;

  const handleEngineSelect = (nextDriver: DbDriver) => {
    setDriver(nextDriver);
    if (!editingConn) {
      setPort(String(DEFAULT_PORTS[nextDriver]));
      setUsername(
        nextDriver === 'postgres'
          ? 'postgres'
          : nextDriver === 'mssql'
            ? 'sa'
            : nextDriver === 'mysql'
              ? 'root'
              : nextDriver === 'oracle'
                ? 'SYSTEM'
                : '',
      );
    }
  };

  const buildInput = (): ConnectionInput => {
    const ssh: SshConfig | null = sshEnabled
      ? {
          enabled: true,
          host: sshHost.trim(),
          port: Number(sshPort) || 22,
          username: sshUser.trim(),
          authType: sshAuthType,
          password: sshAuthType === 'password' ? sshPassword : null,
          privateKeyPath: sshAuthType === 'key' ? sshKeyPath.trim() : null,
          passphrase: sshAuthType === 'key' && sshPassphrase ? sshPassphrase : null,
        }
      : null;

    return {
      id: editingConn?.id ?? null,
      name:
        name.trim() ||
        (driver === 'sqlite' ? filePath.split(/[\\/]/).pop() || 'SQLite' : `${driver}_${host}`),
      group: group.trim() || '默认分组',
      driver,
      env,
      host: driver === 'sqlite' ? null : host.trim(),
      port: driver === 'sqlite' ? null : Number(port) || DEFAULT_PORTS[driver],
      database: database.trim() || null,
      username: driver === 'sqlite' ? null : username.trim() || null,
      password: driver === 'sqlite' ? null : password || null,
      filePath: driver === 'sqlite' ? filePath.trim() : null,
      useTls,
      ssh,
    };
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testConnection(buildInput());
      setTestResult(res);
    } catch (err) {
      setTestResult({
        success: false,
        latencyMs: 0,
        serverVersion: '',
        message: String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const saved = await api.saveConnection(buildInput());
      onSaved(saved);
      onClose();
    } catch (err) {
      setTestResult({
        success: false,
        latencyMs: 0,
        serverVersion: '',
        message: `保存失败: ${String(err)}`,
      });
    } finally {
      setSaving(false);
    }
  };

  const engines: { id: DbDriver; label: string; portHint: string }[] = [
    { id: 'mysql', label: 'MySQL', portHint: ':3306' },
    { id: 'postgres', label: 'PostgreSQL', portHint: ':5432' },
    { id: 'sqlite', label: 'SQLite', portHint: '本地文件' },
    { id: 'redis', label: 'Redis', portHint: ':6379' },
    { id: 'mssql', label: 'SQL Server', portHint: ':1433' },
    { id: 'oracle', label: 'Oracle', portHint: ':1521' },
    { id: 'mongodb', label: 'MongoDB', portHint: ':27017' },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(5, 8, 16, 0.58)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="island-card w-full max-w-2xl overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div>
            <h2 className="text-sm font-bold">
              {editingConn ? '编辑数据库连接' : '新建数据库连接'}
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
              所有数据库与 SSH 密码均使用 AES-256-GCM 加密持久化在本地
            </p>
          </div>
          <button type="button" onClick={onClose} className="btn-ferro">
            <X size={14} />
            <span>关闭</span>
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[78vh] overflow-y-auto nice-scroll">
          {/* 7 Database Engines */}
          <div>
            <div className="text-xs font-semibold mb-2" style={{ color: 'var(--text-secondary)' }}>
              数据库引擎
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {engines.map((eng) => {
                const active = eng.id === driver;
                return (
                  <button
                    key={eng.id}
                    type="button"
                    onClick={() => handleEngineSelect(eng.id)}
                    className="p-2.5 rounded-xl border text-left cursor-pointer transition"
                    style={{
                      borderColor: active ? 'var(--accent)' : 'var(--border-color)',
                      background: active ? 'var(--accent-soft)' : 'var(--surface-bg)',
                    }}
                  >
                    <div className="font-mono text-xs font-bold">{eng.label}</div>
                    <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      {eng.portHint}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Sub-tabs */}
          <div className="flex items-center gap-4 border-b text-xs" style={{ borderColor: 'var(--border-color)' }}>
            {(
              [
                ['general', '常规设置'],
                ['ssh', 'SSH 隧道'],
                ['ssl', 'TLS 与环境安全'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSubTab(id)}
                className="py-2 font-semibold border-b-2 cursor-pointer"
                style={{
                  borderColor: subTab === id ? 'var(--accent)' : 'transparent',
                  color: subTab === id ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {subTab === 'general' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span style={{ color: 'var(--text-secondary)' }}>连接名称</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如：生产订单从库"
                  className="input-ferro w-full"
                />
              </label>

              <label className="space-y-1">
                <span style={{ color: 'var(--text-secondary)' }}>分组名称</span>
                <input
                  type="text"
                  value={group}
                  onChange={(e) => setGroup(e.target.value)}
                  placeholder="本地开发 / 生产环境"
                  className="input-ferro w-full"
                />
              </label>

              {driver === 'sqlite' ? (
                <div className="sm:col-span-2 space-y-1.5">
                  <span style={{ color: 'var(--text-secondary)' }}>SQLite 文件路径</span>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={filePath}
                      onChange={(e) => setFilePath(e.target.value)}
                      placeholder="C:\data\app.db"
                      className="input-ferro flex-1 min-w-[200px] font-mono"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const chosen = await api.pickOpenFile('打开已有 SQLite 数据库文件', [
                          { name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] },
                        ]);
                        if (chosen) {
                          setFilePath(chosen);
                          setTestResult(null);
                        }
                      }}
                      className="btn-ferro"
                    >
                      <FolderOpen size={13} />
                      <span>打开已有文件</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const chosen = await api.pickSaveFile(
                          '新建 SQLite 数据库文件',
                          'new_database.db',
                          [{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }],
                        );
                        if (!chosen) return;
                        try {
                          await api.createSqliteDatabase(chosen);
                          setFilePath(chosen);
                          setTestResult({
                            success: true,
                            latencyMs: 0,
                            serverVersion: 'SQLite',
                            message: `已创建 SQLite 数据库: ${chosen}`,
                          });
                        } catch (err) {
                          setTestResult({
                            success: false,
                            latencyMs: 0,
                            serverVersion: '',
                            message: `创建失败: ${String(err)}`,
                          });
                        }
                      }}
                      className="btn-ferro"
                    >
                      <FilePlus2 size={13} />
                      <span>新建数据库</span>
                    </button>
                  </div>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    仅打开已有 SQLite 文件（路径不存在时直接报错，不会误建空库）；如需新库请点击「新建数据库」。
                  </p>
                </div>
              ) : (
                <>
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-secondary)' }}>主机地址</span>
                    <input
                      type="text"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                      placeholder={driver === 'mongodb' ? '127.0.0.1 或 mongodb://...' : ''}
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-secondary)' }}>端口</span>
                    <input
                      type="text"
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {driver === 'redis'
                        ? '库编号 (0-15)'
                        : driver === 'oracle'
                          ? '服务名 / SID'
                          : driver === 'mongodb'
                            ? '认证 / 默认库'
                            : '默认数据库'}
                    </span>
                    <input
                      type="text"
                      value={database}
                      onChange={(e) => setDatabase(e.target.value)}
                      placeholder={
                        driver === 'redis'
                          ? '0'
                          : driver === 'oracle'
                            ? '如 ORCLPDB1 或 sid:ORCL'
                            : driver === 'mongodb'
                              ? '可选（默认 admin）'
                              : '可选'
                      }
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-secondary)' }}>用户名</span>
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder={
                        driver === 'redis'
                          ? '默认可留空'
                          : driver === 'mongodb'
                            ? '可选（无鉴权留空）'
                            : ''
                      }
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                  <label className="space-y-1 sm:col-span-2">
                    <span style={{ color: 'var(--text-secondary)' }}>密码</span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                </>
              )}
            </div>
          )}

          {subTab === 'ssh' && (
            <div className="space-y-3 text-xs">
              <label className="inline-flex items-center gap-2 cursor-pointer font-semibold">
                <input
                  type="checkbox"
                  checked={sshEnabled}
                  onChange={(e) => setSshEnabled(e.target.checked)}
                />
                <span>启用内置 Rust SSH 隧道端口转发</span>
              </label>

              {sshEnabled && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-secondary)' }}>SSH 跳板机 Host</span>
                    <input
                      type="text"
                      value={sshHost}
                      onChange={(e) => setSshHost(e.target.value)}
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-secondary)' }}>SSH 端口</span>
                    <input
                      type="text"
                      value={sshPort}
                      onChange={(e) => setSshPort(e.target.value)}
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-secondary)' }}>SSH 用户名</span>
                    <input
                      type="text"
                      value={sshUser}
                      onChange={(e) => setSshUser(e.target.value)}
                      className="input-ferro w-full font-mono"
                    />
                  </label>
                  <div className="space-y-1">
                    <span className="block" style={{ color: 'var(--text-secondary)' }}>
                      认证方式
                    </span>
                    <FerroSelect
                      value={sshAuthType}
                      options={[
                        { value: 'password', label: '密码认证' },
                        { value: 'key', label: '私钥文件 (Ed25519 / RSA)' },
                      ]}
                      onChange={(val) => setSshAuthType(val as 'password' | 'key')}
                      className="w-full"
                    />
                  </div>

                  {sshAuthType === 'password' ? (
                    <label className="space-y-1 sm:col-span-2">
                      <span style={{ color: 'var(--text-secondary)' }}>SSH 密码</span>
                      <input
                        type="password"
                        value={sshPassword}
                        onChange={(e) => setSshPassword(e.target.value)}
                        className="input-ferro w-full font-mono"
                      />
                    </label>
                  ) : (
                    <>
                      <div className="space-y-1 sm:col-span-2">
                        <span style={{ color: 'var(--text-secondary)' }}>私钥路径</span>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={sshKeyPath}
                            onChange={(e) => setSshKeyPath(e.target.value)}
                            className="input-ferro flex-1 font-mono"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              const p = await api.pickOpenFile('选择 SSH 私钥文件');
                              if (p) setSshKeyPath(p);
                            }}
                            className="btn-ferro"
                          >
                            浏览
                          </button>
                        </div>
                      </div>
                      <label className="space-y-1 sm:col-span-2">
                        <span style={{ color: 'var(--text-secondary)' }}>私钥口令 (Passphrase, 可留空)</span>
                        <input
                          type="password"
                          value={sshPassphrase}
                          onChange={(e) => setSshPassphrase(e.target.value)}
                          className="input-ferro w-full font-mono"
                        />
                      </label>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {subTab === 'ssl' && (
            <div className="space-y-4 text-xs">
              <div className="space-y-2">
                <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  环境标识（影响深海流光警示色及 PROD 二次确认保护）
                </div>
                <div className="flex items-center gap-2">
                  {(
                    [
                      ['dev', '开发 (DEV)'],
                      ['staging', '测试 (STAGING)'],
                      ['prod', '生产 (PROD · 强制二次确认)'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setEnv(val)}
                      className={`btn-ferro ${env === val ? 'btn-ferro-accent' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={useTls}
                  onChange={(e) => setUseTls(e.target.checked)}
                />
                <ShieldCheck size={14} style={{ color: 'var(--success)' }} />
                <span>强制使用 TLS / SSL 加密通道连接数据库</span>
              </label>
            </div>
          )}

          {/* Footer + Test Status */}
          <div
            className="pt-3 border-t flex flex-wrap items-center justify-between gap-2"
            style={{ borderColor: 'var(--border-color)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <button type="button" disabled={testing} onClick={handleTest} className="btn-ferro">
                {testing ? '测试握手中...' : '测试连接'}
              </button>
              {testResult && (
                <span
                  className="text-xs font-mono truncate max-w-[320px]"
                  style={{ color: testResult.success ? 'var(--success)' : 'var(--danger)' }}
                  title={testResult.message}
                >
                  {testResult.message}
                </span>
              )}
            </div>

            <button
              type="button"
              disabled={saving}
              onClick={handleSave}
              className="btn-ferro btn-ferro-accent"
            >
              {saving ? '保存中...' : '保存连接'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
