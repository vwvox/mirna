//! The dictation text rules from `dictation-core`, for Mirna's Android app. Every call takes and
//! returns JSON, so the Kotlin side needs no generated bindings: `app.mirna.dictation.DictationCore`.
//! A call that fails returns `{"error": "…"}` rather than throwing across the boundary.

use dictation_core::{
    ModelReply, PendingRefinement, RefineRequest, fit_to_caret, prepare_refinement,
    resolve_refinement,
};
use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use serde::Deserialize;
use serde_json::json;

fn error(message: impl std::fmt::Display) -> String {
    json!({ "error": message.to_string() }).to_string()
}

/// `RefineRequest` JSON in, `RefinePlan` JSON out.
pub fn prepare_json(request: &str) -> String {
    match serde_json::from_str::<RefineRequest>(request) {
        Ok(request) => serde_json::to_string(&prepare_refinement(request)).unwrap_or_else(error),
        Err(e) => error(e),
    }
}

/// `PendingRefinement` and `ModelReply` JSON in, `RefineOutcome` JSON out.
pub fn resolve_json(pending: &str, reply: &str) -> String {
    let pending = match serde_json::from_str::<PendingRefinement>(pending) {
        Ok(pending) => pending,
        Err(e) => return error(e),
    };
    match serde_json::from_str::<ModelReply>(reply) {
        Ok(reply) => {
            serde_json::to_string(&resolve_refinement(pending, reply)).unwrap_or_else(error)
        }
        Err(e) => error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FitRequest {
    text: String,
    before: Option<String>,
    can_join: bool,
}

/// `{text, before, canJoin}` JSON in, `CaretFit` JSON out.
pub fn fit_json(request: &str) -> String {
    match serde_json::from_str::<FitRequest>(request) {
        Ok(r) => serde_json::to_string(&fit_to_caret(&r.text, r.before.as_deref(), r.can_join))
            .unwrap_or_else(error),
        Err(e) => error(e),
    }
}

fn call(env: &mut JNIEnv, args: &[&JString], run: impl Fn(&[String]) -> String) -> jstring {
    let mut strings = Vec::with_capacity(args.len());
    for arg in args {
        match env.get_string(arg) {
            Ok(value) => strings.push(String::from(value)),
            Err(e) => strings.push(error(e)),
        }
    }
    let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&strings)))
        .unwrap_or_else(|_| error("dictation rules panicked"));
    env.new_string(out)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_mirna_dictation_DictationCore_prepare<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    request: JString<'local>,
) -> jstring {
    call(&mut env, &[&request], |a| prepare_json(&a[0]))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_mirna_dictation_DictationCore_resolve<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    pending: JString<'local>,
    reply: JString<'local>,
) -> jstring {
    call(&mut env, &[&pending, &reply], |a| {
        resolve_json(&a[0], &a[1])
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_mirna_dictation_DictationCore_fit<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    request: JString<'local>,
) -> jstring {
    call(&mut env, &[&request], |a| fit_json(&a[0]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn parse(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn cleanup_plan_asks_the_model_with_the_mac_prompt() {
        let plan = parse(&prepare_json(
            &json!({
                "operationId": "op1",
                "nowMs": 1,
                "text": "um send it to mina tomorrow",
                "selection": null,
                "policy": {"cleanup": true, "voiceEdit": false},
                "modelReady": true,
                "terms": ["Mirna"],
                "replacements": [],
                "instructions": null,
                "style": "casual",
                "before": "Hi Mina.",
                "context": null
            })
            .to_string(),
        ));
        assert_eq!(plan["type"], "ask");
        let system = plan["call"]["system"].as_str().unwrap();
        assert!(system.contains("Remove filler words"));
        assert!(system.contains("Terms to spell exactly: Mirna"));
        assert!(system.contains("Style: casual"));
        assert!(system.contains("<before>\nHi Mina.\n</before>"));
        assert_eq!(plan["call"]["deadlineMs"], 6000);
        assert_eq!(plan["pending"]["kind"], "cleanup");
    }

    #[test]
    fn cleanup_off_types_the_raw_words() {
        let plan = parse(&prepare_json(
            &json!({
                "operationId": "op1", "nowMs": 1, "text": " hello there ",
                "policy": {"cleanup": false, "voiceEdit": false},
                "modelReady": false, "terms": [], "replacements": []
            })
            .to_string(),
        ));
        assert_eq!(plan["type"], "done");
        assert_eq!(plan["outcome"]["type"], "raw");
        assert_eq!(plan["outcome"]["text"], "hello there");
        assert_eq!(plan["outcome"]["reason"], "cleanupOff");
    }

    #[test]
    fn a_reply_is_checked_like_on_the_mac() {
        let plan = parse(&prepare_json(
            &json!({
                "operationId": "op1", "nowMs": 1, "text": "um send it to mina tomorrow",
                "policy": {"cleanup": true, "voiceEdit": false},
                "modelReady": true, "terms": [], "replacements": []
            })
            .to_string(),
        ));
        let pending = plan["pending"].to_string();
        let cleaned = parse(&resolve_json(
            &pending,
            &json!({"type": "text", "text": "Send it to Mina tomorrow."}).to_string(),
        ));
        assert_eq!(cleaned["type"], "cleaned");
        assert_eq!(cleaned["text"], "Send it to Mina tomorrow.");
        let timed_out = parse(&resolve_json(
            &pending,
            &json!({"type": "timedOut"}).to_string(),
        ));
        assert_eq!(timed_out["type"], "raw");
        assert_eq!(timed_out["reason"], "timedOut");
        let answered = parse(&resolve_json(
            &pending,
            &json!({"type": "text", "text": "Sure! Here is a long answer that the speaker never said, with many more words than they spoke, going on and on about sending things to people tomorrow and the day after."}).to_string(),
        ));
        assert_eq!(answered["type"], "raw");
    }

    #[test]
    fn fits_text_at_the_caret() {
        let fit = parse(&fit_json(
            &json!({"text": "see you then", "before": "Thanks.", "canJoin": false}).to_string(),
        ));
        assert_eq!(fit["text"], " See you then");
        let unknown = parse(&fit_json(
            &json!({"text": "hello", "before": null, "canJoin": false}).to_string(),
        ));
        assert_eq!(unknown["text"], "hello");
    }

    #[test]
    fn bad_input_is_an_error_not_a_crash() {
        assert!(parse(&prepare_json("{")).get("error").is_some());
        assert!(parse(&resolve_json("{}", "{}")).get("error").is_some());
    }
}
