//! One handler per tool, and the steps they share: the post-action wait,
//! trace and snapshot, and `run_steps`. Ported from `MCPSafari`'s
//! `SafariMCPServer.swift`.

use std::{fmt::Write as _, sync::Arc, time::Duration};

use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Map, Value, json};
use tokio::time::Instant;

use crate::bridge::ToolError;

use super::{
    CallCtx, Sent, Tools,
    args::{Args, InputError, optional_string},
    files,
    handle::TabHandle,
    lock, no_browser, no_browser_hint, on_android,
    params::{self, Params, WaitRequest},
    pinned,
    recording::{self, Recording},
    result::{
        Decoding, access_note, batch_failure, failure, failure_after_action, failure_of,
        find_structured, input_failure, response_text, simple_failure, structured_payload, success,
        text,
    },
    run_steps::Plan,
    screenshot,
};

/// A trace started for an action.
struct TraceSession {
    id: String,
    duration: f64,
    /// The tab `start_trace` resolved: the trace lives there.
    tab: Option<TabHandle>,
}

/// What [`Tools::dispatch_one`] and friends return: a result, or a failure
/// with nothing else to report.
type Outcome = Result<CallToolResult, ToolError>;

impl Tools {
    /// Runs any tool but `run_steps`.
    pub(super) async fn dispatch_one(&self, ctx: &CallCtx, tool: &str, args: &Args) -> Outcome {
        let input = |e: super::args::InputError| input_failure(&e);
        match tool {
            "status" => Ok(self.status().await),
            "tabs_context" => self.tabs_context(args).await,
            "tabs_create" => self.tabs_create(ctx, args).await,
            "close_tab" => self.close_tab(ctx, args).await,
            "select_tab" => self.select_tab(ctx, args).await,
            "navigate" => {
                let params = params::navigate_params(args).map_err(input)?;
                let sent = self.send(ctx, "navigate", args, params, None).await;
                Ok(self.result_after_action(ctx, sent, args, None).await)
            }
            "read_page" => {
                let params = params::read_page_params(args).map_err(input)?;
                let decoding = if args.get("format").and_then(Value::as_str) == Some("snapshot") {
                    Decoding::Containers
                } else {
                    Decoding::Text
                };
                let sent = self.send(ctx, "read_page", args, params, None).await;
                Ok(text_result(sent, "page", decoding))
            }
            "snapshot" => {
                let params = params::snapshot_params(args).map_err(input)?;
                let sent = self.send(ctx, "snapshot", args, params, None).await;
                Ok(text_result(sent, "snapshot", Decoding::Containers))
            }
            "find" => {
                let params = params::find_params(args).map_err(input)?;
                let sent = self.send(ctx, "find", args, params, None).await?;
                let data = sent.reply.data.as_ref();
                Ok(success(
                    vec![text(response_text(data))],
                    find_structured(data),
                ))
            }
            "click" | "type_text" | "select_option" | "scroll" | "press_key" | "hover" | "drag" => {
                Ok(self.interaction(ctx, tool, args, Params::new()).await)
            }
            "upload_file" | "drop_file" => self.file_action(ctx, tool, args).await,
            "form_input" => {
                let fields = params::form_input_fields(args).map_err(input)?;
                let params = Params::from_iter([("fields".to_owned(), Value::Object(fields))]);
                Ok(self.action(ctx, "form_input", args, params).await)
            }
            "handle_dialog" => self.handle_dialog(ctx, args).await,
            "javascript_tool" => {
                let params = params::javascript_params(args).map_err(input)?;
                let sent = self.send(ctx, "javascript_tool", args, params, None).await;
                Ok(text_result(sent, "result", Decoding::Json))
            }
            "read_console" => {
                let params = params::read_console_params(args).map_err(input)?;
                let key = capture_key(&params, "messages");
                let sent = self.send(ctx, "read_console", args, params, None).await;
                Ok(text_result(sent, key, Decoding::Containers))
            }
            "read_network" => {
                let params = params::read_network_params(args).map_err(input)?;
                let key = capture_key(&params, "requests");
                let sent = self.send(ctx, "read_network", args, params, None).await;
                Ok(text_result(sent, key, Decoding::Containers))
            }
            "resize_window" => {
                let params = params::resize_window_params(args).map_err(input)?;
                let sent = self.send(ctx, "resize_window", args, params, None).await;
                Ok(text_result(sent, "window", Decoding::Containers))
            }
            "wait" => self.wait(ctx, args).await,
            "record_gif" => self.record_gif(ctx, args).await,
            "ask_human" => self.ask_human(ctx, args).await,
            "screenshot" => {
                let params = params::screenshot_params(args).map_err(input)?;
                screenshot::refuse_remote_path(args, self.local_files).map_err(input)?;
                let inline = args.get("inline").and_then(Value::as_bool) == Some(true);
                // Over HTTP the agent is on another computer, where a saved
                // file's path means nothing: the image comes back inline.
                let save = if inline || !self.local_files {
                    None
                } else {
                    Some(screenshot::destination(args, screenshot::Image::Png).map_err(input)?)
                };
                let sent = self.send(ctx, "screenshot", args, params, None).await;
                Ok(screenshot_result(sent, save.as_deref()))
            }
            _ => Err(ToolError::new(
                "unknown_tool",
                format!("Unknown tool: {tool}"),
                "list_tools",
            )),
        }
    }

