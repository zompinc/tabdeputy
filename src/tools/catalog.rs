//! The advertised tool surface: names, descriptions, input schemas and
//! annotations, ported from `MCPSafari`'s `ToolCatalog.swift`, and the check
//! that holds every call to the schema it was advertised with.

use std::sync::LazyLock;

use rmcp::model::{Tool, ToolAnnotations};
use serde_json::{Map, Value, json};

use super::{
    args::{Args, InputError, as_integer, as_number},
    params::{DEBUGGER_NETWORK_TYPES, MAX_NETWORK_RESULTS, MAX_PAGE_CHARS, MAX_SNAPSHOT_NODES},
    run_steps::{ALLOWED_TOOLS, MAX_STEPS, MAX_TIMEOUT},
};

/// One advertised tool.
pub struct ToolDef {
    /// Tool name.
    pub name: &'static str,
    /// Description shown to the agent.
    pub description: &'static str,
    /// JSON Schema of the arguments.
    pub schema: Value,
    /// MCP annotations.
    pub annotations: ToolAnnotations,
}

impl ToolDef {
    /// Whether the tool changes nothing. Every other tool takes the server's
    /// action lock for the whole call.
    pub fn read_only(&self) -> bool {
        self.annotations.read_only_hint == Some(true)
    }

    /// As MCP describes it.
    pub fn to_tool(&self) -> Tool {
        let Value::Object(schema) = self.schema.clone() else {
            unreachable!("every schema is an object")
        };
        Tool::new(self.name, self.description, schema).with_annotations(self.annotations.clone())
    }
}

// Shared schema fragments, terse to keep tools/list small.

fn tab() -> Value {
    json!({"type": "string", "description": "Tab handle from tabs_context, such as b1t42 (default: the tab pinned with select_tab, else the active tab)"})
}
fn uid() -> Value {
    json!({"type": "string", "description": "Element UID from snapshot"})
}
fn sel() -> Value {
    json!({"type": "string", "description": "CSS selector"})
}
fn txt() -> Value {
    json!({"type": "string", "description": "Visible text to match"})
}
fn force() -> Value {
    json!({"type": "boolean", "description": "Dispatch even when another element covers the target"})
}
fn trusted() -> Value {
    json!({"type": "boolean", "description": "Real input events the page can't tell from a person's. Chromium sends them through its debugger. Firefox (Windows, and Linux on X11) uses the real mouse and keyboard: the tab must be in front, the call waits until the user has left them alone for 5 s, and shortcuts that act on the browser are refused. Top frame only; the user turns it on in tabhand's options. Use when a page ignores synthetic events."})
}
fn debugger_capture(what: &str) -> Value {
    json!({"type": "boolean", "description": format!("Read the tab's recording through the browser's debugger instead (Chromium only; the user turns it on in tabhand's options). {what} Recording starts with the first such call and stops 5 minutes after the last use; the browser shows its debugging bar meanwhile.")})
}
fn snap() -> Value {
    json!({"type": "boolean", "description": "Return snapshot after action"})
}
fn coord_x() -> Value {
    json!({"type": "number", "description": "Viewport x in CSS px; events dispatch at this exact point (overrides uid/selector/text)"})
}
fn coord_y() -> Value {
    json!({"type": "number", "description": "Viewport y in CSS px"})
}
fn string() -> Value {
    json!({"type": "string"})
}
fn boolean() -> Value {
    json!({"type": "boolean"})
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "callers build the value inline"
)]
fn object(properties: Value, required: &[&str]) -> Value {
    let mut schema = json!({"type": "object", "properties": properties});
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    schema
}

/// `properties` plus the post-action wait.
fn with_post_action_wait(mut properties: Value) -> Value {
    properties["waitForSelector"] =
        json!({"type": "string", "description": "Wait for CSS selector after action"});
    properties["waitForText"] =
        json!({"type": "string", "description": "Wait for visible text after action"});
    properties["waitTimeout"] =
        json!({"type": "number", "description": "Post-action wait timeout seconds (default: 10)"});
    properties
}

fn trace() -> Value {
    json!({"type": "boolean", "description": "Capture page trace events during and shortly after action"})
}
fn trace_duration() -> Value {
    json!({"type": "number", "description": "Seconds to continue trace capture after action and waits (default: 2, max: 30)"})
}
fn event_types() -> Value {
    json!({
        "type": "array",
        "items": {"type": "string", "minLength": 1},
        "description": "Exact trace event types to capture (for example dom.mutation, network.fetch, console.error); omitted captures all",
    })
}

