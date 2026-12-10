### FerroDB Studio v0.1.15 更新日志

- **SQL 查询标签页独占固定会话连接**：每个 SQL 查询标签页自动绑定独立持久数据库连接（覆盖 MySQL、PostgreSQL、SQLite、SQL Server 与 Oracle），同一标签页内多次运行共享固定会话（`CONNECTION_ID()` / `pg_backend_pid()` 保持不变），完整支持分步执行手动事务（`BEGIN` / `COMMIT` / `ROLLBACK`）、会话变量、临时表及手动 `USE db`，且不占用共享连接池名额；标签关闭或切换连接时自动释放会话。
- **修复工作区标签页无法拖拽排序的问题**：将标签页拖拽排序从受 Windows WebView2 拦截的 HTML5 原生拖拽替换为基于指针事件的拖拽交互，支持拖拽悬浮预览、插入位置高亮指示、边缘自动横向滚动与 `Esc` 取消，并保留点击切换、中键关闭与右键菜单体验。
