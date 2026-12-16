//! How a tool call turns into a `CallToolResult`; ported from `MCPSafari`'s
//! `ResultFormatting.swift`.
//!
//! Every result carries its answer twice: prose in `content` for the model to
//! read, and `structuredContent`, always a JSON object, for anything that has
//! to branch on it. A failure's structured content is `code`, `message`,
//! `retryable` and `recoveryAction`, beside whatever the call gathered.

use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Map, Value, json};

use crate::bridge::ToolError;

use super::args::InputError;

/// How to read the extension's `data` string into structured content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decoding {
    /// Keep it a string: `read_page` text and html, even `"{}"`.
    Text,
    /// Parse any JSON: `javascript_tool` encodes primitives too.
    Json,
    /// Parse only objects and arrays; prose and bare literals stay text.
    Containers,
}

/// `data` as structured content.
pub fn structured_payload(data: Option<&Value>, decoding: Decoding) -> Value {
    let Some(data) = data else {
        return Value::Null;
    };
    let Some(text) = data.as_str() else {
        return data.clone();
    };
    if decoding == Decoding::Text {
        return Value::String(text.to_owned());
    }
    match serde_json::from_str::<Value>(text) {
        Ok(parsed)
            if decoding == Decoding::Json
                || matches!(parsed, Value::Object(_) | Value::Array(_)) =>
        {
            parsed
        }
        _ => Value::String(text.to_owned()),
    }
}

