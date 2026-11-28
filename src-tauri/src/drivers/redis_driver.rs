use crate::drivers::effective_host_port;
use crate::models::{
    ConnectionConfig, DatabaseNode, DbDriver, ObjectTree, RedisCommandResult, RedisKeyDetail,
    RedisKeyItem, RedisSaveKeyRequest, RedisScanPage,
};
use anyhow::{Context, Result};
use redis::aio::MultiplexedConnection;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use tokio::sync::Mutex;

struct RedisConnState {
    conn: MultiplexedConnection,
    current_db: i64,
}

pub struct RedisDriver {
    configured_db: Option<i64>,
    state: Mutex<RedisConnState>,
}

fn parse_redis_db(raw: Option<&str>) -> Option<i64> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed
        .strip_prefix("db")
        .or_else(|| trimmed.strip_prefix("DB"))
        .unwrap_or(trimmed);
    stripped.parse::<i64>().ok().filter(|&n| n >= 0)
}

async fn ensure_db(st: &mut RedisConnState, target_db: Option<i64>) -> Result<()> {
    if let Some(db) = target_db {
        if db != st.current_db {
            let _: () = redis::cmd("SELECT").arg(db).query_async(&mut st.conn).await?;
            st.current_db = db;
        }
    }
    Ok(())
}

async fn detect_redis_db_count(conn: &mut MultiplexedConnection) -> i64 {
    if let Ok(vals) = redis::cmd("CONFIG")
        .arg("GET")
        .arg("databases")
        .query_async::<Vec<String>>(conn)
        .await
    {
        if let Some(count) = vals.get(1).and_then(|s| s.trim().parse::<i64>().ok()) {
            return count.clamp(1, 64);
        }
    }

    if let Ok(info) = redis::cmd("INFO")
        .arg("keyspace")
        .query_async::<String>(conn)
        .await
    {
        let mut max_idx = 0i64;
        for line in info.lines() {
            if let Some(rest) = line.trim().strip_prefix("db") {
                if let Some((num_str, _)) = rest.split_once(':') {
                    if let Ok(idx) = num_str.trim().parse::<i64>() {
                        if idx > max_idx {
                            max_idx = idx;
                        }
                    }
                }
            }
        }
        return (max_idx + 1).max(16).clamp(1, 64);
    }

    16
}

impl RedisDriver {
    pub async fn connect(cfg: &ConnectionConfig, tunnel_port: Option<u16>) -> Result<Self> {
        let (host, port) = effective_host_port(cfg, tunnel_port);
        let configured_db = parse_redis_db(cfg.database.as_deref());
        let initial_db = configured_db.unwrap_or(0);

        let scheme = if cfg.use_tls { "rediss" } else { "redis" };
        let url = match (
            cfg.username.as_deref().filter(|s| !s.is_empty()),
            cfg.password.as_deref().filter(|s| !s.is_empty()),
        ) {
            (Some(u), Some(p)) => format!("{scheme}://{u}:{p}@{host}:{port}/{initial_db}"),
            (None, Some(p)) => format!("{scheme}://:{p}@{host}:{port}/{initial_db}"),
            _ => format!("{scheme}://{host}:{port}/{initial_db}"),
        };

        let client = redis::Client::open(url).context("无效的 Redis 连接参数")?;
        let conn = client
            .get_multiplexed_async_connection()
            .await
            .with_context(|| format!("连接 Redis {host}:{port} 失败"))?;

        Ok(Self {
            configured_db,
            state: Mutex::new(RedisConnState {
                conn,
                current_db: initial_db,
            }),
        })
    }

