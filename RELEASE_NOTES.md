### FerroDB Studio v0.1.9 更新日志

- **数据库对象树与概览页新增存储过程、触发器与事件**：MySQL 完整支持表、视图、存储过程、触发器、事件分组展示（PostgreSQL / SQL Server / Oracle / SQLite 同步支持对应引擎的存储过程与触发器）；支持双击/右键查看并编辑 DDL 定义、生成调用存储过程 SQL、新建对象模板与删除确认。
- **增强 SQL 脚本拆分器**：支持 MySQL `DELIMITER` 指令切换及 `CREATE/ALTER ... PROCEDURE/FUNCTION/TRIGGER/EVENT` 复合 `BEGIN ... END` 块解析，避免存储过程、触发器与事件体内的分号被误拆。
- **优化在线更新容错体验**：延长安装包下载超时至 180 秒并增加最多 3 次自动重试，下载失败时保留「重试下载」与「复制下载链接」入口并给出中文排查提示。
