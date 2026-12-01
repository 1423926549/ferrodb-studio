### FerroDB Studio v0.1.5 更新日志

- **数据表估算行数与表描述展示**：为 MySQL（`information_schema.TABLES`）、PostgreSQL（`pg_class` / `obj_description`）、MSSQL（`sys.partitions` / `MS_Description`）与 Oracle（`ALL_TAB_COMMENTS`）补齐表估算行数及表描述元数据查询；数据库概览页新增「描述」列并支持按表名与中文描述联合搜索，SQL 编辑器表名补全同步提示表描述。
- **SQL 编辑器自定义右键菜单**：彻底屏蔽 SQL 编辑器内的 WebView2 浏览器默认右键菜单，替换为应用内统一风格的自定义右键菜单，支持运行/运行选中 SQL、格式化、撤销/重做、剪切/复制/粘贴、全选及保存脚本。