    pub async fn list_databases(&self, connection_id: &str) -> Result<ObjectTree> {
        let databases = if let Some(db) = self.configured_db {
            vec![DatabaseNode {
                name: format!("db{db}"),
                tables: vec![],
                tables_loaded: true,
            }]
        } else {
            let mut st = self.state.lock().await;
            let count = detect_redis_db_count(&mut st.conn).await;
            (0..count)
                .map(|idx| DatabaseNode {
                    name: format!("db{idx}"),
                    tables: vec![],
                    tables_loaded: true,
                })
                .collect()
        };

        Ok(ObjectTree {
            connection_id: connection_id.to_string(),
            driver: DbDriver::Redis,
            databases,
        })
    }

    pub async fn test_ping(&self) -> Result<String> {
        let mut st = self.state.lock().await;
        let pong: String = redis::cmd("PING").query_async(&mut st.conn).await?;
        let info: String = redis::cmd("INFO")
            .arg("server")
            .query_async(&mut st.conn)
            .await
            .unwrap_or_default();
        let ver = info
            .lines()
            .find(|l| l.starts_with("redis_version:"))
            .and_then(|l| l.split_once(':'))
            .map(|(_, v)| v.trim().to_string())
            .unwrap_or_else(|| pong);
        Ok(format!("Redis {ver}"))
    }

    pub async fn scan_keys(
        &self,
        pattern: &str,
        cursor: u64,
        count: usize,
        db: Option<i64>,
    ) -> Result<RedisScanPage> {
        let mut st = self.state.lock().await;
        ensure_db(&mut st, db).await?;
        let pat = if pattern.trim().is_empty() { "*" } else { pattern.trim() };
        let target = count.clamp(20, 1000);
        let mut cur = cursor;
        let mut collected: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        let max_rounds = if pat == "*" { 20 } else { 80 };
        for _ in 0..max_rounds {
            let remaining = target.saturating_sub(collected.len()).max(50);
            let (next_cur, batch): (u64, Vec<String>) = redis::cmd("SCAN")
                .arg(cur)
                .arg("MATCH")
                .arg(pat)
                .arg("COUNT")
                .arg(remaining)
                .query_async(&mut st.conn)
                .await?;
            cur = next_cur;
            for k in batch {
                if seen.insert(k.clone()) {
                    collected.push(k);
                }
            }
            if cur == 0 || collected.len() >= target {
                break;
            }
        }

        let mut items = Vec::with_capacity(collected.len());
        if !collected.is_empty() {
            let mut pipe = redis::pipe();
            for k in &collected {
                pipe.cmd("TYPE").arg(k).cmd("TTL").arg(k);
            }
            let vals: Vec<redis::Value> = pipe.query_async(&mut st.conn).await?;
            for (idx, k) in collected.into_iter().enumerate() {
                let type_val = vals.get(idx * 2);
                let ttl_val = vals.get(idx * 2 + 1);
                let key_type = match type_val {
                    Some(redis::Value::SimpleString(s)) => s.to_uppercase(),
                    Some(redis::Value::BulkString(b)) => {
                        String::from_utf8_lossy(b).to_uppercase()
                    }
                    _ => "UNKNOWN".to_string(),
                };
                let ttl = match ttl_val {
                    Some(redis::Value::Int(n)) => *n,
                    _ => -1,
                };
                items.push(RedisKeyItem {
                    key: k,
                    key_type,
                    ttl,
                });
            }
        }
        items.sort_by(|a, b| a.key.cmp(&b.key));
        Ok(RedisScanPage {
            cursor: cur,
            items,
            has_more: cur != 0,
        })
    }

