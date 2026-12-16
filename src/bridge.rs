//! The server's side of the hosts: finding them from their records, keeping a
//! connection to each, and matching requests to responses.

use std::{
    collections::HashMap,
    fs,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use interprocess::local_socket::tokio::Stream;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{Mutex, oneshot};

use crate::{
    host::HostRecord,
    ipc, paths,
    protocol::{read_frame, write_frame},
};

/// How this server introduces itself to hosts, which show it in the
/// extension's popup. A label for the user, not proof of identity.
#[derive(Debug, Clone, Serialize)]
pub struct ServerIdentity {
    /// `--name`, if given.
    pub name: Option<String>,
    /// The folder the server was started in.
    pub folder: String,
    /// The MCP client, such as `claude-code 2.1.0`, once known.
    pub client: Option<String>,
}

/// A failure a tool reports to the agent, with what to do about it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolError {
    /// Stable machine-readable code.
    pub code: String,
    /// What went wrong, for the agent and the user.
    pub message: String,
    /// Whether the same call may work if made again unchanged.
    pub retryable: bool,
    /// One of the recovery actions listed in `docs/design.md`.
    pub recovery_action: String,
    /// The extension said the page was not showing when it answered.
    #[serde(skip)]
    pub page_hidden: bool,
}

impl ToolError {
    /// Builds an error that is not retryable.
    pub fn new(code: &str, message: impl Into<String>, recovery_action: &str) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
            retryable: false,
            recovery_action: recovery_action.to_owned(),
            page_hidden: false,
        }
    }

    /// The same error, marked retryable.
    #[must_use]
    pub fn retryable(mut self) -> Self {
        self.retryable = true;
        self
    }
}

/// What the extension answered to a request that succeeded.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Reply {
    /// `data` as sent: usually a string holding JSON or prose, or absent.
    /// Whether to parse it depends on the tool; see `tools::result`.
    pub data: Option<Value>,
    /// The browser tab id the extension resolved the request to, if any.
    pub resolved_tab_id: Option<u64>,
    /// The page said it was not showing when it answered.
    pub page_hidden: bool,
}

/// Reads the extension's answer (the upstream `BridgeResponse` fields) into
/// a [`Reply`] or the [`ToolError`] it reports.
///
/// # Errors
///
/// The extension's own failure, or `malformed_response` when the answer has
/// no boolean `success`.
pub fn decode_response(reply: &Value) -> Result<Reply, ToolError> {
    let page_hidden = reply["pageVisibility"] == "hidden";
    let Some(success) = reply["success"].as_bool() else {
        return Err(ToolError::new(
            "malformed_response",
            "The extension replied, but the reply could not be read. The operation may already have completed; inspect the browser state before retrying.",
            "inspect_error",
        ));
    };
    if success {
        return Ok(Reply {
            data: reply.get("data").filter(|d| !d.is_null()).cloned(),
            resolved_tab_id: reply["resolvedTabId"].as_u64(),
            page_hidden,
        });
    }
    Err(ToolError {
        code: reply["errorCode"]
            .as_str()
            .unwrap_or("extension_error")
            .to_owned(),
        message: reply["error"]
            .as_str()
            .unwrap_or("The browser extension failed.")
            .to_owned(),
        retryable: reply["retryable"].as_bool().unwrap_or(false),
        recovery_action: reply["recoveryAction"]
            .as_str()
            .unwrap_or("inspect_error")
            .to_owned(),
        page_hidden,
    })
}

struct HostConn {
    record: HostRecord,
    stream: Arc<Stream>,
    /// Held while writing a frame, so two requests never interleave bytes.
    write_lock: Mutex<()>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    next_id: AtomicU64,
    alive: AtomicBool,
}

/// Every host this server is connected to, keyed by host pid.
pub struct Bridge {
    /// Where host records are read from; `None` for [`paths::hosts_dir`].
    hosts_dir: Option<std::path::PathBuf>,
    identity: Mutex<ServerIdentity>,
    hosts: Mutex<HashMap<u32, Arc<HostConn>>>,
}

