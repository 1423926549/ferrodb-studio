### FerroDB Studio v0.1.3 更新日志

- **新增 Oracle 数据库支持**：接入纯 Rust 异步驱动 `oracle-rs`（无需安装 Oracle Instant Client），支持服务名与 `sid:<SID>` 连接、可选 TLS 与 SSH 隧道；完整支持对象树（表/视图）、分页数据浏览、SQL 工作台与补全、表结构设计（`VARCHAR2`/`NUMBER`/`CLOB` 等类型、`COMMENT ON COLUMN`、`ALTER TABLE ADD/MODIFY` DDL）及 `INSERT ALL ... SELECT 1 FROM DUAL` 批量数据导入导出。
- **新增 MongoDB 数据库支持**：接入官方纯 Rust 异步驱动 `mongodb`，支持 `host:port` 直连与 `mongodb://` / `mongodb+srv://` 连接串；提供专属 MongoDB 浏览器（表格视图、JSON 视图、索引查看、Filter/Sort 分页查询、JSON 文档新增/编辑/删除与生产环境二次确认、集合创建/删除及 `runCommand` 命令终端）。
- **更新弹窗与滚动条优化**：重构在线更新弹窗的更新说明为结构化 Markdown 渲染（支持标题、列表、加粗与行内代码高亮），统一替换为深/浅色自绘细滚动条并加宽展示区域。
- **连接配置与双极性主题扩展**：连接弹窗升级为 7 引擎选择（自动填充默认端口与用户名），为 Oracle 与 MongoDB 补齐深/浅主题配色、引擎徽章及侧栏/概览页交互适配。
