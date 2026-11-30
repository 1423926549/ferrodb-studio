# 贡献指南

感谢参与 FerroDB Studio 的开发。本文档说明本地环境、分支规范、提交流程和评审要求，请在提交第一个 PR 前通读一遍。

---

## 1. 本地环境

### 1.1 依赖清单

| 依赖 | 版本要求 | 说明 |
| :--- | :--- | :--- |
| Node.js | **22 LTS** | 与 `.github/workflows/release.yml` 保持一致 |
| Rust | stable | 推荐 `x86_64-pc-windows-gnu`，也可使用 MSVC |
| MinGW-w64 | GCC 14+ | 仅 GNU 工具链需要 |
| WebView2 Runtime | 任意新版 | Windows 10 需单独安装，Windows 11 自带 |

### 1.2 安装与启动

```powershell
# 1. 克隆仓库
git clone https://github.com/1423926549/ferrodb-studio.git
cd ferrodb-studio

# 2. 按锁文件安装依赖（不要用 npm install）
npm ci

# 3. 启动开发模式
npm run tauri dev
```

首次编译 Rust 依赖约需 **10~20 分钟**，之后增量编译通常 10~60 秒。

### 1.3 工具链说明

项目同时支持两种 Windows Rust 工具链：

- **GNU（`x86_64-pc-windows-gnu`）**：作者本地使用，需要 MinGW-w64 提供 `gcc.exe`。`src-tauri/build.rs` 中针对 GNU 目标做了 `WebView2Loader.dll` 的复制处理。
- **MSVC（`x86_64-pc-windows-msvc`）**：GitHub Actions 使用，需要安装 Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载。

如果遇到 `error: linker 'cc' not found`，说明使用 GNU 工具链但 `gcc.exe` 不在 `PATH`；如果遇到 `link.exe not found`，说明使用 MSVC 工具链但缺少 Build Tools。

本地可以自行维护 `dev.ps1` 等启动脚本用于注入 PATH，该类脚本已被 `.gitignore` 忽略，请勿提交到仓库。

### 1.4 关闭窗口的行为

点击窗口关闭按钮不会退出程序，而是最小化到系统托盘。彻底退出请右键托盘图标选择「退出」。

---

## 2. 分支与提交

### 2.1 分支命名

| 前缀 | 用途 | 示例 |
| :--- | :--- | :--- |
| `feat/` | 新功能 | `feat/mysql-ssl-mode` |
| `fix/` | 缺陷修复 | `fix/redis-ttl-save` |
| `docs/` | 文档 | `docs/dev-setup` |
| `chore/` | 构建、依赖、CI | `chore/add-ci` |
| `refactor/` | 不改变行为的重构 | `refactor/split-app-shell` |
| `test/` | 补充测试 | `test/ddl-dialects` |

分支从最新 `main` 切出，生命周期尽量不超过 3 天；大功能拆成多个小 PR。

### 2.2 提交信息

遵循 [Conventional Commits](https://www.conventionalcommits.org/)：

```text
<type>(<scope>): <subject>
```

常用 type：`feat`、`fix`、`docs`、`chore`、`refactor`、`perf`、`test`、`style`。

示例：

- `feat(mysql): support ssl-mode option`
- `fix(grid): keep edited cell after sorting`
- `chore(ci): add pull request workflow`
- `docs: clarify dev setup for Windows GNU toolchain`

---

## 3. Pull Request 流程

### 3.1 提交前自检

```powershell
# 前端类型检查 + 构建
npm run build

# Rust 格式
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check

# Rust 集成测试
cargo test --manifest-path src-tauri/Cargo.toml --test backend_e2e
```

> 注意：完整 `cargo test` 目前会在 `--lib` 单元测试二进制上触发 `STATUS_ENTRYPOINT_NOT_FOUND`（Windows GNU 下 `rfd` 与 `comctl32` 的已知问题）。在修复前，请使用 `--test backend_e2e` 验证集成测试。

### 3.2 PR 要求

- 一个 PR 只做一件事，diff 尽量控制在 400 行以内；
- 使用仓库的 PR 模板填写「做了什么 / 为什么 / 怎么验证 / 风险」；
- UI 改动附**深色 + 浅色**两张截图；
- 涉及数据库驱动的改动，注明实际测试的数据库类型与版本；
- 提交前用 `git diff` 自查，确认没有密钥、密码或真实连接串。

### 3.3 合并方式

统一使用 **Squash merge**，保持 `main` 线性历史。合并后删除远端分支。

---

## 4. 代码约定

### 4.1 Rust

- 统一使用 `rustfmt` 默认风格；
- 错误处理使用 `anyhow::Result` / `thiserror`，不要在用户路径上 `unwrap()`；
- 面向用户的错误信息使用中文；
- 所有 SQL 标识符与字面量必须经过 `quote_ident` / `format_sql_literal`，不要手拼引号；
- 新增驱动必须完整实现 `SqlDatabaseDriver` trait，不允许 `todo!()` 合并。

### 4.2 TypeScript / React

- `tsconfig` 已开启 `strict`、`noUnusedLocals`、`noUnusedParameters`，不要用 `@ts-ignore` 绕过；
- 类型统一放在 `src/types/ferro.ts`，不要在组件里重复定义；
- 主题色使用 `src/styles/themes.css` 中的 CSS 变量，不要硬编码颜色；
- 新增 UI 需要同时验证深色与浅色主题。

### 4.3 前后端契约

Rust 端 `models.rs` 使用 `#[serde(rename_all = "camelCase")]`，前端 `types/ferro.ts` 为手工镜像。任何字段增删必须在同一个 PR 中同步修改：

1. `src-tauri/src/models.rs`
2. `src/types/ferro.ts`
3. `src/api/tauri.ts`（如涉及 invoke 参数结构）

---

## 5. 热点文件约定

以下文件体积较大、耦合较高，多人同时修改容易产生冲突。改动前请先在协作群中说明，避免并行修改：

| 文件 | 约大小 | 说明 |
| :--- | ---: | :--- |
| `src-tauri/src/transfer.rs` | 70 KB | 流式导入导出与整库备份 |
| `src/components/SidebarIsland.tsx` | 64 KB | 连接树与对象树 |
| `src/App.tsx` | 60 KB | 全局状态与布局 |
| `src/components/RedisBrowserView.tsx` | 53 KB | Redis 工作区 |
| `src-tauri/tests/backend_e2e.rs` | 48 KB | 集成测试 |
| `src/components/SqlWorkbenchView.tsx` | 43 KB | SQL 工作台 |
| `src/components/ImportExportModal.tsx` | 43 KB | 导入导出交互 |
| `src-tauri/src/commands.rs` | 22 KB | Tauri 命令层 |

---

## 6. 安全红线

- 不要提交真实数据库地址、账号密码、SSH 私钥、`*.key`、`*.sig`、`.env` 文件；
- 测试只使用临时 SQLite 文件或本地容器，**不要连接生产数据库**；
- 不要修改 `ConfirmProdModal.tsx` 中生产库二次确认的逻辑；
- 不要触碰 `TAURI_SIGNING_PRIVATE_KEY` 相关的发布配置。

---

## 7. 发布

版本发布由维护者执行：同步修改 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三处版本号，更新 `RELEASE_NOTES.md`，提交后打 `vX.Y.Z` 标签并推送，由 GitHub Actions 自动构建并发布。
