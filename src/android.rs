//! What the tabdeputy Android app calls, through Java's native interface (JNI):
//! the app runs `tabdeputy serve` in its own process, as a foreground service,
//! instead of the user running it in Termux.
//!
//! Each `Java_com_zomp_tabdeputy_Native_*` function is a static native method of
//! the app's `com.zomp.tabdeputy.Native` class; the name is how the JVM finds it,
//! as a P/Invoke entry point is found by name. Errors come back as strings
//! rather than Java exceptions, as the app only shows them.

use std::{path::PathBuf, sync::Mutex};

use jni::{
    EnvUnowned,
    errors::ThrowRuntimeExAndDefault,
    objects::{JClass, JString},
};

use crate::{bridge, mcp_http, paths, serve, update};

/// The running `serve`, as the runtime its tasks run on. Dropping it stops
/// them.
static RUNNING: Mutex<Option<tokio::runtime::Runtime>> = Mutex::new(None);

/// Starts `serve`, with MCP over HTTPS on `mcp_port` (none if 0) and, with
/// `plain_http`, unencrypted HTTP on a VPN (or with `any_network`, anywhere),
/// keeping its files in `data_dir`. Stops a `serve` already running first. Returns an
/// empty string, or why it could not start.
#[expect(
    unsafe_code,
    reason = "the JVM finds a native method by its unmangled name"
)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_zomp_tabdeputy_Native_start<'caller>(
    mut env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    data_dir: JString<'caller>,
    port: i32,
    mcp_port: i32,
    plain_http: bool,
    any_network: bool,
) -> JString<'caller> {
    env.with_env(|env| -> jni::errors::Result<_> {
        let data_dir = PathBuf::from(data_dir.try_to_string(env)?);
        let error = start(data_dir, port, mcp_port, plain_http, any_network)
            .map_or_else(|e| format!("{e:#}"), |()| String::new());
        JString::from_str(env, error)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// Stops `serve`, if it is running.
#[expect(
    unsafe_code,
    reason = "the JVM finds a native method by its unmangled name"
)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_zomp_tabdeputy_Native_stop<'caller>(
    mut env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
) {
    env.with_env(|_| -> jni::errors::Result<()> {
        stop();
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>();
}

/// tabdeputy's version, as `tabdeputy --version` prints it.
#[expect(
    unsafe_code,
    reason = "the JVM finds a native method by its unmangled name"
)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_zomp_tabdeputy_Native_version<'caller>(
    mut env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
) -> JString<'caller> {
    env.with_env(|env| JString::from_str(env, env!("TABDEPUTY_VERSION")))
        .resolve::<ThrowRuntimeExAndDefault>()
}

/// The addresses an agent on another device can use, one per line: this
/// device's addresses on a VPN, or with `any_network`, all of them.
#[expect(
    unsafe_code,
    reason = "the JVM finds a native method by its unmangled name"
)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_zomp_tabdeputy_Native_addresses<'caller>(
    mut env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    any_network: bool,
) -> JString<'caller> {
    env.with_env(|env| {
        let lines = mcp_http::agent_addresses(any_network)
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        JString::from_str(env, lines)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// The browsers connected to `serve`, as a JSON array of host records.
#[expect(
    unsafe_code,
    reason = "the JVM finds a native method by its unmangled name"
)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_zomp_tabdeputy_Native_browsers<'caller>(
    mut env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
) -> JString<'caller> {
    env.with_env(|env| {
        let records: Vec<_> = bridge::read_records(None)
            .into_iter()
            .map(|(_, record)| record)
            .collect();
        let json = serde_json::to_string(&records).unwrap_or_else(|_| "[]".to_owned());
        JString::from_str(env, json)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// The app in a release's `SHA256SUMS`, if it is newer than this one, as a
/// JSON object with its file name, version and SHA-256; otherwise an empty
/// string. The app downloads the file itself, as tabdeputy has no HTTP client.
#[expect(
    unsafe_code,
    reason = "the JVM finds a native method by its unmangled name"
)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_zomp_tabdeputy_Native_newerApk<'caller>(
    mut env: EnvUnowned<'caller>,
    _class: JClass<'caller>,
    sums: JString<'caller>,
) -> JString<'caller> {
    env.with_env(|env| -> jni::errors::Result<_> {
        let sums = sums.try_to_string(env)?;
        let json = update::newer_apk(&sums, env!("TABDEPUTY_VERSION"))
            .and_then(|apk| serde_json::to_string(&apk).ok())
            .unwrap_or_default();
        JString::from_str(env, json)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

fn start(
    data_dir: PathBuf,
    port: i32,
    mcp_port: i32,
    plain_http: bool,
    any_network: bool,
) -> anyhow::Result<()> {
    paths::set_data_dir(data_dir);
    stop();
    let port = u16::try_from(port)?;
    let mcp = match u16::try_from(mcp_port)? {
        0 => None,
        port => Some(mcp_http::Options {
            port,
            plain_http,
            any_network,
            new_token: false,
            new_certificate: false,
        }),
    };
    let runtime = tokio::runtime::Runtime::new()?;
    let bound = runtime.block_on(serve::bind(port, false, mcp))?;
    runtime.spawn(async move {
        if let Err(e) = bound.run().await {
            tracing::error!("tabdeputy serve stopped: {e:#}");
        }
    });
    *RUNNING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(runtime);
    Ok(())
}

fn stop() {
    let running = RUNNING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take();
    // Waits for the tasks to drop their listeners, so a restart can take the
    // same ports again.
    if let Some(runtime) = running {
        runtime.shutdown_timeout(std::time::Duration::from_secs(2));
    }
}