    async fn status(&self) -> CallToolResult {
        let hosts = self.bridge.refresh().await;
        let mut result = json!({
            "version": env!("TABDEPUTY_VERSION"),
            "browsers": hosts,
        });
        if hosts.is_empty() {
            result["hint"] = json!(no_browser_hint(on_android()));
        }
        let Value::Object(fields) = result else {
            unreachable!()
        };
        success(
            vec![text(
                serde_json::to_string_pretty(&fields).unwrap_or_default(),
            )],
            fields,
        )
    }

    /// Asks every connected profile for its tabs and returns one listing,
    /// each tab named by its handle. A profile that fails to answer is named
    /// rather than dropped, so a short listing is never mistaken for a
    /// complete one.
    async fn tabs_context(&self, args: &Args) -> Outcome {
        let only = optional_string("browser", args).map_err(|e| input_failure(&e))?;
        let hosts = self.bridge.refresh().await;
        if hosts.is_empty() {
            return Err(no_browser());
        }
        let hosts: Vec<_> = hosts
            .into_iter()
            .filter(|h| only.is_none_or(|b| b == h.handle))
            .collect();
        if hosts.is_empty() {
            return Err(ToolError::new(
                "browser_not_connected",
                format!(
                    "No browser profile {} is connected.",
                    only.unwrap_or_default()
                ),
                "call_status",
            ));
        }
        let mut tabs = Vec::new();
        let mut failures = Vec::new();
        for host in &hosts {
            let reply = self
                .bridge
                .request(
                    &host.handle,
                    "tabs_query",
                    json!({}),
                    Duration::from_secs_f64(super::DEFAULT_TIMEOUT),
                )
                .await;
            let listing = match reply {
                Ok(reply) => parse_json(reply.data.as_ref()),
                Err(e) => {
                    failures.push(format!("{}: {}", host.handle, e.message));
                    continue;
                }
            };
            let Some(Value::Array(listing)) = listing else {
                failures.push(format!("{}: unreadable tab listing", host.handle));
                continue;
            };
            for mut tab in listing {
                if let Some(id) = tab["id"].as_u64() {
                    tab["id"] = json!(format!("{}t{id}", host.handle));
                }
                tab["browser"] = json!(host.handle);
                tabs.push(tab);
            }
        }
        if tabs.is_empty() && !failures.is_empty() {
            return Err(ToolError::new(
                "extension_error",
                format!(
                    "No browser profile returned its tabs. {}",
                    failures.join("; ")
                ),
                "retry",
            )
            .retryable());
        }
        let mut content = vec![text(Value::Array(tabs.clone()).to_string())];
        if let Some(note) = access_note(&tabs) {
            content.push(text(note));
        }
        if !failures.is_empty() {
            content.push(text(format!(
                "Tabs are missing from {} profile(s): {}",
                failures.len(),
                failures.join("; ")
            )));
        }
        Ok(success(
            content,
            Map::from_iter([
                ("tabs".to_owned(), Value::Array(tabs)),
                ("browserFailures".to_owned(), json!(failures)),
            ]),
        ))
    }

    async fn tabs_create(&self, ctx: &CallCtx, args: &Args) -> Outcome {
        let params = params::tabs_create_params(args).map_err(|e| input_failure(&e))?;
        // A named tab only says which window gets the new tab, so it goes as a
        // parameter, not through `send`: that would report it as the tab acted
        // on and pin a batch's later steps to it, and it is likely the user's.
        // With none, the profile is still chosen here, since the new tab's
        // handle needs it.
        let named = TabHandle::resolve(args.get("tabId")).map_err(|e| input_failure(&e))?;
        let mut params = params;
        let browser = if let Some(h) = named {
            params.insert("tabId".into(), json!(h.tab));
            self.bridge.refresh().await;
            h.browser
        } else {
            self.resolve_browser(ctx).await?
        };
        let sent = self.send_to(ctx, browser, "tabs_create", params).await;
        Ok(tab_result(sent, browser))
    }

