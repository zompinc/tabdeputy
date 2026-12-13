//! Validating a whole `run_steps` batch before any of it runs; ported from
//! `MCPSafari`'s `RunStepsPlan.swift`.
//!
//! Everything is checked up front: a batch that fails halfway has already
//! acted on the page, and those actions cannot be taken back. So a bad tool
//! name or tab handle in step 7 is a refusal before step 1 is sent.

use serde_json::Value;

use super::{
    args::{Args, InputError, as_number, present},
    handle::TabHandle,
    params,
};

/// The tools a step may run.
pub const ALLOWED_TOOLS: [&str; 12] = [
    "click",
    "drag",
    "drop_file",
    "form_input",
    "hover",
    "navigate",
    "press_key",
    "scroll",
    "select_option",
    "type_text",
    "upload_file",
    "wait",
];
/// Most steps in one batch.
pub const MAX_STEPS: usize = 10;
/// Longest batch, in seconds; also the default.
pub const MAX_TIMEOUT: f64 = 60.0;

/// Options set on the batch, not its steps.
const BATCH_ONLY_KEYS: [&str; 4] = ["trace", "traceDuration", "eventTypes", "includeSnapshot"];

/// One validated step.
#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    /// Tool to run.
    pub tool: String,
    /// Its arguments, with the batch's `tabId` filled in when it names none.
    pub arguments: Args,
}

/// A validated batch.
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    /// The steps, in order.
    pub steps: Vec<Step>,
    /// Batch deadline in seconds.
    pub timeout: f64,
}

impl Plan {
    /// Validates `run_steps` arguments.
    ///
    /// # Errors
    ///
    /// The first thing wrong, naming the step.
    pub fn new(args: &Args) -> Result<Self, InputError> {
        let values = args
            .get("steps")
            .and_then(Value::as_array)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| InputError::new("steps must contain at least one step"))?;
        if values.len() > MAX_STEPS {
            return Err(InputError(format!(
                "steps cannot contain more than {MAX_STEPS} steps"
            )));
        }
        let batch_tab = present("tabId", args);
        TabHandle::resolve(batch_tab)?;

        let steps = values
            .iter()
            .enumerate()
            .map(|(index, value)| {
                let object = value
                    .as_object()
                    .ok_or_else(|| InputError(format!("steps[{index}] must be an object")))?;
                let tool = object
                    .get("tool")
                    .and_then(Value::as_str)
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| {
                        InputError(format!("steps[{index}].tool must be a non-empty string"))
                    })?;
                if !ALLOWED_TOOLS.contains(&tool) {
                    return Err(InputError(format!(
                        "steps[{index}].tool does not support {tool}"
                    )));
                }
                let mut arguments = match object.get("arguments") {
                    None | Some(Value::Null) => Args::new(),
                    Some(Value::Object(a)) => a.clone(),
                    Some(_) => {
                        return Err(InputError(format!(
                            "steps[{index}].arguments must be an object"
                        )));
                    }
                };
                if let Some(key) = BATCH_ONLY_KEYS.iter().find(|k| arguments.contains_key(**k)) {
                    return Err(InputError(format!(
                        "steps[{index}].arguments.{key} must be set on run_steps instead"
                    )));
                }
                TabHandle::resolve(arguments.get("tabId"))
                    .map_err(|e| InputError(format!("steps[{index}].arguments.{e}")))?;
                if present("tabId", &arguments).is_none()
                    && let Some(tab) = batch_tab
                {
                    arguments.insert("tabId".into(), tab.clone());
                }
                // The same checks the step's own handler makes, run now.
                params::preflight(tool, &arguments)
                    .map_err(|e| InputError(format!("steps[{index}] ({tool}): {e}")))?;
                Ok(Step {
                    tool: tool.to_owned(),
                    arguments,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;

        let timeout = match present("timeout", args) {
            None => MAX_TIMEOUT,
            Some(v) => as_number(v).ok_or_else(|| InputError::new("timeout must be a number"))?,
        };
        Ok(Self {
            steps,
            timeout: timeout.clamp(0.1, MAX_TIMEOUT),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn plan(v: &Value) -> Result<Plan, InputError> {
        Plan::new(v.as_object().unwrap())
    }

    #[test]
    fn fills_the_batch_tab_into_steps_that_name_none() {
        let p = plan(&json!({
            "tabId": "b1t5",
            "steps": [
                {"tool": "click", "arguments": {"uid": "f0e1"}},
                {"tool": "wait", "arguments": {"seconds": 1, "tabId": "b2t9"}},
                {"tool": "press_key", "arguments": {"key": "Enter"}},
            ],
            "timeout": 500,
        }))
        .unwrap();
        assert_eq!(p.steps[0].arguments["tabId"], "b1t5");
        assert_eq!(p.steps[1].arguments["tabId"], "b2t9");
        assert_eq!(p.timeout, MAX_TIMEOUT);
    }

    #[test]
    fn refuses_bad_batches_before_anything_runs() {
        let cases = [
            (json!({"steps": []}), "at least one step"),
            (
                json!({"steps": vec![json!({"tool": "click"}); 11]}),
                "more than 10",
            ),
            (json!({"steps": [1]}), "steps[0] must be an object"),
            (
                json!({"steps": [{"tool": "run_steps"}]}),
                "does not support run_steps",
            ),
            (
                json!({"steps": [{"tool": "javascript_tool"}]}),
                "does not support",
            ),
            (
                json!({"steps": [{"tool": "click", "arguments": []}]}),
                "must be an object",
            ),
            (
                json!({"steps": [{"tool": "click", "arguments": {"includeSnapshot": true}}]}),
                "set on run_steps instead",
            ),
            (
                json!({"steps": [{"tool": "click", "arguments": {"tabId": 5}}]}),
                "steps[0].arguments.tabId",
            ),
            (
                json!({"tabId": "p0t5", "steps": [{"tool": "click"}]}),
                "not a tab handle",
            ),
            (
                json!({"steps": [{"tool": "click"}, {"tool": "navigate", "arguments": {"url": "javascript:x"}}]}),
                "steps[1] (navigate)",
            ),
            (
                json!({"steps": [{"tool": "press_key", "arguments": {}}]}),
                "key is required",
            ),
            (
                json!({"steps": [{"tool": "click"}], "timeout": "5"}),
                "timeout must be a number",
            ),
        ];
        for (args, expected) in cases {
            let err = plan(&args).unwrap_err().0;
            assert!(err.contains(expected), "{args}: {err}");
        }
    }
}