    pub async fn get_key_detail(&self, key: &str, db: Option<i64>) -> Result<RedisKeyDetail> {
        let mut st = self.state.lock().await;
        ensure_db(&mut st, db).await?;
        let key_type: String = redis::cmd("TYPE").arg(key).query_async(&mut st.conn).await?;
        let ttl: i64 = redis::cmd("TTL").arg(key).query_async(&mut st.conn).await?;
        let upper = key_type.to_uppercase();

        let value = match upper.as_str() {
            "STRING" => {
                let s: String = redis::cmd("GET").arg(key).query_async(&mut st.conn).await?;
                Value::String(s)
            }
            "HASH" => {
                let map: HashMap<String, String> =
                    redis::cmd("HGETALL").arg(key).query_async(&mut st.conn).await?;
                json!(map)
            }
            "LIST" => {
                let list: Vec<String> = redis::cmd("LRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(200)
                    .query_async(&mut st.conn)
                    .await?;
                json!(list)
            }
            "SET" => {
                let set: Vec<String> = redis::cmd("SMEMBERS").arg(key).query_async(&mut st.conn).await?;
                json!(set)
            }
            "ZSET" => {
                let pairs: Vec<(String, f64)> = redis::cmd("ZRANGE")
                    .arg(key)
                    .arg(0)
                    .arg(200)
                    .arg("WITHSCORES")
                    .query_async(&mut st.conn)
                    .await?;
                let formatted: Vec<Value> = pairs
                    .into_iter()
                    .map(|(member, score)| json!({ "member": member, "score": score }))
                    .collect();
                json!(formatted)
            }
            _ => Value::String(format!("<Unsupported type: {upper}>")),
        };

        Ok(RedisKeyDetail {
            key: key.to_string(),
            key_type: upper,
            ttl,
            value,
        })
    }

    pub async fn set_string_key(
        &self,
        key: &str,
        value: &str,
        ttl: Option<i64>,
        db: Option<i64>,
    ) -> Result<()> {
        let mut st = self.state.lock().await;
        ensure_db(&mut st, db).await?;
        if let Some(secs) = ttl.filter(|&t| t > 0) {
            let _: () = redis::cmd("SETEX")
                .arg(key)
                .arg(secs)
                .arg(value)
                .query_async(&mut st.conn)
                .await?;
        } else {
            let _: () = redis::cmd("SET")
                .arg(key)
                .arg(value)
                .query_async(&mut st.conn)
                .await?;
        }
        Ok(())
    }

    pub async fn save_key(&self, req: &RedisSaveKeyRequest) -> Result<()> {
        let target_key = req.key.trim();
        if target_key.is_empty() {
            anyhow::bail!("Key 名称不能为空");
        }
        let kind = req.key_type.trim().to_uppercase();

        enum ParsedPayload {
            StringVal(String),
            HashVal(Vec<(String, String)>),
            ListVal(Vec<String>),
            SetVal(Vec<String>),
            ZsetVal(Vec<(f64, String)>),
        }

        let payload = match kind.as_str() {
            "STRING" => {
                let val = match &req.value {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                ParsedPayload::StringVal(val)
            }
            "HASH" => {
                let mut pairs = Vec::new();
                match &req.value {
                    Value::Object(map) => {
                        for (k, v) in map {
                            if !k.trim().is_empty() {
                                let sv = match v {
                                    Value::String(s) => s.clone(),
                                    Value::Null => String::new(),
                                    other => other.to_string(),
                                };
                                pairs.push((k.clone(), sv));
                            }
                        }
                    }
                    Value::Array(arr) => {
                        for item in arr {
                            let field = item
                                .get("field")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if field.is_empty() {
                                continue;
                            }
                            let val = match item.get("value") {
                                Some(Value::String(s)) => s.clone(),
                                Some(Value::Null) | None => String::new(),
                                Some(other) => other.to_string(),
                            };
                            pairs.push((field, val));
                        }
                    }
                    _ => anyhow::bail!("Hash 类型需要字段/值列表或 JSON 对象"),
                }
                if pairs.is_empty() {
                    anyhow::bail!("Hash 类型至少需要 1 个非空字段");
                }
                ParsedPayload::HashVal(pairs)
            }
            "LIST" => {
                let arr = req
                    .value
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("List 类型需要数组值"))?;
                let items: Vec<String> = arr
                    .iter()
                    .map(|v| match v {
                        Value::String(s) => s.clone(),
                        Value::Null => String::new(),
                        other => other.to_string(),
                    })
                    .collect();
                if items.is_empty() {
                    anyhow::bail!("List 类型至少需要 1 个元素（空列表在 Redis 中会被自动清除）");
                }
                ParsedPayload::ListVal(items)
            }
            "SET" => {
                let arr = req
                    .value
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("Set 类型需要数组值"))?;
                let items: Vec<String> = arr
                    .iter()
                    .map(|v| match v {
                        Value::String(s) => s.clone(),
                        Value::Null => String::new(),
                        other => other.to_string(),
                    })
                    .filter(|s| !s.is_empty())
                    .collect();
                if items.is_empty() {
                    anyhow::bail!("Set 类型至少需要 1 个非空成员");
                }
                ParsedPayload::SetVal(items)
            }
            "ZSET" => {
                let arr = req
                    .value
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("ZSet 类型需要成员/分值数组"))?;
                let mut pairs = Vec::new();
                for item in arr {
                    let member = item
                        .get("member")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if member.is_empty() {
                        continue;
                    }
                    let score = match item.get("score") {
                        Some(Value::Number(n)) => n
                            .as_f64()
                            .ok_or_else(|| anyhow::anyhow!("ZSet 分值必须是有效数字"))?,
                        Some(Value::String(s)) => s
                            .trim()
                            .parse::<f64>()
                            .map_err(|_| anyhow::anyhow!("ZSet 分值 \"{s}\" 不是有效数字"))?,
                        _ => anyhow::bail!("ZSet 成员 \"{member}\" 缺少有效分值"),
                    };
                    if !score.is_finite() {
                        anyhow::bail!("ZSet 分值必须是有限数值");
                    }
                    pairs.push((score, member));
                }
                if pairs.is_empty() {
                    anyhow::bail!("ZSet 类型至少需要 1 个有效成员");
                }
                ParsedPayload::ZsetVal(pairs)
            }
            other => anyhow::bail!("暂不支持编辑 {other} 类型"),
        };

