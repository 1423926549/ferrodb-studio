# FerroDB Studio

> **轻量、高性能、原生的多引擎桌面数据库管理工具**  
> 基于 **Rust + Tauri 2 + React 19 + CodeMirror 6** 构建，兼顾原生异步执行性能与低内存占用，融合「深海流光玻璃（深色）」与「悬浮岛屿空间（浅色）」双模主题。

**[下载最新版 (GitHub Releases)](https://github.com/1423926549/ferrodb-studio/releases)** · **[查看更新日志](./RELEASE_NOTES.md)**

---

## 支持的数据库引擎

| 数据库 | 核心支持能力 |
| :--- | :--- |
| **SQLite** | 本地文件新建 / 打开、事务隔离、表浏览、表设计、SQL 执行与导入导出 |
| **MySQL / MariaDB** | 异步连接池、大表行数估算分页、表结构与注释管理、服务端 `KILL QUERY` 真取消、导入导出 |
| **PostgreSQL** | 多 Schema（含非 `public`）浏览与导出、`NUMERIC` 任意精度 / 数组解码、Dollar-Quote 分句、`pg_cancel_backend` 真取消 |
| **SQL Server (MSSQL)** | `schema.table` 识别、字段 `MS_Description` 注释与索引读取、表设计 DDL、导入导出 |
| **Redis** | `SCAN` 游标分页与模式过滤、STRING / HASH / LIST / SET / ZSET 结构化编辑、TTL 管理与 RESP3 命令终端 |

---

## 核心特性

### 1. 安全连接与生产库防护
- **本地加密凭证**：内置 `aes-gcm` 加密存储数据库密码与 SSH 密钥密码。
- **原生 SSH 隧道**：基于 `russh` 实现异步端口转发，支持密码及私钥认证，无需额外配置外部工具。
- **生产环境护栏**：标记为 `PROD` 的连接自动启用顶部警示光带，修改数据或执行写操作前触发二次确认。

### 2. 数据浏览与表结构设计
- **高效数据网格**：服务端分页、排序、`WHERE` 条件过滤、拖拽调整列宽、双击单元格原地编辑、新增/删除行、SQL 变更预览与事务提交。
- **连接与数据库总览**：直观查看当前连接的库表概览、快捷切换与常用入口，支持右键直接新建查询、重命名表、刷新或清理连接。
- **可视化表结构设计器**：新建表、修改列定义与注释（支持 MySQL `COMMENT`、PG `COMMENT ON`、MSSQL 扩展属性）、索引管理及实时方言 DDL 预览。

### 3. SQL 工作台与 Redis 浏览器
- **智能 SQL 编辑器**：基于 CodeMirror 6，支持多数据库方言高亮、按当前库表与字段自动补全、多语句逐条结果切换、`Ctrl + Enter` 快捷键运行、执行消息与执行历史记录。
- **前后端联动取消**：中止 SQL 执行时自动向 MySQL（`KILL QUERY`）或 PostgreSQL（`pg_cancel_backend`）发送服务端取消指令，并在异常中断或取消后自动回滚未提交事务，避免连接写锁残留。
- **Redis 可视化工作区**：`SCAN` 大键安全分页、脏状态修改检测与保存、TTL 编辑及实时 RESP3 命令终端。

### 4. 大数据量流式导入导出与整库备份
- **O(1) 内存流式传输**：全引擎采用逐行流式导出，CSV / JSON 导入采用流式解析与分段事务提交（每 2,000 行分段、500 行批量写入），从容应对千万级数据且失败自动回滚。
- **实时进度与一键中止**：实时展示进度百分比、已处理行数、每秒行数速率、已传输字节数与耗时，支持随时一键「中止任务」并自动清理未完成导出文件。
- **整库 / 多表批量导出**：支持在左侧对象树右键数据库或数据表直达导出，支持自由勾选多表或全库导出：
  - **SQL 脚本（`.sql`）**：合并输出为单个 `.sql` 文件，支持 **「结构 + 数据」** 或 **「仅结构 (DDL)」**。
  - **CSV / JSON**：选择保存文件夹后，按表名分别生成独立的 `.csv` 或 `.json` 文件。
- **CSV / JSON / SQL 导入增强**：支持已有表「追加写入 / 清空后重写」、自动剥离 Excel UTF-8 BOM、逗号/Tab/分号分隔符，以及适配 `\N` 无损往返的空值识别规则；默认支持按当前已选结果集快照直接导出。

### 5. 桌面原生体验与自动更新
- **系统托盘与会话恢复**：支持最小化到系统托盘后台驻留，并在重启后恢复连接与标签会话上下文。
- **通知中心**：高优先级清晰展示操作反馈与错误详情，支持查看历史通知记录。
- **一键在线升级**：集成 `tauri-plugin-updater`，从 GitHub Releases 拉取更新清单并校验 Ed25519 数字签名后自动安装升级。

---

## 下载与安装

前往 **[GitHub Releases](https://github.com/1423926549/ferrodb-studio/releases)** 下载最新 Windows 安装包（`.exe` / `.msi`），安装后客户端会自动检查新版本并支持应用内一键更新。

---

## 本地开发与源码构建

### 环境要求

| 依赖 | 版本 | 说明 |
| :--- | :--- | :--- |
| **Node.js** | **22 LTS** | 与 GitHub Actions 一致，`package-lock.json` 基于该版本生成 |
| **Rust** | stable | 推荐 `x86_64-pc-windows-gnu`（与作者环境一致）；也可使用 `x86_64-pc-windows-msvc` |
| **MinGW-w64** | GCC 14+ | 仅 GNU 工具链需要，提供 `gcc.exe` 供链接使用 |
| **WebView2 Runtime** | 任意新版 | Windows 11 自带；Windows 10 需安装 Evergreen Runtime |

### 安装依赖

```powershell
# 严格按锁文件安装；不要用 npm install，避免改动 package-lock.json
npm ci
```

### 启动开发模式

```powershell
npm run tauri dev
```

首次启动需要编译全部 Rust 依赖，约 **10~20 分钟**；之后修改前端代码会热更新，修改 Rust 代码会自动重启（增量编译通常 10~60 秒）。

> **GNU 工具链提示**：若使用 `x86_64-pc-windows-gnu`，请确保 `gcc.exe` 已加入 `PATH`，否则会出现 `error: linker 'cc' not found`。作者本地使用 WinLibs 提供的 MinGW-w64（GCC 14.x）。
>
> 本地可以自行维护一个 `dev.ps1` 之类的启动脚本用于注入 `%USERPROFILE%\.cargo\bin` 与 MinGW 的路径；该类脚本已被 `.gitignore` 忽略，请勿提交。

### 构建生产安装包

```powershell
npm run tauri build
```

> 生成带签名的安装包需要配置 `TAURI_SIGNING_PRIVATE_KEY`；普通贡献者本地验证可执行 `npm run tauri build -- --no-bundle`，只编译可执行文件，不生成安装包。

### 关闭窗口的行为

点击窗口关闭按钮**不会退出进程**，而是最小化到**系统托盘**；如需彻底退出，请右键托盘图标选择「退出」。