    async fn close_tab(&self, ctx: &CallCtx, args: &Args) -> Outcome {
        let handle =
            params::required_tab_handle(args, "close_tab").map_err(|e| input_failure(&e))?;
        self.send(ctx, "tabs_close", args, Params::new(), None)
            .await?;
        // The extension names the tab by its own number; the caller used the
        // handle.
        Ok(success(
            vec![text(format!("Closed tab {handle}"))],
            Map::from_iter([(
                "tab".to_owned(),
                json!({"id": handle.to_string(), "closed": true}),
            )]),
        ))
    }

    async fn select_tab(&self, ctx: &CallCtx, args: &Args) -> Outcome {
        let handle =
            params::required_tab_handle(args, "select_tab").map_err(|e| input_failure(&e))?;
        let params = params::select_tab_params(args).map_err(|e| input_failure(&e))?;
        let sent = self.send(ctx, "select_tab", args, params, None).await;
        if sent.is_ok() {
            // Pinning the tab pins its profile too, so later calls naming no
            // tab stay in the profile the caller chose.
            *lock(&self.pinned_browser) = Some(handle.browser);
        }
        Ok(tab_result(sent, handle.browser))
    }

    /// Sends to profile `browser` with no tab.
    async fn send_to(
        &self,
        ctx: &CallCtx,
        browser: u32,
        method: &str,
        params: Params,
    ) -> Result<Sent, ToolError> {
        let timeout = ctx.bridge_timeout(super::DEFAULT_TIMEOUT);
        let reply = self
            .bridge
            .request(
                &format!("b{browser}"),
                method,
                Value::Object(params),
                Duration::from_secs_f64(timeout),
            )
            .await?;
        Ok(Sent { reply, tab: None })
    }

    /// With `action`, arms the next dialog as `handle_dialog`; without, only
    /// reads what is armed or captured, as `read_dialog`.
    async fn handle_dialog(&self, ctx: &CallCtx, args: &Args) -> Outcome {
        if optional_string("action", args)
            .map_err(|e| input_failure(&e))?
            .is_some()
        {
            return Ok(self
                .interaction(ctx, "handle_dialog", args, Params::new())
                .await);
        }
        let sent = self
            .send(ctx, "read_dialog", args, Params::new(), None)
            .await;
        Ok(self.result_after_action(ctx, sent, args, None).await)
    }

    async fn wait(&self, ctx: &CallCtx, args: &Args) -> Outcome {
        match params::wait_request(args).map_err(|e| input_failure(&e))? {
            WaitRequest::Duration(requested) => {
                let seconds = requested.min(ctx.remaining());
                tokio::time::sleep(Duration::from_secs_f64(seconds)).await;
                if seconds < requested {
                    return Err(ToolError::new(
                        "batch_timeout",
                        "run_steps reached its deadline while waiting",
                        "inspect_batch_result",
                    ));
                }
                Ok(success(
                    vec![text(format!("Waited {seconds} seconds"))],
                    Map::from_iter([("wait".to_owned(), json!({"seconds": seconds}))]),
                ))
            }
            WaitRequest::Condition {
                selector,
                text: wanted,
                timeout,
            } => {
                let wait = params::PostActionWait {
                    selector,
                    text: wanted,
                    timeout,
                };
                let (params, timeout) = wait.params(ctx.remaining());
                // The request outlives the page's own wait, so they don't race.
                let sent = self
                    .send(ctx, "wait", args, params, Some(timeout + 5.0))
                    .await;
                Ok(text_result(sent, "wait", Decoding::Containers))
            }
        }
    }

    /// An interaction: the caller's arguments forwarded, then the shared
    /// post-action steps.
    pub(super) async fn interaction(
        &self,
        ctx: &CallCtx,
        method: &str,
        args: &Args,
        extra: Params,
    ) -> CallToolResult {
        let mut params = params::interaction_params(args);
        params.extend(extra);
        self.action(ctx, method, args, params).await
    }

