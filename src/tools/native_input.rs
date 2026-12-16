//! Firefox's trusted input: the extension answers a `trusted` call with a
//! plan, and the server carries it out as real operating-system input through
//! [`crate::native`], between the page's load watch (`native_arm`,
//! `native_settle`) and its reports of where the pointer landed
//! (`native_pointer_check`) and that keys reach it (`native_key_check`).

use std::time::Duration;

use serde_json::{Map, Value, json};

use super::{CallCtx, Sent, Tools, args::Args, params::Params};
use crate::{
    bridge::{Reply, ToolError},
    native::{Plan, Point, PointerAction, Session, Target},
    paths,
};

/// How far, in CSS pixels, the page may report the pointer from where it was
/// aimed before the input is called off as misaligned.
const ALIGN_TOLERANCE: f64 = 2.0;
/// How long the page has to report the pointer's move.
const ALIGN_WAIT: Duration = Duration::from_millis(600);

/// What the page reports of the real keyboard: how many trusted keydowns its
/// top document has seen, and whether the keyboard is in a frame, whose keys
/// the top document doesn't see.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct KeysSeen {
    count: u64,
    in_frame: bool,
}

/// How long the page has to see a tap of Shift before typing is called off.
const KEYS_WAIT: Duration = Duration::from_secs(1);
/// How long a tap is waited for before Shift is tapped again.
const KEYS_RETAP: Duration = Duration::from_millis(150);
const KEYS_POLL: Duration = Duration::from_millis(30);

/// Makes sure the page gets real keys before any are typed: `tap` presses
/// Shift, which types nothing anywhere, until `seen` shows the page counted
/// one. Right after a load Firefox drops the first keys it gets, and with its
/// address bar or a panel holding the keyboard the text would go there.
/// The two halves of [`confirm_keyboard`]: the real Shift tap, and the page's
/// count of keys.
trait KeyProbe {
    fn tap(&mut self) -> impl Future<Output = Result<(), ToolError>> + Send;
    fn seen(&mut self) -> impl Future<Output = Option<KeysSeen>> + Send;
}

async fn confirm_keyboard(probe: &mut impl KeyProbe) -> Result<(), ToolError> {
    // An extension without the count, or a keyboard in a frame, can't show
    // it; the keys go as before.
    let Some(before) = probe.seen().await else {
        return Ok(());
    };
    if before.in_frame {
        return Ok(());
    }
    let deadline = tokio::time::Instant::now() + KEYS_WAIT;
    loop {
        probe.tap().await?;
        let retap = tokio::time::Instant::now() + KEYS_RETAP;
        while tokio::time::Instant::now() < retap {
            tokio::time::sleep(KEYS_POLL).await;
            if probe
                .seen()
                .await
                .is_some_and(|now| now.count > before.count)
            {
                return Ok(());
            }
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
    }
    Err(ToolError::new(
        "native_input_keys_elsewhere",
        "Real keys sent to Firefox don't reach the page (its address bar, a menu or a panel may have the keyboard), so nothing was typed. Ask the user to click in the page, or omit trusted to use synthetic input.",
        "ask_user",
    ))
}

/// The plan in a reply, which arrives as an object or as JSON text.
fn plan_in(reply: &Reply) -> Option<Plan> {
    let data = reply.data.as_ref()?;
    let parsed;
    let object = match data {
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s).ok()?;
            &parsed
        }
        other => other,
    };
    serde_json::from_value(object.get("nativeInput")?.clone()).ok()
}

fn unavailable(message: &str) -> ToolError {
    ToolError::new("native_input_unavailable", message, "inspect_error")
}

/// The browser's process, which the input checks compare windows against:
/// the parent of its tabdeputy host, `host_pid`. A system without native
/// input says so first, since there is nothing to look up.
fn browser_for_input(host_pid: Option<u32>) -> Result<u32, ToolError> {
    if let Some(error) = crate::native::unsupported() {
        return Err(error);
    }
    host_pid
        .and_then(crate::native::parent_of)
        .ok_or_else(|| unavailable("Couldn't find the browser's process from its tabdeputy host."))
}