/// `properties` plus the ways to name files.
fn file_properties(mut properties: Value) -> Value {
    properties["filePath"] =
        json!({"type": "string", "description": "Path of a file on this computer (~ expanded)"});
    properties["filePaths"] = json!({
        "type": "array",
        "items": {"type": "string", "minLength": 1},
        "description": "Paths of files on this computer, up to 10 and 512 MB per call",
    });
    properties["files"] = json!({
        "type": "array",
        "items": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "File name the page sees"},
                "data": {"type": "string", "description": "Contents in base64"},
                "mimeType": {"type": "string"},
            },
            "required": ["name", "data"],
        },
        "description": "The files themselves, instead of paths: up to 10 and 32 MB per call",
    });
    properties["mimeType"] = json!({"type": "string", "description": "MIME type for every file (default: from each file's name)"});
    properties
}

/// `properties` plus the post-action wait and trace.
fn with_action_options(properties: Value) -> Value {
    let mut properties = with_post_action_wait(properties);
    properties["trace"] = trace();
    properties["traceDuration"] = trace_duration();
    properties["eventTypes"] = event_types();
    properties
}

fn annotations(read_only: bool) -> ToolAnnotations {
    ToolAnnotations::new().read_only(read_only)
}

/// Every tool, in the order `tools/list` gives them.
pub static TOOLS: LazyLock<Vec<ToolDef>> = LazyLock::new(build);

/// The tool called `name`, if it is advertised.
pub fn find(name: &str) -> Option<&'static ToolDef> {
    TOOLS.iter().find(|t| t.name == name)
}