/// A connected host, as `status` reports it.
pub type HostSummary = HostRecord;

impl Bridge {
    /// A bridge with no connections yet; [`Bridge::refresh`] makes them.
    #[must_use]
    pub fn new(identity: ServerIdentity) -> Self {
        Self {
            hosts_dir: None,
            identity: Mutex::new(identity),
            hosts: Mutex::new(HashMap::new()),
        }
    }

    /// Records the MCP client's name for hosts connected from now on.
    pub async fn set_client(&self, client: String) {
        self.identity.lock().await.client = Some(client);
    }

    /// Reads the host records, connects to hosts not yet connected, and drops
    /// connections and records of hosts that have gone. Returns the connected
    /// hosts, sorted by handle.
    pub async fn refresh(&self) -> Vec<HostSummary> {
        let records = read_records(self.hosts_dir.as_deref());
        let mut hosts = self.hosts.lock().await;
        hosts.retain(|_, h| h.alive.load(Ordering::Relaxed));
        for (path, record) in records {
            if hosts.contains_key(&record.pid) {
                continue;
            }
            match self.connect(record.clone()).await {
                Ok(conn) => {
                    hosts.insert(record.pid, conn);
                }
                Err(e) => {
                    // Nothing listens there: the host died without cleaning up.
                    tracing::info!(
                        "removing the record of host {} ({}): {e}",
                        record.pid,
                        record.handle
                    );
                    let _ = fs::remove_file(path);
                }
            }
        }
        let mut list: Vec<_> = hosts.values().map(|h| h.record.clone()).collect();
        list.sort_by(|a, b| a.handle.cmp(&b.handle));
        list
    }

    /// The record of the connected host with profile handle `handle`.
    pub async fn record(&self, handle: &str) -> Option<HostRecord> {
        let hosts = self.hosts.lock().await;
        hosts
            .values()
            .find(|h| h.record.handle == handle)
            .map(|h| h.record.clone())
    }

    async fn connect(&self, record: HostRecord) -> std::io::Result<Arc<HostConn>> {
        let stream = Arc::new(ipc::connect(&record.endpoint).await?);
        let mut send = &*stream;
        let identity = self.identity.lock().await.clone();
        write_frame(
            &mut send,
            &json!({
                "type": "hello",
                "name": identity.name,
                "folder": identity.folder,
                "client": identity.client,
                "version": env!("TABDEPUTY_VERSION"),
            }),
        )
        .await?;
        match read_frame(&mut &*stream).await? {
            Some(w) if w["type"] == "welcome" => {}
            other => {
                return Err(std::io::Error::other(format!(
                    "expected welcome, got {other:?}"
                )));
            }
        }
        let conn = Arc::new(HostConn {
            record,
            stream: Arc::clone(&stream),
            write_lock: Mutex::new(()),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            alive: AtomicBool::new(true),
        });
        let reader_conn = Arc::clone(&conn);
        tokio::spawn(async move {
            let mut recv = &*stream;
            while let Ok(Some(message)) = read_frame(&mut recv).await {
                if message["type"] != "response" {
                    continue;
                }
                let Some(id) = message["id"].as_u64() else {
                    continue;
                };
                if let Some(tx) = reader_conn.pending.lock().await.remove(&id) {
                    let _ = tx.send(message);
                }
            }
            reader_conn.alive.store(false, Ordering::Relaxed);
            // Dropping the senders fails every call still waiting.
            reader_conn.pending.lock().await.clear();
        });
        Ok(conn)
    }