impl Tools {
    /// `sent` as is, or, when it holds a plan, the plan carried out and the
    /// reply replaced by what happened.
    pub(super) async fn carry_out_native(
        &self,
        ctx: &CallCtx,
        method: &str,
        sent: Sent,
    ) -> Result<Sent, ToolError> {
        let Some(plan) = plan_in(&sent.reply) else {
            return Ok(sent);
        };
        let Some(tab) = sent.tab else {
            return Err(unavailable(
                "The extension planned trusted input without naming the tab.",
            ));
        };
        let host_pid = self
            .bridge
            .record(&format!("b{}", tab.browser))
            .await
            .map(|r| r.pid);
        let browser_pid = browser_for_input(host_pid)?;
        let lock = paths::native_input_lock().map_err(|e| unavailable(&format!("{e:#}")))?;
        let mut args = Args::new();
        args.insert("tabId".into(), json!(tab.to_string()));

        let begin_at = match &plan {
            Plan::Pointer { from, .. } => Some(from.screen()),
            Plan::Keys { .. } => None,
        };
        let mut session = Session::begin(&lock, browser_pid, begin_at).await?;
        // A hover or drag loads nothing; a click or key may.
        let watches = !matches!(
            plan,
            Plan::Pointer {
                action: PointerAction::Hover | PointerAction::Drag,
                ..
            }
        );
        let token = if watches {
            let armed = self
                .send(ctx, "native_arm", &args, Params::new(), None)
                .await?;
            data_object(&armed.reply)
                .and_then(|o| o.get("token").and_then(Value::as_str).map(str::to_owned))
        } else {
            None
        };

        let outcome = self.run_plan(ctx, &args, &mut session, &plan).await;
        drop(session);

        let (result, failed) = match &outcome {
            Ok(summary) => (json!(summary), false),
            Err(_) => (Value::Null, true),
        };
        let mut reply = sent.reply;
        if let Some(token) = token {
            let mut params = Params::new();
            params.insert("token".into(), json!(token));
            params.insert("action".into(), json!(method));
            params.insert("result".into(), result.clone());
            params.insert("failed".into(), json!(failed));
            // The input has happened; a lost settle only costs the note on
            // where the page went.
            match self.send(ctx, "native_settle", &args, params, None).await {
                Ok(settled) if !failed => reply.data = settled.reply.data,
                _ => reply.data = Some(result),
            }
        } else {
            reply.data = Some(result);
        }
        outcome?;
        Ok(Sent {
            reply,
            tab: sent.tab,
        })
    }

    async fn run_plan(
        &self,
        ctx: &CallCtx,
        args: &Args,
        session: &mut Session,
        plan: &Plan,
    ) -> Result<String, ToolError> {
        match plan {
            Plan::Keys { steps } => {
                confirm_keyboard(&mut LiveProbe {
                    tools: self,
                    ctx,
                    args,
                    session,
                })
                .await?;
                session.keys(steps).await?;
                Ok(format!(
                    "Trusted keyboard input ({} step(s)) sent",
                    steps.len()
                ))
            }
            Plan::Pointer {
                action,
                from,
                to,
                clicks,
            } => {
                self.aim(ctx, args, session, from).await?;
                let summary = match action {
                    PointerAction::Hover => {
                        return Ok(format!(
                            "Trusted hover at ({}, {})",
                            from.viewport_x.round(),
                            from.viewport_y.round()
                        ));
                    }
                    PointerAction::Click => {
                        let result = session.click(*clicks).await;
                        session.restore_pointer();
                        result?;
                        format!(
                            "Trusted {} at ({}, {})",
                            if *clicks == 2 {
                                "double-click"
                            } else {
                                "click"
                            },
                            from.viewport_x.round(),
                            from.viewport_y.round()
                        )
                    }
                    PointerAction::Drag => {
                        let to = to.ok_or_else(|| unavailable("The drag plan has no target."))?;
                        let result = session.drag_to(from.screen(), to.screen()).await;
                        session.restore_pointer();
                        result?;
                        format!(
                            "Trusted drag from ({}, {}) to ({}, {})",
                            from.viewport_x.round(),
                            from.viewport_y.round(),
                            to.viewport_x.round(),
                            to.viewport_y.round()
                        )
                    }
                };
                Ok(summary)
            }
        }
    }

