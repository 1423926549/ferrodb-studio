### FerroDB Studio v0.1.10 更新日志

- **补齐「函数 (Function)」对象管理**：MySQL、PostgreSQL、SQL Server 与 Oracle 均支持在对象树、库概览及命令面板中浏览函数对象，并支持查看/编辑函数 DDL 定义、`SELECT` 调用模板生成、新建函数与删除确认。
- **表结构设计器增强**：支持编辑表注释（Table Comment）、在「外键管理」子页签创建与删除外键约束（含 `ON DELETE` / `ON UPDATE`）、配置字段自增（`AUTO_INCREMENT` / `IDENTITY` / `AUTOINCREMENT`）、调整字段排序（MySQL 自动生成 `FIRST`/`AFTER` 语句）及「仅看有注释」快速筛选。
- **数据表高频快捷键与单步撤回**：支持 `Ctrl/Cmd+C`（无文本选区时复制选中行为 TSV）、`Ctrl/Cmd+D`（复制选中行）、`Delete`（标记删除所选行）、`Ctrl/Cmd+Z`（30 步未提交修改撤回）、`Ctrl/Cmd+S`（打开提交 SQL 预览）及 `Escape`（清空行选区）。
- **数据表与 SQL 结果集虚拟滚动**：新增窗口化虚拟滚动引擎并移除 SQL 结果集原有的 500 行截断限制，保留原生表头拖拽列宽能力的同时支持大数据量流畅滚动。
- **SQL 光标单条执行与一键执行计划**：`Ctrl/Cmd+Enter` 与「运行当前」自动提取并执行光标所在单条 SQL 语句，`Ctrl/Cmd+Shift+Enter` 与「运行全部」执行整篇脚本；工具栏新增「执行计划」按钮，按当前连接方言一键执行 `EXPLAIN` 分析。
- **工作区标签页拖拽排序**：支持直接拖拽顶部标签页调整顺序，并在拖拽过程中高亮展示目标插入位置。