    /// Sends `method` to the host with handle `handle` and waits for the
    /// extension's answer.
    ///
    /// # Errors
    ///
    /// A [`ToolError`] when the host is unknown or gone, the call times out,
    /// or the extension reports a failure.
    pub async fn request(
        &self,
        handle: &str,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Reply, ToolError> {
        let conn = {
            let hosts = self.hosts.lock().await;
            hosts
                .values()
                .find(|h| h.record.handle == handle && h.alive.load(Ordering::Relaxed))
                .cloned()
        }
        .ok_or_else(|| {
            ToolError::new(
                "browser_not_connected",
                format!("No browser profile {handle} is connected."),
                "call_status",
            )
        })?;
        let id = conn.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        conn.pending.lock().await.insert(id, tx);
        let sent = {
            let _guard = conn.write_lock.lock().await;
            write_frame(
                &mut &*conn.stream,
                &json!({"type": "request", "id": id, "method": method, "params": params}),
            )
            .await
        };
        if let Err(e) = sent {
            conn.pending.lock().await.remove(&id);
            conn.alive.store(false, Ordering::Relaxed);
            return Err(ToolError::new(
                "browser_disconnected",
                format!("Lost the connection to {handle}: {e}"),
                "call_status",
            ));
        }
        let reply = match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => {
                return Err(ToolError::new(
                    "browser_disconnected",
                    format!("{handle} disconnected before answering."),
                    "call_status",
                ));
            }
            Err(_) => {
                conn.pending.lock().await.remove(&id);
                return Err(ToolError::new(
                    "timeout",
                    format!(
                        "{handle} did not answer within {:.1} s. The operation may already have run; check the page before repeating it.",
                        timeout.as_secs_f64()
                    ),
                    "retry",
                )
                .retryable());
            }
        };
        decode_response(&reply)
    }
}

pub(crate) fn read_records(dir: Option<&std::path::Path>) -> Vec<(std::path::PathBuf, HostRecord)> {
    let Ok(dir) = dir.map_or_else(paths::hosts_dir, |d| Ok(d.to_owned())) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .filter_map(|p| {
            let record = serde_json::from_slice(&fs::read(&p).ok()?).ok()?;
            Some((p, record))
        })
        .collect()
}

/// A fake host for tests: a real pipe or socket, and a record pointing at
/// it, answering each request with what a closure returns.
#[cfg(test)]
pub mod testing {
    use std::{
        path::{Path, PathBuf},
        sync::{Arc, Mutex as StdMutex},
    };

    use serde_json::Value;

    use interprocess::local_socket::traits::tokio::Listener as _;

    use super::{Bridge, HostRecord, ServerIdentity, read_frame, write_frame};
    use crate::ipc;

    /// Answers `(method, params)` with the response fields.
    pub type Handler = Arc<dyn Fn(&str, &Value) -> Value + Send + Sync>;

    /// Every request a fake host received, in order.
    pub type Log = Arc<StdMutex<Vec<(String, Value)>>>;