        let mut st = self.state.lock().await;
        ensure_db(&mut st, req.db).await?;

        let renamed_from = req
            .original_key
            .as_deref()
            .map(str::trim)
            .filter(|old| !old.is_empty() && *old != target_key);

        if renamed_from.is_some() {
            let exists: i64 = redis::cmd("EXISTS")
                .arg(target_key)
                .query_async(&mut st.conn)
                .await?;
            if exists > 0 {
                anyhow::bail!("目标 Key \"{target_key}\" 已存在，请更换名称");
            }
        }

        let mut pipe = redis::pipe();
        pipe.atomic();

        match payload {
            ParsedPayload::StringVal(s) => {
                pipe.cmd("SET").arg(target_key).arg(s);
            }
            ParsedPayload::HashVal(pairs) => {
                pipe.cmd("DEL").arg(target_key);
                let mut cmd = redis::cmd("HSET");
                cmd.arg(target_key);
                for (f, v) in pairs {
                    cmd.arg(f).arg(v);
                }
                pipe.add_command(cmd);
            }
            ParsedPayload::ListVal(items) => {
                pipe.cmd("DEL").arg(target_key);
                let mut cmd = redis::cmd("RPUSH");
                cmd.arg(target_key);
                for item in items {
                    cmd.arg(item);
                }
                pipe.add_command(cmd);
            }
            ParsedPayload::SetVal(items) => {
                pipe.cmd("DEL").arg(target_key);
                let mut cmd = redis::cmd("SADD");
                cmd.arg(target_key);
                for item in items {
                    cmd.arg(item);
                }
                pipe.add_command(cmd);
            }
            ParsedPayload::ZsetVal(pairs) => {
                pipe.cmd("DEL").arg(target_key);
                let mut cmd = redis::cmd("ZADD");
                cmd.arg(target_key);
                for (score, member) in pairs {
                    cmd.arg(score).arg(member);
                }
                pipe.add_command(cmd);
            }
        }