/// `data` as text for the model.
pub fn response_text(data: Option<&Value>) -> String {
    match data {
        None => "OK".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// A text content block.
pub fn text(text: impl Into<String>) -> ContentBlock {
    ContentBlock::text(text)
}

/// A successful result.
pub fn success(content: Vec<ContentBlock>, structured: Map<String, Value>) -> CallToolResult {
    let mut result = CallToolResult::success(content);
    result.structured_content = Some(Value::Object(structured));
    result
}

/// A failed result. `content` defaults to the message alone.
pub fn failure(
    error: &ToolError,
    content: Option<Vec<ContentBlock>>,
    mut details: Map<String, Value>,
) -> CallToolResult {
    details.insert("code".into(), json!(error.code));
    details.insert("message".into(), json!(error.message));
    details.insert("retryable".into(), json!(error.retryable));
    details.insert("recoveryAction".into(), json!(error.recovery_action));
    let mut result = CallToolResult::error(content.unwrap_or_else(|| vec![text(&error.message)]));
    result.structured_content = Some(Value::Object(details));
    result
}

/// A plain failure with nothing else to report.
pub fn simple_failure(error: &ToolError) -> CallToolResult {
    failure(error, None, Map::new())
}

/// Bad arguments as a tool failure.
pub fn input_failure(error: &InputError) -> ToolError {
    ToolError::new("invalid_input", error.0.clone(), "fix_input")
}

/// A failure of the wait, trace end or snapshot that follow an action that
/// succeeded. The action happened, so the call is not retryable, and `retry`
/// becomes `inspect_error`.
pub fn failure_after_action(mut error: ToolError) -> ToolError {
    error.retryable = false;
    if error.recovery_action == "retry" {
        "inspect_error".clone_into(&mut error.recovery_action);
    }
    error
}

/// How a batch fails once `completed` steps have run: their actions happened,
/// so it is not retryable and the caller is sent to the step results. A batch
/// that ran nothing fails as its first step did.
pub fn batch_failure(mut error: ToolError, completed: usize) -> ToolError {
    if completed > 0 {
        error.retryable = false;
        "inspect_batch_result".clone_into(&mut error.recovery_action);
    }
    error
}

/// The failure a step's result reports.
pub fn failure_of(result: &CallToolResult, step: usize, tool: &str) -> ToolError {
    let details = result.structured_content.as_ref();
    let field = |key: &str| details.and_then(|d| d.get(key));
    ToolError {
        code: field("code")
            .and_then(Value::as_str)
            .unwrap_or("step_failed")
            .to_owned(),
        message: field("message")
            .and_then(Value::as_str)
            .map_or_else(|| format!("Step {step} ({tool}) failed"), str::to_owned),
        retryable: field("retryable").and_then(Value::as_bool).unwrap_or(false),
        recovery_action: field("recoveryAction")
            .and_then(Value::as_str)
            .unwrap_or("inspect_batch_result")
            .to_owned(),
        page_hidden: false,
    }
}

/// `find`'s structured content: `matches` is always the list. The extension
/// sends the list alone when it searched every frame, and
/// `{matches, unreachableFrames}` when it could not.
pub fn find_structured(data: Option<&Value>) -> Map<String, Value> {
    match structured_payload(data, Decoding::Containers) {
        Value::Object(fields) if fields.get("matches").is_some_and(Value::is_array) => fields
            .into_iter()
            .filter(|(k, _)| k == "matches" || k == "unreachableFrames")
            .collect(),
        other => Map::from_iter([("matches".to_owned(), other)]),
    }
}

/// A note for the model, once per listing, when tabs are on sites the user
/// has not granted.
pub fn access_note(tabs: &[Value]) -> Option<String> {
    let count = tabs.iter().filter(|t| t["access"] == "not_granted").count();
    let subject = match count {
        0 => return None,
        1 => "One tab is on a site the user hasn't granted tabdeputy, so its URL and title are \
              withheld."
            .to_owned(),
        n => format!(
            "{n} tabs are on sites the user hasn't granted tabdeputy, so their URLs and titles \
             are withheld."
        ),
    };
    Some(format!(
        "{subject} A call on such a tab fails with recoveryAction ask_user; the user can grant \
         the site from the tabdeputy button in the browser's toolbar."
    ))
}

/// Said after a result when a page it read or acted on was not showing.
pub const HIDDEN_PAGE_NOTE: &str = "Page visibility: hidden. This tab's window is minimized \
    or covered, or another tab is showing in its window, and browsers throttle pages they \
    aren't showing. Some web apps show stale or empty content until the page is visible again. \
    If this result looks wrong, bring the tab to the front with select_tab, or ask the user to \
    make its window visible.";

/// Adds `text` after a result's content.
pub fn append_text(result: &mut CallToolResult, note: impl Into<String>) {
    result.content.push(text(note));
}

/// Sets `key` in a result's structured content unless it is already there.
pub fn set_structured(result: &mut CallToolResult, key: &str, value: Value) {
    if let Some(Value::Object(fields)) = &mut result.structured_content {
        fields.entry(key).or_insert(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_payloads_by_mode() {
        let obj = json!("{\"a\":1}");
        let num = json!("42");
        let prose = json!("Clicked");
        assert_eq!(
            structured_payload(Some(&obj), Decoding::Containers),
            json!({"a": 1})
        );
        assert_eq!(structured_payload(Some(&obj), Decoding::Text), obj);
        assert_eq!(structured_payload(Some(&num), Decoding::Containers), num);
        assert_eq!(structured_payload(Some(&num), Decoding::Json), json!(42));
        assert_eq!(structured_payload(Some(&prose), Decoding::Json), prose);
        assert_eq!(structured_payload(None, Decoding::Json), Value::Null);
    }

    #[test]
    fn failures_carry_code_and_recovery() {
        let error = ToolError::new("target_covered", "Covered", "retry").retryable();
        let result = failure(&error, None, Map::new());
        assert_eq!(result.is_error, Some(true));
        assert_eq!(
            result.structured_content.unwrap(),
            json!({"code": "target_covered", "message": "Covered", "retryable": true, "recoveryAction": "retry"})
        );
        let after = failure_after_action(error.clone());
        assert!(!after.retryable);
        assert_eq!(after.recovery_action, "inspect_error");
        assert_eq!(batch_failure(error.clone(), 0), error);
        assert_eq!(
            batch_failure(error, 2).recovery_action,
            "inspect_batch_result"
        );
    }

    #[test]
    fn find_always_names_matches() {
        let bare = json!("[{\"uid\":\"f0e1\"}]");
        assert_eq!(
            Value::Object(find_structured(Some(&bare))),
            json!({"matches": [{"uid": "f0e1"}]})
        );
        let partial = json!("{\"matches\":[],\"unreachableFrames\":[3],\"x\":1}");
        assert_eq!(
            Value::Object(find_structured(Some(&partial))),
            json!({"matches": [], "unreachableFrames": [3]})
        );
    }
}