    /// A fresh directory for host records.
    pub fn records_dir() -> PathBuf {
        // Tests run at once, and Windows' clock ticks in 100 ns steps.
        static COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos())
            .wrapping_add(u128::from(count) << 20);
        // Short: the sockets inside must fit `sun_path`, and macOS's temp
        // directory is already about 50 bytes long.
        let low = nanos & 0xffff_ffff;
        let dir = std::env::temp_dir().join(format!("th-{}-{low:x}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A bridge that reads host records from `dir`.
    pub fn bridge(dir: &Path) -> Bridge {
        let mut bridge = Bridge::new(ServerIdentity {
            name: Some("test".into()),
            folder: String::new(),
            client: None,
        });
        bridge.hosts_dir = Some(dir.to_owned());
        bridge
    }

    /// Starts a host for profile `handle`, recorded in `dir` under `pid`.
    pub fn fake_host(dir: &Path, pid: u32, handle: &str, handler: Handler) -> Log {
        let endpoint = ipc::new_endpoint_name(dir);
        let listener = ipc::listen(&endpoint).unwrap();
        let record = HostRecord {
            pid,
            endpoint,
            handle: handle.to_owned(),
            browser: "chrome".into(),
            browser_version: "1".into(),
            profile_name: None,
            extension_version: "0".into(),
            host_version: "0".into(),
        };
        std::fs::write(
            dir.join(format!("{pid}.json")),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        let log = Log::default();
        let host_log = Arc::clone(&log);
        tokio::spawn(async move {
            while let Ok(conn) = listener.accept().await {
                let (handler, log) = (Arc::clone(&handler), Arc::clone(&host_log));
                tokio::spawn(async move {
                    let _hello = read_frame(&mut &conn).await;
                    let welcome = serde_json::json!({"type": "welcome"});
                    write_frame(&mut &conn, &welcome).await.unwrap();
                    while let Ok(Some(request)) = read_frame(&mut &conn).await {
                        let method = request["method"].as_str().unwrap_or_default();
                        log.lock()
                            .unwrap()
                            .push((method.to_owned(), request["params"].clone()));
                        let mut response = handler(method, &request["params"]);
                        response["type"] = "response".into();
                        response["id"] = request["id"].clone();
                        if write_frame(&mut &conn, &response).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        log
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    #[test]
    fn decodes_a_success() {
        let reply = decode_response(&json!({
            "success": true, "data": "{\"a\":1}", "resolvedTabId": 42, "pageVisibility": "hidden",
        }))
        .unwrap();
        assert_eq!(
            reply,
            Reply {
                data: Some(json!("{\"a\":1}")),
                resolved_tab_id: Some(42),
                page_hidden: true,
            }
        );
        let bare = decode_response(&json!({"success": true, "data": null, "resolvedTabId": null}));
        assert_eq!(bare, Ok(Reply::default()));
    }

    #[test]
    fn decodes_a_failure() {
        let error = decode_response(&json!({
            "success": false, "error": "Covered", "errorCode": "target_covered",
            "retryable": true, "recoveryAction": "retry",
        }))
        .unwrap_err();
        assert_eq!(
            (error.code.as_str(), error.message.as_str(), error.retryable),
            ("target_covered", "Covered", true)
        );
        assert_eq!(error.recovery_action, "retry");
        let bare = decode_response(&json!({"success": false})).unwrap_err();
        assert_eq!(
            (bare.code.as_str(), bare.recovery_action.as_str()),
            ("extension_error", "inspect_error")
        );
        let malformed = decode_response(&json!({"result": {}})).unwrap_err();
        assert_eq!(malformed.code, "malformed_response");
    }

    #[tokio::test]
    async fn a_request_reaches_a_host_and_its_answer_is_decoded() {
        let dir = testing::records_dir();
        let log = testing::fake_host(
            &dir,
            1,
            "b1",
            Arc::new(|method, _| match method {
                "snapshot" => json!({"success": true, "data": "tree", "resolvedTabId": 7}),
                _ => json!({"success": false, "error": "Unknown action", "errorCode": "unknown"}),
            }),
        );
        let bridge = testing::bridge(&dir);
        assert_eq!(bridge.refresh().await.len(), 1);
        let reply = bridge
            .request(
                "b1",
                "snapshot",
                json!({"maxNodes": 5}),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert_eq!(reply.data, Some(json!("tree")));
        assert_eq!(reply.resolved_tab_id, Some(7));
        let error = bridge
            .request("b1", "nope", json!({}), Duration::from_secs(5))
            .await
            .unwrap_err();
        assert_eq!(error.code, "unknown");
        let missing = bridge
            .request("b2", "snapshot", json!({}), Duration::from_secs(5))
            .await
            .unwrap_err();
        assert_eq!(missing.code, "browser_not_connected");
        assert_eq!(
            log.lock().unwrap()[0],
            ("snapshot".to_owned(), json!({"maxNodes": 5}))
        );
        let _ = fs::remove_dir_all(dir);
    }
}