        if let Some(old_key) = renamed_from {
            pipe.cmd("DEL").arg(old_key);
        }

        if let Some(secs) = req.ttl.filter(|&t| t > 0) {
            pipe.cmd("EXPIRE").arg(target_key).arg(secs);
        } else {
            pipe.cmd("PERSIST").arg(target_key);
        }

        let _: Vec<redis::Value> = pipe.query_async(&mut st.conn).await?;
        Ok(())
    }

    pub async fn delete_key(&self, key: &str, db: Option<i64>) -> Result<u64> {
        let mut st = self.state.lock().await;
        ensure_db(&mut st, db).await?;
        let deleted: u64 = redis::cmd("DEL").arg(key).query_async(&mut st.conn).await?;
        Ok(deleted)
    }

    pub async fn exec_command(&self, raw_cmd: &str, db: Option<i64>) -> Result<RedisCommandResult> {
        let start = Instant::now();
        let tokens = split_redis_args(raw_cmd);
        if tokens.is_empty() {
            anyhow::bail!("Redis 命令为空");
        }

        let mut cmd = redis::cmd(&tokens[0]);
        for arg in &tokens[1..] {
            cmd.arg(arg);
        }

        let mut st = self.state.lock().await;
        ensure_db(&mut st, db).await?;
        let val: redis::Value = cmd.query_async(&mut st.conn).await?;
        if tokens[0].eq_ignore_ascii_case("SELECT") {
            if let Some(next_db) = tokens.get(1).and_then(|s| s.trim().parse::<i64>().ok()) {
                st.current_db = next_db;
            }
        }
        let elapsed = start.elapsed().as_millis() as u64;
        Ok(RedisCommandResult {
            output: format_redis_value(&val, 0),
            execution_ms: elapsed,
        })
    }
}

pub fn split_redis_args(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;
    let mut escape_next = false;

    for ch in input.chars() {
        if escape_next {
            let mapped = match ch {
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                other => other,
            };
            cur.push(mapped);
            escape_next = false;
            continue;
        }
        if let Some(q) = quote {
            if q == '"' && ch == '\\' {
                escape_next = true;
            } else if ch == q {
                quote = None;
            } else {
                cur.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
            has_token = true;
        } else if ch.is_whitespace() {
            if has_token {
                args.push(std::mem::take(&mut cur));
                has_token = false;
            }
        } else {
            cur.push(ch);
            has_token = true;
        }
    }
    if has_token {
        args.push(cur);
    }
    args
}

fn format_redis_value(val: &redis::Value, indent: usize) -> String {
    let pad = "  ".repeat(indent);
    match val {
        redis::Value::Nil => "(nil)".to_string(),
        redis::Value::Int(n) => format!("(integer) {n}"),
        redis::Value::BulkString(bytes) => String::from_utf8(bytes.clone())
            .unwrap_or_else(|_| format!("<bytes len={}>", bytes.len())),
        redis::Value::SimpleString(s) => s.clone(),
        redis::Value::Okay => "OK".to_string(),
        redis::Value::Array(items) => {
            if items.is_empty() {
                "(empty array)".to_string()
            } else {
                items
                    .iter()
                    .enumerate()
                    .map(|(i, v)| format!("{pad}{}) {}", i + 1, format_redis_value(v, indent + 1)))
                    .collect::<Vec<_>>()
                    .join("\n")
            }
        }
        redis::Value::Map(pairs) => pairs
            .iter()
            .map(|(k, v)| {
                format!(
                    "{pad}{} => {}",
                    format_redis_value(k, 0),
                    format_redis_value(v, 0)
                )
            })
            .collect::<Vec<_>>()
            .join("\n"),
        redis::Value::Double(f) => f.to_string(),
        redis::Value::Boolean(b) => b.to_string(),
        other => format!("{other:?}"),
    }
}