    /// Starts a trace if asked, sends the action to the tab the trace is on,
    /// then runs the post-action steps.
    async fn action(
        &self,
        ctx: &CallCtx,
        method: &str,
        args: &Args,
        params: Params,
    ) -> CallToolResult {
        let trace = match self.start_trace_if_needed(ctx, args).await {
            Ok(trace) => trace,
            Err(e) => return simple_failure(&e),
        };
        let args = pinned(args, trace.as_ref().and_then(|t| t.tab));
        let sent = self.send(ctx, method, &args, params, None).await;
        // Firefox answers a trusted call with a plan for real input.
        let sent = match sent {
            Ok(sent) => self.carry_out_native(ctx, method, sent).await,
            Err(e) => Err(e),
        };
        self.result_after_action(ctx, sent, &args, trace).await
    }

    /// The action's own answer, then the post-action wait, the end of the
    /// trace and the snapshot, all on the tab the action went to. The trace
    /// is stopped here, once, however the call ends.
    async fn result_after_action(
        &self,
        ctx: &CallCtx,
        sent: Result<Sent, ToolError>,
        args: &Args,
        trace: Option<TraceSession>,
    ) -> CallToolResult {
        let mut content = Vec::new();
        let mut details = Map::new();
        let sent = match sent {
            Ok(sent) => sent,
            Err(e) => {
                content.push(text(&e.message));
                if let Some(trace) = &trace {
                    self.stop_trace(ctx, trace, args, false, &mut content, &mut details)
                        .await;
                }
                return failure(&e, Some(content), details);
            }
        };
        let args = pinned(args, sent.tab);
        let data = sent.reply.data.as_ref();
        content.push(text(response_text(data)));
        details.insert(
            "result".into(),
            structured_payload(data, Decoding::Containers),
        );

        // A step after the action can fail when the action did not. The
        // failure carries what was gathered, and is never retryable, since
        // the action happened.
        let wait = match params::post_action_wait(&args) {
            Ok(wait) => wait,
            Err(e) => return failure(&input_failure(&e), Some(content), details),
        };
        if let Some(wait) = wait {
            let (params, timeout) = wait.params(ctx.remaining());
            match self
                .send(ctx, "wait", &args, params, Some(timeout + 5.0))
                .await
            {
                Ok(w) => {
                    content.push(text(response_text(w.reply.data.as_ref())));
                    details.insert(
                        "wait".into(),
                        structured_payload(w.reply.data.as_ref(), Decoding::Containers),
                    );
                }
                Err(e) => {
                    content.push(text(&e.message));
                    if let Some(trace) = &trace {
                        self.stop_trace(ctx, trace, &args, false, &mut content, &mut details)
                            .await;
                    }
                    return failure(&failure_after_action(e), Some(content), details);
                }
            }
        }

        if let Some(trace) = &trace
            && let Some(e) = self
                .stop_trace(ctx, trace, &args, true, &mut content, &mut details)
                .await
        {
            return failure(&failure_after_action(e), Some(content), details);
        }

        if args.get("includeSnapshot").and_then(Value::as_bool) == Some(true)
            && let Err(e) = self
                .append_snapshot(ctx, &args, &mut content, &mut details)
                .await
        {
            return failure(&failure_after_action(e), Some(content), details);
        }
        success(content, details)
    }

    async fn append_snapshot(
        &self,
        ctx: &CallCtx,
        args: &Args,
        content: &mut Vec<ContentBlock>,
        details: &mut Map<String, Value>,
    ) -> Result<(), ToolError> {
        match self.send(ctx, "snapshot", args, Params::new(), None).await {
            Ok(s) => {
                let data = s.reply.data.as_ref();
                content.push(text(format!(
                    "--- Page Snapshot ---\n{}",
                    response_text(data)
                )));
                details.insert(
                    "snapshot".into(),
                    structured_payload(data, Decoding::Containers),
                );
                Ok(())
            }
            Err(e) => {
                content.push(text(format!("--- Page Snapshot ---\n{}", e.message)));
                Err(e)
            }
        }
    }