#[expect(
    clippy::too_many_lines,
    reason = "one declaration per tool, read top to bottom"
)]
fn build() -> Vec<ToolDef> {
    let none = ToolAnnotations::new();
    vec![
        ToolDef {
            name: "status",
            description: "Report this server's version and the connected browser profiles \
                (handle, browser, versions). Each profile's handle (b1, b2) is the prefix of its \
                tab handles. Needs no browser to be connected.",
            schema: object(json!({}), &[]),
            annotations: annotations(true).open_world(false),
        },
        // Tabs
        ToolDef {
            name: "tabs_context",
            description: "List open tabs in every connected browser profile, with handles such \
                as b1t42; pass a handle back as tabId. URL and title are shown only for sites \
                the user has granted; other tabs report access: not_granted.",
            schema: object(
                json!({"browser": {"type": "string", "description": "Only list tabs of this browser profile handle, such as b1"}}),
                &[],
            ),
            annotations: annotations(true).open_world(false),
        },
        ToolDef {
            name: "tabs_create",
            description: "Open a new tab. With a url, answers once the page has loaded. The tab \
                opens in the window of tabId, else of the tab pinned with select_tab, else in \
                the window in front. With newWindow, it opens in a new window of its own: use it \
                once when several agents share the browser, since a window shows one tab at a \
                time, then add tabs to that window with its tabId.",
            schema: object(
                json!({
                    "url": {"type": "string", "description": "URL to open"},
                    "newWindow": {"type": "boolean", "description": "Open the tab in a new window of its own (default false)"},
                    "tabId": {"type": "string", "description": "Tab handle whose window, and browser profile, get the new tab (default: the pinned tab's window, else the window in front)"},
                }),
                &[],
            ),
            annotations: annotations(false).destructive(false),
        },
        ToolDef {
            name: "close_tab",
            description: "Close a tab an agent opened with tabs_create. Any other tab, including \
                one a page opened, may be the user's, so it is left open and the call fails with \
                tab_not_owned; ask the user to close it.",
            schema: object(json!({"tabId": tab()}), &["tabId"]),
            annotations: annotations(false).destructive(true),
        },
        ToolDef {
            name: "select_tab",
            description: "Pin a tab as default context for future calls, including its browser \
                profile. Activates and focuses the tab unless bringToFront is false.",
            schema: object(
                json!({
                    "tabId": tab(),
                    "bringToFront": {"type": "boolean", "description": "Show the tab in its window and focus that window (default: true). It doesn't bring the browser in front of another app."},
                }),
                &["tabId"],
            ),
            annotations: annotations(false).destructive(false).idempotent(true),
        },
        // Navigation
        ToolDef {
            name: "navigate",
            description: "Go to URL or back/forward/reload.",
            schema: object(
                with_post_action_wait(json!({
                    "url": string(),
                    "action": {"type": "string", "enum": ["goto", "back", "forward", "reload"]},
                    "includeSnapshot": snap(),
                    "tabId": tab(),
                })),
                &[],
            ),
            annotations: none.clone(),
        },
        // Page reading
        ToolDef {
            name: "snapshot",
            description: "Accessibility tree with element UIDs for interaction tools. UIDs change \
                between snapshots. Capped at 2000 nodes by default; a cut tree marks the root \
                `truncated` and each parent whose children were dropped `childrenTruncated`.",
            schema: object(
                json!({
                    "maxNodes": {"type": "integer", "description": format!("Maximum nodes to return (default 2000, max {MAX_SNAPSHOT_NODES})")},
                    "tabId": tab(),
                }),
                &[],
            ),
            annotations: annotations(true),
        },
        ToolDef {
            name: "read_page",
            description: "Page content as text, html, or snapshot. Text and html are capped at \
                100000 characters by default and say so when cut; snapshot takes maxNodes.",
            schema: object(
                json!({
                    "format": {"type": "string", "enum": ["text", "html", "snapshot"]},
                    "maxChars": {"type": "integer", "description": format!("Character cap for text and html (default 100000, max {MAX_PAGE_CHARS})")},
                    "maxNodes": {"type": "integer", "description": format!("Node cap when format is snapshot (default 2000, max {MAX_SNAPSHOT_NODES})")},
                    "tabId": tab(),
                }),
                &[],
            ),
            annotations: annotations(true),
        },
        ToolDef {
            name: "find",
            description: "Find elements by selector, visible text or accessible name, or ARIA \
                role. Returns up to 50 UIDs.",
            schema: object(
                json!({
                    "selector": sel(), "text": txt(),
                    "role": {"type": "string", "description": "ARIA role (button, link, textbox, etc.)"},
                    "tabId": tab(),
                }),
                &[],
            ),
            annotations: annotations(true),
        },
        // Interaction
        ToolDef {
            name: "click",
            description: "Click element by UID, selector, text, or x/y coordinates. Text that \
                matches several elements equally fails with their UIDs. A target covered by \
                another element (modal, banner) fails with target_covered, and one outside the \
                viewport with target_not_visible, unless force=true.",
            schema: object(
                with_action_options(json!({
                    "uid": uid(), "selector": sel(), "text": txt(),
                    "x": coord_x(), "y": coord_y(),
                    "doubleClick": boolean(),
                    "force": force(),
                    "trusted": trusted(),
                    "includeSnapshot": snap(), "tabId": tab(),
                })),
                &[],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "type_text",
            description: "Type into element.",
            schema: object(
                with_action_options(json!({
                    "text": string(),
                    "uid": uid(), "selector": sel(),
                    "clearFirst": boolean(),
                    "submitKey": {"type": "string", "description": "Key after typing (Enter, Tab)"},
                    "trusted": trusted(),
                    "includeSnapshot": snap(), "tabId": tab(),
                })),
                &["text"],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "form_input",
            description: "Batch fill form fields. React-compatible.",
            schema: object(
                with_action_options(json!({
                    "fields": {
                        // A JSON object serialized as a string is read as the
                        // object, because some clients send nested objects that way.
                        "type": ["object", "string"],
                        "description": "CSS selector -> value map; numbers and booleans are entered as their text",
                        "additionalProperties": {"type": ["string", "number", "boolean"]},
                    },
                    "includeSnapshot": snap(), "tabId": tab(),
                })),
                &["fields"],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "select_option",
            description: "Select dropdown option by value or label.",
            schema: object(
                with_action_options(json!({
                    "uid": uid(), "selector": sel(),
                    "value": string(), "label": string(),
                    "includeSnapshot": snap(), "tabId": tab(),
                })),
                &[],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "scroll",
            description: "Scroll page or element.",
            schema: object(
                with_action_options(json!({
                    "direction": {"type": "string", "enum": ["up", "down", "left", "right"]},
                    "amount": {"type": "integer", "description": "Pixels (default: viewport height)"},
                    "uid": uid(), "selector": sel(), "includeSnapshot": snap(), "tabId": tab(),
                })),
                &["direction"],
            ),
            annotations: annotations(false).destructive(false),
        },
        ToolDef {
            name: "press_key",
            description: "Press key combo (Enter, Tab, Meta+a, Control+c).",
            schema: object(
                with_action_options(json!({
                    "key": string(),
                    "trusted": trusted(),
                    "includeSnapshot": snap(), "tabId": tab(),
                })),
                &["key"],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "hover",
            description: "Hover element to trigger tooltips/menus. Dispatches pointer and mouse \
                events; synthetic events never apply CSS :hover. Fails with target_covered or \
                target_not_visible when a real pointer could not reach the target, unless \
                force=true.",
            schema: object(
                with_action_options(json!({
                    "uid": uid(), "selector": sel(), "text": txt(),
                    "x": coord_x(), "y": coord_y(),
                    "force": force(),
                    "trusted": trusted(),
                    "includeSnapshot": snap(), "tabId": tab(),
                })),
                &[],
            ),
            annotations: annotations(false).destructive(false),
        },
        ToolDef {
            name: "drag",
            description: "Drag and drop between elements along an interpolated pointer-event \
                path plus HTML5 drag events. Scrolls to both ends and hit-tests each, failing \
                with target_covered or target_not_visible when one of them is somewhere a real \
                pointer could not reach, unless force=true.",
            schema: object(
                with_action_options(json!({
                    "fromUid": string(), "toUid": string(),
                    "fromSelector": string(), "toSelector": string(),
                    "force": force(),
                    "trusted": trusted(),
                    "includeSnapshot": snap(), "tabId": tab(),
                })),
                &[],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "upload_file",
            description: "Attach files to a file input (or the input inside or labelled by \
                the target), as if the user picked them. Give files on this computer by path, \
                or their contents in files; over MCP over HTTP only files works.",
            schema: object(
                with_action_options(file_properties(json!({
                    "uid": uid(), "selector": sel(),
                    "includeSnapshot": snap(), "tabId": tab(),
                }))),
                &[],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "drop_file",
            description: "Drop files onto an element (dragenter, dragover, drop), for drop \
                zones with no file input. Give files on this computer by path, or their \
                contents in files; over MCP over HTTP only files works.",
            schema: object(
                with_action_options(file_properties(json!({
                    "uid": uid(), "selector": sel(),
                    "includeSnapshot": snap(), "tabId": tab(),
                }))),
                &[],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "handle_dialog",
            description: "With action, arm accept or dismiss for the next alert, confirm, or \
                prompt within 30 seconds, replacing any action armed before and restarting the \
                30 seconds. Call it before triggering the dialog. Without action, only read what \
                is armed. A call that finds a captured result returns it and arms nothing, with \
                or without action. Native dialogs already open cannot be handled.",
            schema: object(
                json!({
                    "action": {
                        "type": "string", "enum": ["accept", "dismiss"],
                        "description": "Arm this for the next dialog. Omit to read without arming.",
                    },
                    "promptText": {"type": "string", "description": "What an accepted prompt answers (default: its default value). Used only with action: accept."},
                    "tabId": tab(),
                }),
                &[],
            ),
            annotations: none.clone(),
        },
        ToolDef {
            name: "screenshot",
            description: "Capture the visible part of a tab as PNG and save it to a file whose \
                path is returned; inline=true returns the image instead. A tab behind another \
                in its window is brought forward for the capture, then the tab that was showing \
                is put back. Pass uid or selector to scroll that element into view and capture \
                it with padding, and scale to shrink the image. Needs trusted input and \
                screenshots turned on in tabhand's options (Chromium), or every site allowed.",
            schema: object(
                json!({
                    "uid": uid(), "selector": sel(),
                    "padding": {"type": "number", "description": "CSS px kept around the element (default: 16, at most 200)"},
                    "scale": {"type": "number", "description": "Shrink the PNG by this factor, 0.1 to 1 (default: 1)"},
                    "filePath": {"type": "string", "description": "Save the PNG here (~ expanded, must end in .png, may only replace an existing PNG; refused over MCP over HTTP). Default: a new file in tabhand's screenshot folder under the temp directory, or over MCP over HTTP the image in the result"},
                    "inline": {"type": "boolean", "description": "Return the image instead of saving it"},
                    "tabId": tab(),
                }),
                &[],
            ),
            // `filePath` may replace an existing PNG.
            annotations: annotations(false).destructive(true),
        },
        ToolDef {
            name: "record_gif",
            description: "Record a tab as an animated GIF. action start takes the first frame \
                of the tab (tabId, or the selected one); from then on every action on that tab, \
                and every run_steps step, adds a frame once it is done, and action frame adds \
                one now. action stop saves the GIF to a file whose path is returned; discard \
                drops the recording. One recording at a time, at most 100 frames; a frame the \
                same as the one before is left out. Frames are screenshots, so they need what \
                screenshot needs.",
            schema: object(
                json!({
                    "action": {
                        "type": "string", "enum": ["start", "frame", "stop", "discard"],
                        "description": "start a recording, add a frame, stop and save it, or discard it",
                    },
                    "scale": {"type": "number", "description": "start: shrink each frame by this factor, 0.1 to 1 (default: 0.5)"},
                    "frameDelay": {"type": "number", "description": "stop: how long each frame shows, in milliseconds, 20 to 60000 (default: 1000)"},
                    "filePath": {"type": "string", "description": "stop: save the GIF here (~ expanded, must end in .gif, may only replace an existing GIF; refused over MCP over HTTP). Default: a new file in tabhand's screenshot folder under the temp directory, or over MCP over HTTP the GIF in the result"},
                    "tabId": {"type": "string", "description": "start: the tab to record, a handle from tabs_context such as b1t42 (default: the selected tab)"},
                }),
                &["action"],
            ),
            // `filePath` may replace an existing GIF.
            annotations: annotations(false).destructive(true),
        },
        ToolDef {
            name: "ask_human",
            description: "Hand a tab to the user, for what you may not or cannot do yourself: \
                \"I'm not a robot\" and other CAPTCHAs, a login, a 2FA prompt. Never try to \
                solve or get around a CAPTCHA yourself; ask the user. action start returns a \
                one-time link: send it to the user (they may be on their phone, away from this \
                computer). The page shows the tab live and turns their taps and typing into \
                trusted input there. Then call action wait, again while it says waiting, until \
                the user is done or says not now. wait also returns when the tab goes to another \
                address (navigated): if that finished the step, cancel to take the tab back. One hand-off at a time. The link \
                works over loopback or a VPN only (such as Tailscale), and needs trusted input \
                on in tabhand's options.",
            schema: object(
                json!({
                    "action": {
                        "type": "string", "enum": ["start", "wait", "cancel"],
                        "description": "start a hand-off, wait for the user, or cancel it",
                    },
                    "reason": {"type": "string", "description": "start: what the user should do, shown on the page"},
                    "minutes": {"type": "number", "description": "start: how long the link works, 1 to 60 (default: 10)"},
                    "waitSeconds": {"type": "number", "description": "wait: how long to wait this time, 1 to 600 (default: 120)"},
                    "tabId": {"type": "string", "description": "start: the tab to hand over, a handle from tabs_context such as b1t42 (default: the selected tab)"},
                }),
                &["action"],
            ),
            annotations: annotations(false).destructive(false),
        },
        ToolDef {
            name: "javascript_tool",
            description: "Execute JS in page context. A single expression returns its value; a \
                multi-statement body must end in an explicit `return` to produce a value. If the \
                page's Content Security Policy forbids evaluating strings, the code runs in the \
                extension's isolated world instead, where the DOM is shared but the page's own \
                JavaScript globals are not visible; the result says so when that happens. Either \
                way the code runs once.",
            schema: object(json!({"code": string(), "tabId": tab()}), &["code"]),
            annotations: none.clone(),
        },
        ToolDef {
            name: "read_console",
            description: "Read captured console messages.",
            schema: object(
                json!({
                    "level": {"type": "string", "enum": ["all", "log", "warn", "error", "info", "debug"]},
                    "clear": boolean(),
                    "debugger": debugger_capture("Adds the browser's own messages (failed loads, blocked content, deprecations) that page scripts never see."),
                    "pattern": {"type": "string", "description": "Bounded regex: literals, dots, anchors, character classes, alternation; no repetitions or groups (max 200 characters)"},
                    "tabId": tab(),
                }),
                &[],
            ),
            // `clear` empties the buffer, so the call is not read-only.
            annotations: annotations(false).destructive(false),
        },
        ToolDef {
            name: "read_network",
            description: "Read captured XHR/fetch requests; use type resource for resource \
                timings (no status or headers). Filter with urlPattern (regex), status, and \
                maxResults (most recent N). With debugger: true, every request the tab makes, \
                with status and headers (secret ones redacted); type is then all, resource, \
                document, xhr, fetch, script, stylesheet, image, font, media, websocket, \
                eventsource, manifest, ping or other.",
            schema: object(
                json!({
                    "type": {"type": "string", "enum": DEBUGGER_NETWORK_TYPES},
                    "urlPattern": {"type": "string", "description": "Bounded regex on URL: literals, dots, anchors, character classes, alternation; no repetitions or groups (max 200 characters)"},
                    "status": {"type": "integer", "description": "Filter by HTTP status code (fetch/xhr only; 0 means network error)"},
                    "maxResults": {"type": "integer", "description": format!("Return at most this many most recent entries (max {MAX_NETWORK_RESULTS})")},
                    "clear": boolean(),
                    "debugger": debugger_capture("Includes the page load, images and scripts, and failures with their reason."),
                    "tabId": tab(),
                }),
                &[],
            ),
            annotations: annotations(false).destructive(false),
        },
        // Utility
        ToolDef {
            name: "resize_window",
            description: "Resize browser window.",
            schema: object(
                json!({
                    "width": {"type": "integer"},
                    "height": {"type": "integer"},
                    "tabId": tab(),
                }),
                &["width", "height"],
            ),
            annotations: annotations(false).destructive(false).idempotent(true),
        },
        ToolDef {
            name: "run_steps",
            description: "Run up to 10 interaction or wait steps sequentially. Stops on the \
                first failure; completed actions are not rolled back.",
            schema: object(
                json!({
                    "tabId": tab(),
                    "steps": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": MAX_STEPS,
                        "items": {
                            "type": "object",
                            "properties": {
                                "tool": {"type": "string", "enum": ALLOWED_TOOLS},
                                "arguments": {"type": "object", "additionalProperties": true},
                            },
                            "required": ["tool"],
                        },
                    },
                    "timeout": {
                        "type": "number",
                        "description": "Total batch deadline in seconds (default and max: 60)",
                        "minimum": 0.1,
                        "maximum": MAX_TIMEOUT,
                    },
                    "trace": trace(),
                    "traceDuration": trace_duration(),
                    "eventTypes": event_types(),
                    "includeSnapshot": snap(),
                }),
                &["steps"],
            ),
            annotations: annotations(false),
        },
        ToolDef {
            name: "wait",
            description: "Wait for duration, selector, or text to appear.",
            schema: object(
                json!({
                    "seconds": {"type": "number"},
                    "selector": sel(),
                    "text": txt(),
                    "timeout": {"type": "number", "description": "Max seconds (default: 10)"},
                    "tabId": tab(),
                }),
                &[],
            ),
            annotations: annotations(true),
        },
    ]
}

/// Refuses an argument the tool does not declare, a declared one of the
/// wrong type or outside its enum, and a missing required one. Runs after
/// the tool's own validators, which know more and say so; whatever they
/// leave unchecked is caught here, so a wrong type never reaches the
/// extension, where `"false"` is truthy.
///
/// # Errors
///
/// The first thing wrong.
pub fn validate_against_schema(def: &ToolDef, args: &Args) -> Result<(), InputError> {
    let empty = Map::new();
    let properties = def.schema["properties"].as_object().unwrap_or(&empty);

    let mut unknown: Vec<&str> = args
        .keys()
        .filter(|k| !properties.contains_key(*k))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        unknown.sort_unstable();
        let names = unknown
            .iter()
            .map(|n| format!("\"{n}\""))
            .collect::<Vec<_>>()
            .join(", ");
        let mut allowed: Vec<&str> = properties.keys().map(String::as_str).collect();
        allowed.sort_unstable();
        let noun = if unknown.len() == 1 {
            "the argument"
        } else {
            "the arguments"
        };
        let takes = if allowed.is_empty() {
            "It takes no arguments.".to_owned()
        } else {
            format!("Its arguments are: {}.", allowed.join(", "))
        };
        return Err(InputError(format!(
            "{} does not take {noun} {names}. {takes}",
            def.name
        )));
    }

    for key in def.schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if args.get(key).is_none_or(Value::is_null) {
            return Err(InputError(format!("{key} is required")));
        }
    }

    let mut keys: Vec<&String> = args.keys().collect();
    keys.sort_unstable();
    for key in keys {
        let value = &args[key];
        if value.is_null() {
            continue;
        }
        let Some(schema) = properties.get(key).and_then(Value::as_object) else {
            continue;
        };
        if !accepts(value, schema) {
            return Err(InputError(format!("{key} must be {}", describe(schema))));
        }
        if let (Some(allowed), Some(text)) =
            (schema.get("enum").and_then(Value::as_array), value.as_str())
        {
            let allowed: Vec<&str> = allowed.iter().filter_map(Value::as_str).collect();
            if !allowed.contains(&text) {
                return Err(InputError(format!(
                    "Invalid {key}: {text}. Use {}.",
                    allowed.join(", ")
                )));
            }
        }
    }
    Ok(())
}

fn types(schema: &Map<String, Value>) -> Vec<&str> {
    match schema.get("type") {
        Some(Value::String(t)) => vec![t.as_str()],
        Some(Value::Array(ts)) => ts.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

/// Whether `value` has a JSON type the schema names, read as strictly as
/// the argument readers in `args` read it.
fn accepts(value: &Value, schema: &Map<String, Value>) -> bool {
    types(schema).into_iter().any(|t| match t {
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "integer" => as_integer(value).is_some(),
        "number" => as_number(value).is_some(),
        "array" => value.as_array().is_some_and(|items| {
            schema
                .get("items")
                .and_then(Value::as_object)
                .is_none_or(|item| items.iter().all(|v| accepts(v, item)))
        }),
        "object" => value.as_object().is_some_and(|fields| {
            schema
                .get("additionalProperties")
                .and_then(Value::as_object)
                .is_none_or(|item| fields.values().all(|v| accepts(v, item)))
        }),
        _ => true,
    })
}

fn describe(schema: &Map<String, Value>) -> String {
    let names: Vec<&str> = types(schema)
        .into_iter()
        .map(|t| match t {
            "string" => "a string",
            "boolean" => "a boolean",
            "integer" => "an integer",
            "number" => "a number",
            "array"
                if schema
                    .get("items")
                    .and_then(|i| i.get("type"))
                    .and_then(Value::as_str)
                    == Some("string") =>
            {
                "an array of strings"
            }
            "array" => "an array",
            "object" => "an object",
            _ => "valid",
        })
        .collect();
    if names.is_empty() {
        "valid".to_owned()
    } else {
        names.join(" or ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(tool: &str, args: &Value) -> Result<(), InputError> {
        validate_against_schema(find(tool).unwrap(), args.as_object().unwrap())
    }

    #[test]
    fn refuses_undeclared_arguments() {
        let err = check("click", &json!({"waitForSelctor": "#x"})).unwrap_err();
        assert!(err.0.contains("\"waitForSelctor\""), "{err}");
        // Native input is not advertised yet, so asking for it is refused
        // rather than silently run as synthetic input.
        assert!(check("click", &json!({"native": true})).is_err());
        assert!(
            check("status", &json!({"x": 1}))
                .unwrap_err()
                .0
                .contains("no arguments")
        );
    }

    #[test]
    fn refuses_missing_required_and_wrong_types() {
        assert_eq!(
            check("type_text", &json!({})).unwrap_err().0,
            "text is required"
        );
        assert_eq!(
            check("scroll", &json!({"direction": "down", "amount": "5"}))
                .unwrap_err()
                .0,
            "amount must be an integer"
        );
        assert!(check("scroll", &json!({"direction": "sideways"})).is_err());
        assert!(check("form_input", &json!({"fields": {"#a": [1]}})).is_err());
        assert!(check("form_input", &json!({"fields": {"#a": 1, "#b": true}})).is_ok());
        assert!(check("click", &json!({"eventTypes": [1]})).is_err());
    }

    #[test]
    fn read_only_tools_match_upstream() {
        let mut read_only: Vec<&str> = TOOLS
            .iter()
            .filter(|t| t.read_only())
            .map(|t| t.name)
            .collect();
        read_only.sort_unstable();
        assert_eq!(
            read_only,
            [
                "find",
                "read_page",
                "snapshot",
                "status",
                "tabs_context",
                "wait"
            ]
        );
    }
}