    /// Moves the pointer onto `target` and checks with the page that it landed
    /// there. It goes one pixel beside the point first, so the page sees a
    /// move even when the pointer was already on it.
    async fn aim(
        &self,
        ctx: &CallCtx,
        args: &Args,
        session: &mut Session,
        target: &Target,
    ) -> Result<(), ToolError> {
        let point = target.screen();
        session
            .move_to(Point {
                x: point.x + 1,
                y: point.y,
            })
            .await?;
        session.move_to(point).await?;
        let deadline = tokio::time::Instant::now() + ALIGN_WAIT;
        let mut seen = None;
        loop {
            let reported = self
                .send(ctx, "native_pointer_check", args, Params::new(), None)
                .await
                .ok()
                .and_then(|s| data_object(&s.reply));
            if let Some(object) = reported {
                let x = object.get("x").and_then(Value::as_f64);
                let y = object.get("y").and_then(Value::as_f64);
                if let (Some(x), Some(y)) = (x, y) {
                    if (x - target.viewport_x).abs() <= ALIGN_TOLERANCE
                        && (y - target.viewport_y).abs() <= ALIGN_TOLERANCE
                    {
                        return Ok(());
                    }
                    seen = Some((x, y));
                }
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        session.restore_pointer();
        let landed = seen.map_or_else(
            || "the page saw no pointer move".to_owned(),
            |(x, y)| format!("the page saw it at ({}, {})", x.round(), y.round()),
        );
        Err(ToolError::new(
            "native_input_misaligned",
            format!(
                "The pointer was aimed at ({}, {}) in the page but {landed}, so nothing was clicked. The window may have moved, or the display scale is not what Firefox reports. Omit trusted to use synthetic input.",
                target.viewport_x.round(),
                target.viewport_y.round()
            ),
            "ask_user",
        ))
    }
}

/// The real keyboard, and the page's count from `native_key_check`.
struct LiveProbe<'a> {
    tools: &'a Tools,
    ctx: &'a CallCtx,
    args: &'a Args,
    session: &'a mut Session,
}

impl KeyProbe for LiveProbe<'_> {
    async fn tap(&mut self) -> Result<(), ToolError> {
        self.session.tap_shift().await
    }

    async fn seen(&mut self) -> Option<KeysSeen> {
        let sent = self
            .tools
            .send(self.ctx, "native_key_check", self.args, Params::new(), None)
            .await
            .ok()?;
        let object = data_object(&sent.reply)?;
        Some(KeysSeen {
            count: object.get("count")?.as_u64()?,
            in_frame: object
                .get("inFrame")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }
}

/// A reply's data as an object, parsed when it came as JSON text.
fn data_object(reply: &Reply) -> Option<Map<String, Value>> {
    match reply.data.as_ref()? {
        Value::Object(o) => Some(o.clone()),
        Value::String(s) => serde_json::from_str(s).ok(),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `confirm_keyboard` against a page that sees the `n`th tap, counting
    /// from 1 (never, for 0), and answers how many taps were sent.
    async fn confirm_against(seen_on_tap: u64, in_frame: bool) -> (Result<(), ToolError>, u64) {
        struct Page {
            taps: u64,
            seen_on_tap: u64,
            in_frame: bool,
        }
        impl KeyProbe for Page {
            fn tap(&mut self) -> impl Future<Output = Result<(), ToolError>> {
                self.taps += 1;
                std::future::ready(Ok(()))
            }
            fn seen(&mut self) -> impl Future<Output = Option<KeysSeen>> {
                let seen = self.seen_on_tap > 0 && self.taps >= self.seen_on_tap;
                std::future::ready(Some(KeysSeen {
                    count: if seen { 5 } else { 4 },
                    in_frame: self.in_frame,
                }))
            }
        }
        let mut page = Page {
            taps: 0,
            seen_on_tap,
            in_frame,
        };
        let result = confirm_keyboard(&mut page).await;
        (result, page.taps)
    }

    #[tokio::test]
    async fn keys_wait_until_the_page_sees_a_tap() {
        // Right after a load, Firefox drops the first real keys it gets.
        let (result, taps) = confirm_against(3, false).await;
        assert!(result.is_ok());
        assert_eq!(taps, 3);
    }

    #[tokio::test]
    async fn keys_are_not_typed_when_the_page_never_sees_them() {
        let (result, taps) = confirm_against(0, false).await;
        assert_eq!(result.unwrap_err().code, "native_input_keys_elsewhere");
        assert!(taps > 1);
    }

    #[tokio::test]
    async fn keys_into_a_frame_go_unconfirmed() {
        let (result, taps) = confirm_against(0, true).await;
        assert!(result.is_ok());
        assert_eq!(taps, 0);
    }

    // macOS has no native input yet: the call says so, rather than that the
    // browser couldn't be found.
    #[cfg(not(any(windows, target_os = "linux")))]
    #[test]
    fn an_unsupported_platform_says_so_before_looking_for_the_browser() {
        let error = browser_for_input(Some(std::process::id())).unwrap_err();
        assert_eq!(error.code, "native_input_unsupported");
        assert!(
            error
                .message
                .contains("only available on Windows and Linux")
        );
    }

    #[test]
    fn finds_a_plan_in_text_or_an_object() {
        let plan = json!({"nativeInput": {"kind": "keys", "steps": []}});
        for data in [plan.clone(), Value::String(plan.to_string())] {
            let reply = Reply {
                data: Some(data),
                ..Reply::default()
            };
            assert!(matches!(plan_in(&reply), Some(Plan::Keys { .. })));
        }
        let prose = Reply {
            data: Some(json!("Clicked")),
            ..Reply::default()
        };
        assert!(plan_in(&prose).is_none());
    }
}