    /// Starts the trace `args` ask for. Every option was validated before,
    /// so a bad one cannot leave a trace running.
    async fn start_trace_if_needed(
        &self,
        ctx: &CallCtx,
        args: &Args,
    ) -> Result<Option<TraceSession>, ToolError> {
        let Some(options) = params::trace_options(args).map_err(|e| input_failure(&e))? else {
            return Ok(None);
        };
        let mut params = Params::new();
        if let Some(types) = options.event_types {
            params.insert("eventTypes".into(), json!(types));
        }
        let sent = self.send(ctx, "start_trace", args, params, None).await?;
        let id = sent
            .reply
            .data
            .as_ref()
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                ToolError::new(
                    "extension_error",
                    "The browser extension did not return an id for the trace it started.",
                    "inspect_error",
                )
            })?;
        Ok(Some(TraceSession {
            id: id.to_owned(),
            duration: options.duration,
            tab: sent.tab,
        }))
    }

    /// Ends `trace` and adds what it caught. Returns the stop's own failure;
    /// never fails the call by itself.
    async fn stop_trace(
        &self,
        ctx: &CallCtx,
        trace: &TraceSession,
        args: &Args,
        wait_for_duration: bool,
        content: &mut Vec<ContentBlock>,
        details: &mut Map<String, Value>,
    ) -> Option<ToolError> {
        // The trace lives on the tab it started on, whatever tab the rest of
        // the call went to.
        let mut args = args.clone();
        if let Some(tab) = trace.tab {
            args.insert("tabId".into(), json!(tab.to_string()));
        }
        if wait_for_duration && trace.duration > 0.0 {
            let seconds = trace.duration.min(ctx.remaining());
            tokio::time::sleep(Duration::from_secs_f64(seconds)).await;
        }
        let params = Params::from_iter([("id".to_owned(), json!(trace.id))]);
        match self.send(ctx, "stop_trace", &args, params, None).await {
            Ok(s) => {
                let data = s.reply.data.as_ref();
                content.push(text(format!("--- Page Trace ---\n{}", response_text(data))));
                details.insert(
                    "trace".into(),
                    structured_payload(data, Decoding::Containers),
                );
                None
            }
            Err(e) => {
                content.push(text(format!(
                    "--- Page Trace ---\nFailed to stop trace: {}",
                    e.message
                )));
                Some(e)
            }
        }
    }

    /// Runs a validated batch. Steps that name no tab act on the first tab
    /// the batch resolved, even if the selection moves meanwhile. The caller
    /// holds the action lock for the whole batch.
    pub(super) async fn run_steps(&self, ctx: &CallCtx, args: &Args) -> Outcome {
        let plan = Plan::new(args).map_err(|e| input_failure(&e))?;
        // A step's files are checked before any step acts, like its other
        // arguments. They are opened again when the step runs.
        for (index, step) in plan.steps.iter().enumerate() {
            if files::FILE_TOOLS.contains(&step.tool.as_str()) {
                files::open(&step.arguments, self.local_files).map_err(|e| {
                    input_failure(&InputError(format!("steps[{index}] ({}): {e}", step.tool)))
                })?;
            }
        }
        let batch = CallCtx {
            deadline: Some(Instant::now() + Duration::from_secs_f64(plan.timeout)),
            batch_pin: Some(Arc::default()),
            ..CallCtx::default()
        };
        let pin = batch.batch_pin.clone().unwrap_or_default();
        let trace = self.start_trace_if_needed(&batch, args).await?;
        let mut batch_args = args.clone();
        if let Some(tab) = trace.as_ref().and_then(|t| t.tab) {
            // The trace's tab is the batch's tab.
            lock(&pin).get_or_insert(tab);
            batch_args = pinned(&batch_args, Some(tab));
        }

        let (results, mut content, failed) = self.run_plan_steps(&batch, &plan).await;
        // Later requests of the batch go to the tab its steps resolved.
        batch_args = pinned(&batch_args, *lock(&pin));

        let completed = failed.as_ref().map_or(plan.steps.len(), |(_, i)| *i);
        let mut details = Map::from_iter([
            ("results".to_owned(), Value::Array(results)),
            ("completedSteps".to_owned(), json!(completed)),
            (
                "failedStep".to_owned(),
                failed.as_ref().map_or(Value::Null, |(_, i)| json!(i)),
            ),
        ]);
        if let Some(tab) = *lock(&pin) {
            *lock(&ctx.acted_on) = Some(tab);
        }
        if let Some((e, _)) = failed {
            if let Some(trace) = &trace {
                self.stop_trace(
                    &batch,
                    trace,
                    &batch_args,
                    false,
                    &mut content,
                    &mut details,
                )
                .await;
            }
            return Ok(failure(
                &batch_failure(e, completed),
                Some(content),
                details,
            ));
        }
        // Every step ran, so a trace or snapshot failing now fails a batch
        // whose actions all happened.
        if let Some(trace) = &trace
            && let Some(e) = self
                .stop_trace(&batch, trace, &batch_args, true, &mut content, &mut details)
                .await
        {
            return Ok(failure(
                &batch_failure(e, completed),
                Some(content),
                details,
            ));
        }
        if args.get("includeSnapshot").and_then(Value::as_bool) == Some(true)
            && let Err(e) = self
                .append_snapshot(&batch, &batch_args, &mut content, &mut details)
                .await
        {
            return Ok(failure(
                &batch_failure(e, completed),
                Some(content),
                details,
            ));
        }
        Ok(success(content, details))
    }

    /// `record_gif`: starts a recording with its first frame, adds a frame,
    /// writes the GIF, or drops the recording.
    async fn record_gif(&self, ctx: &CallCtx, args: &Args) -> Outcome {
        let request = params::record_gif_request(args).map_err(|e| input_failure(&e))?;
        let running = |action: &str| {
            ToolError::new(
                "no_recording",
                format!("No recording is on to {action}: start one with action start."),
                "fix_input",
            )
        };
        match request.action {
            "start" => {
                if let Some(tab) = lock(&self.recording).as_ref().map(|r| r.tab) {
                    return Err(ToolError::new(
                        "recording_on",
                        format!("{tab} is already being recorded: stop or discard that first."),
                        "fix_input",
                    ));
                }
                // The first frame also checks that this tab can be captured.
                let (tab, png) = self.capture_frame(ctx, args, request.scale).await?;
                *lock(&self.recording) = Some(Recording::new(tab, request.scale, png));
                Ok(success(
                    vec![text(format!(
                        "Recording {tab}. Each action on this tab, and each run_steps step, adds \
                         a frame (at most {}); action frame adds one now, and action stop saves \
                         the GIF.",
                        recording::MAX_FRAMES
                    ))],
                    Map::from_iter([(
                        "recording".to_owned(),
                        json!({"tabId": tab.to_string(), "frames": 1}),
                    )]),
                ))
            }
            "frame" => {
                let (tab, scale) = lock(&self.recording)
                    .as_ref()
                    .map(|r| (r.tab, r.scale))
                    .ok_or_else(|| running("add a frame to"))?;
                let tab_args = pinned(&Args::new(), Some(tab));
                let (_, png) = self.capture_frame(ctx, &tab_args, scale).await?;
                let mut guard = lock(&self.recording);
                let recording = guard.as_mut().ok_or_else(|| running("add a frame to"))?;
                recording.add(png);
                let frames = recording.frames.len();
                drop(guard);
                Ok(success(
                    vec![text(format!(
                        "{} of {tab} so far.",
                        recording::frames(frames)
                    ))],
                    Map::from_iter([(
                        "recording".to_owned(),
                        json!({"tabId": tab.to_string(), "frames": frames}),
                    )]),
                ))
            }
            "discard" => {
                let recording = lock(&self.recording)
                    .take()
                    .ok_or_else(|| running("discard"))?;
                Ok(success(
                    vec![text(format!(
                        "Discarded the recording of {} ({}).",
                        recording.tab,
                        recording::frames(recording.frames.len())
                    ))],
                    Map::new(),
                ))
            }
            _ => self.save_recording(args, request.frame_delay),
        }
    }

    /// `record_gif` with action stop: ends the recording and writes the GIF.
    fn save_recording(&self, args: &Args, frame_delay: f64) -> Outcome {
        let running = ToolError::new(
            "no_recording",
            "No recording is on to stop: start one with action start.",
            "fix_input",
        );
        screenshot::refuse_remote_path(args, self.local_files).map_err(|e| input_failure(&e))?;
        // Over HTTP the GIF comes back in the result, as a screenshot does.
        let path = if self.local_files {
            Some(
                screenshot::destination(args, screenshot::Image::Gif)
                    .map_err(|e| input_failure(&e))?,
            )
        } else {
            None
        };
        let recording = lock(&self.recording).take().ok_or(running)?;
        let saved =
            recording::encode(&recording.frames, frame_delay).and_then(|(gif, width, height)| {
                if let Some(path) = &path {
                    screenshot::write(path, &gif)?;
                }
                Ok((gif, width, height))
            });
        let (gif, width, height) = match saved {
            Ok(saved) => saved,
            Err(e) => {
                return Err(ToolError::new(
                    "write_failed",
                    format!("The recording couldn't be saved: {e:#}"),
                    "inspect_error",
                ));
            }
        };
        let bytes = gif.len();
        if path.is_none() && bytes > recording::INLINE_LIMIT {
            // Put the frames back rather than lose them: the agent decides
            // whether to discard them.
            let mut slot = lock(&self.recording);
            if slot.is_none() {
                *slot = Some(recording);
            }
            return Err(too_large_to_return(bytes));
        }
        let mut details = json!({
            "tabId": recording.tab.to_string(),
            "frames": recording.frames.len(),
            "width": width,
            "height": height,
            "bytes": bytes,
        });
        let mut message = match &path {
            Some(path) => {
                details["path"] = json!(path.display().to_string());
                format!(
                    "Saved {} ({width}x{height}) to {}",
                    recording::frames(recording.frames.len()),
                    path.display()
                )
            }
            None => format!(
                "Recorded {} ({width}x{height}); the GIF is in this result",
                recording::frames(recording.frames.len())
            ),
        };
        if recording.skipped > 0 {
            details["skippedFrames"] = json!(recording.skipped);
            let _ = write!(
                message,
                "; {} later left out, past the limit of {}",
                recording::frames(recording.skipped),
                recording::MAX_FRAMES
            );
        }
        if !recording.failures.is_empty() {
            details["failedFrames"] = json!(recording.failures);
            let _ = write!(
                message,
                "; {} couldn't be taken (see failedFrames)",
                recording::frames(recording.failures.len())
            );
        }
        let mut content = vec![text(message), text(details.to_string())];
        if path.is_none() {
            use base64::Engine as _;
            content.insert(
                0,
                ContentBlock::image(
                    base64::engine::general_purpose::STANDARD.encode(&gif),
                    "image/gif",
                ),
            );
        }
        Ok(success(
            content,
            Map::from_iter([("recording".to_owned(), details)]),
        ))
    }

    /// A screenshot of the tab `args` names, shrunk by `scale`, as PNG
    /// bytes, with the tab it resolved.
    async fn capture_frame(
        &self,
        ctx: &CallCtx,
        args: &Args,
        scale: f64,
    ) -> Result<(TabHandle, Vec<u8>), ToolError> {
        let params = Params::from_iter([
            ("padding".to_owned(), json!(16)),
            ("scale".to_owned(), json!(scale)),
        ]);
        let sent = self.send(ctx, "screenshot", args, params, None).await?;
        let image = parse_json(sent.reply.data.as_ref())
            .and_then(|d| d.get("image").and_then(Value::as_str).map(str::to_owned));
        let (Some(tab), Some(image)) = (sent.tab, image) else {
            return Err(ToolError::new(
                "malformed_response",
                "The extension's screenshot reply has no image or tab.",
                "inspect_error",
            ));
        };
        let png = screenshot::decode_png(&image)
            .map_err(|e| ToolError::new("malformed_response", format!("{e:#}"), "inspect_error"))?;
        Ok((tab, png))
    }

    /// Adds a frame to the recording if `acted_on` is the tab being
    /// recorded. A frame that can't be taken is noted for `stop` rather
    /// than failing the action, which has already happened.
    pub(super) async fn record_frame_after(&self, acted_on: Option<TabHandle>) {
        let Some((tab, scale)) = lock(&self.recording).as_ref().map(|r| (r.tab, r.scale)) else {
            return;
        };
        if acted_on != Some(tab) {
            return;
        }
        let tab_args = pinned(&Args::new(), Some(tab));
        let frame = self
            .capture_frame(&CallCtx::default(), &tab_args, scale)
            .await;
        if let Some(recording) = lock(&self.recording).as_mut().filter(|r| r.tab == tab) {
            match frame {
                Ok((_, png)) => recording.add(png),
                Err(e) => recording.failures.push(e.message),
            }
        }
    }

    /// Runs the steps of `plan` in order until one fails or the batch runs
    /// out of time. Returns each step's result, the combined content, and
    /// the failure with the index of the step it stopped at.
    async fn run_plan_steps(
        &self,
        batch: &CallCtx,
        plan: &Plan,
    ) -> (Vec<Value>, Vec<ContentBlock>, Option<(ToolError, usize)>) {
        let mut results = Vec::new();
        let mut content = Vec::new();
        let mut failed: Option<(ToolError, usize)> = None;
        for (index, step) in plan.steps.iter().enumerate() {
            if batch.remaining() <= 0.0 {
                let e = ToolError::new(
                    "batch_timeout",
                    format!(
                        "run_steps reached its {}-second deadline before step {index}",
                        plan.timeout
                    ),
                    "inspect_batch_result",
                );
                failed = Some((e, index));
                break;
            }
            let step_args = pinned(
                &step.arguments,
                batch.batch_pin.as_deref().and_then(|p| *lock(p)),
            );
            let step_ctx = batch.step();
            let mut result = self
                .dispatch_one(&step_ctx, &step.tool, &step_args)
                .await
                .unwrap_or_else(|e| simple_failure(&e));
            super::finish(&step_ctx, &mut result);
            let acted_on = *lock(&step_ctx.acted_on);
            self.record_frame_after(acted_on).await;
            content.push(text(format!("--- Step {index}: {} ---", step.tool)));
            content.extend(result.content.iter().cloned());
            let mut serialized = serde_json::to_value(&result).unwrap_or_default();
            if let Value::Object(fields) = &mut serialized {
                fields.remove("resultType");
            }
            results.push(json!({"index": index, "tool": step.tool, "result": serialized}));
            if result.is_error == Some(true) {
                failed = Some((failure_of(&result, index, &step.tool), index));
                break;
            }
        }
        (results, content, failed)
    }
}

