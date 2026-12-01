### FerroDB Studio v0.1.4 更新日志

- **修复旧版 MySQL / PostgreSQL TLS 握手连接失败**：当连接配置未开启强制 TLS（`use_tls = false`）且目标实例因仅支持旧版 TLS 1.0/1.1 或非标准 SSL 导致 `rustls` 握手报 `UnknownProtocolVersion` / `corrupt message` 时，自动降级为明文连接重试，同时对现代 TLS 1.2/1.3 服务保持优先加密连接。
- **优化强制 TLS 握手报错提示**：当用户显式开启「启用 TLS」但目标服务器协议版本不兼容时，保持安全策略不静默降级，并返回清晰的中文排查指引。