/// `data` parsed as JSON, if it is JSON text or already JSON.
pub(super) fn parse_json(data: Option<&Value>) -> Option<Value> {
    match data? {
        Value::String(s) => serde_json::from_str(s).ok(),
        other => Some(other.clone()),
    }
}

/// The PNG as an image block, and what came with it (viewport, target, clip)
/// as text and under `screenshot`.
fn screenshot_result(
    sent: Result<Sent, ToolError>,
    save: Option<&std::path::Path>,
) -> CallToolResult {
    let sent = match sent {
        Err(e) => return simple_failure(&e),
        Ok(sent) => sent,
    };
    let Some(Value::Object(mut details)) = parse_json(sent.reply.data.as_ref()) else {
        return text_result(Ok(sent), "screenshot", Decoding::Containers);
    };
    let Some(Value::String(image)) = details.remove("image") else {
        return simple_failure(&ToolError::new(
            "malformed_response",
            "The extension's screenshot reply has no image.",
            "inspect_error",
        ));
    };
    let Some(path) = save else {
        let details = Value::Object(details);
        return success(
            vec![
                ContentBlock::image(image, "image/png"),
                text(details.to_string()),
            ],
            Map::from_iter([("screenshot".to_owned(), details)]),
        );
    };
    if let Err(e) = screenshot::save(path, &image) {
        return simple_failure(&ToolError::new(
            "write_failed",
            format!("The screenshot was taken but couldn't be saved: {e:#}"),
            "fix_input",
        ));
    }
    details.insert("path".into(), json!(path.display().to_string()));
    let details = Value::Object(details);
    success(
        vec![
            text(format!("Saved screenshot to {}", path.display())),
            text(details.to_string()),
        ],
        Map::from_iter([("screenshot".to_owned(), details)]),
    )
}

/// A read's answer under `key`.
/// A read through the debugger answers with the recording's start and its
/// entries, an object, where the page capture answers with a list.
fn capture_key<'a>(params: &params::Params, list: &'a str) -> &'a str {
    if params.get("debugger") == Some(&Value::Bool(true)) {
        "capture"
    } else {
        list
    }
}

fn text_result(sent: Result<Sent, ToolError>, key: &str, decoding: Decoding) -> CallToolResult {
    match sent {
        Err(e) => simple_failure(&e),
        Ok(sent) => {
            let data = sent.reply.data.as_ref();
            success(
                vec![text(response_text(data))],
                Map::from_iter([(key.to_owned(), structured_payload(data, decoding))]),
            )
        }
    }
}

/// A tab the extension returned, with its id rewritten into a handle so the
/// only tab id a caller sees is one it can hand back.
fn tab_result(sent: Result<Sent, ToolError>, browser: u32) -> CallToolResult {
    let sent = match sent {
        Err(e) => return simple_failure(&e),
        Ok(sent) => sent,
    };
    let Some(Value::Object(mut tab)) = parse_json(sent.reply.data.as_ref()) else {
        return text_result(Ok(sent), "tab", Decoding::Containers);
    };
    if let Some(id) = tab.get("id").and_then(Value::as_u64) {
        tab.insert(
            "id".into(),
            json!(TabHandle { browser, tab: id }.to_string()),
        );
    }
    let tab = Value::Object(tab);
    let mut content = vec![text(tab.to_string())];
    if let Some(note) = access_note(std::slice::from_ref(&tab)) {
        content.push(text(note));
    }
    success(content, Map::from_iter([("tab".to_owned(), tab)]))
}

/// A GIF over [`recording::INLINE_LIMIT`], which a result over MCP over HTTP
/// can't carry.
fn too_large_to_return(bytes: usize) -> ToolError {
    ToolError::new(
        "too_large",
        format!(
            "The GIF is {:.1} MB, more than the {} MB a result can carry over MCP over HTTP. \
             The recording is still on: discard it, then record again with a smaller scale \
             (such as 0.5) or fewer steps.",
            recording::megabytes(bytes),
            recording::INLINE_LIMIT / (1024 * 1024)
        ),
        "fix_input",
    )
}
