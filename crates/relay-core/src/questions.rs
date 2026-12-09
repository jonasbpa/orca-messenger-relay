//! Questions the bot asks with inline buttons or a native poll, and the answers the owner gives
//! by tapping or voting. Pure: the keyboard, the button data, the edited text and the webhook
//! answer are built here; storage and platform calls live elsewhere.
//!
//! Button data stays `a:<question>:<option>` / `a:all`, so buttons sent by the TypeScript relay
//! keep working after an upgrade.

use relay_connector::Button;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::webhook::AnswerItem;

pub const DEFAULT_ALL_LABEL: &str = "All recommended";
pub const MAX_QUESTIONS: usize = 8;
pub const MAX_OPTIONS: usize = 10;
pub const MAX_LABEL: usize = 60;
/// Telegram's limit for a poll question.
pub const MAX_POLL_QUESTION: usize = 300;
const ALL_DATA: &str = "a:all";
const ROW_MAX_BUTTONS: usize = 4;
const ROW_MAX_CHARS: usize = 36;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ButtonOption {
    pub label: String,
    pub recommended: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ButtonQuestion {
    /// The question; a single question may leave it out (the message text asks it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub options: Vec<ButtonOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ButtonSpec {
    pub questions: Vec<ButtonQuestion>,
    /// Label of the button that answers every open question with its recommended option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_label: Option<String>,
}

/// Chosen option per question; `None` while the question is open.
pub type Answers = Vec<Option<usize>>;

/// UTF-16 length, as Telegram (and the TypeScript relay) count characters.
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn trimmed_string(v: &Value, what: &str, max: usize) -> Result<String, String> {
    let s = v.as_str().ok_or_else(|| format!("{what}: expected a string"))?.trim();
    let n = utf16_len(s);
    if n == 0 || n > max {
        return Err(format!("{what}: must be 1-{max} characters"));
    }
    Ok(s.to_string())
}

/// A question before its options are read: text and raw options.
fn read_question(v: &Value, index: usize) -> Result<ButtonQuestion, String> {
    let at = format!("questions.{index}");
    let obj = v.as_object().ok_or_else(|| format!("{at}: expected an object"))?;
    let mut text = None;
    for key in ["text", "question"] {
        if let Some(t) = obj.get(key).filter(|t| !t.is_null()) {
            let t = trimmed_string(t, &format!("{at}.{key}"), 1000)?;
            text.get_or_insert(t);
        }
    }
    let options = obj
        .get("options")
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{at}.options: expected an array"))?;
    if options.is_empty() || options.len() > MAX_OPTIONS {
        return Err(format!("{at}.options: must have 1-{MAX_OPTIONS} options"));
    }
    let options = options
        .iter()
        .enumerate()
        .map(|(o, option)| {
            let at = format!("{at}.options.{o}");
            match option {
                Value::String(_) => {
                    let s = trimmed_string(option, &at, MAX_LABEL + 1)?;
                    let recommended = s.ends_with('*');
                    let label = s.strip_suffix('*').unwrap_or(&s).trim().to_string();
                    Ok(ButtonOption { label, recommended })
                }
                Value::Object(o) => {
                    let label = trimmed_string(
                        o.get("label").unwrap_or(&Value::Null),
                        &format!("{at}.label"),
                        MAX_LABEL,
                    )?;
                    let recommended = match o.get("recommended") {
                        None | Some(Value::Null) => false,
                        Some(Value::Bool(b)) => *b,
                        Some(_) => return Err(format!("{at}.recommended: expected a boolean")),
                    };
                    Ok(ButtonOption { label, recommended })
                }
                _ => Err(format!("{at}: expected a string or {{label, recommended}}")),
            }
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(ButtonQuestion { text, options })
}

/// `Q1:a|b*;Q2:c|d` → questions. The question ends at the last `:` before the first `|`.
fn short_form(text: &str) -> Value {
    let questions: Vec<Value> = text
        .split(';')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(|part| {
            let bar = part.find('|').unwrap_or(part.len());
            let colon = part[..bar].rfind(':');
            let question = colon.map(|c| part[..c].trim()).unwrap_or("");
            let options: Vec<Value> = colon
                .map_or(part, |c| &part[c + 1..])
                .split('|')
                .map(str::trim)
                .filter(|o| !o.is_empty())
                .map(|o| Value::String(o.into()))
                .collect();
            let mut q = serde_json::Map::new();
            if !question.is_empty() {
                q.insert("text".into(), Value::String(question.into()));
            }
            q.insert("options".into(), Value::Array(options));
            Value::Object(q)
        })
        .collect();
    Value::Array(questions)
}

struct Outer {
    questions: Value,
    all_recommended: bool,
    all_label: Option<String>,
}

fn read_outer(v: &Value) -> Result<Outer, String> {
    let obj = v.as_object().ok_or("expected an object")?;
    let questions = obj.get("questions").cloned().unwrap_or(Value::Null);
    match &questions {
        Value::String(s) if !s.is_empty() && s.len() <= 10_000 => {}
        Value::Array(a) if !a.is_empty() => {}
        _ => return Err("questions: expected the short form or a non-empty array".into()),
    }
    let all_recommended = match obj.get("allRecommended") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("allRecommended: expected a boolean".into()),
    };
    let all_label = match obj.get("allLabel") {
        None | Some(Value::Null) => None,
        Some(v) => Some(trimmed_string(v, "allLabel", MAX_LABEL)?),
    };
    Ok(Outer { questions, all_recommended, all_label })
}

/// Turns `buttons` into a spec, or an error message for the caller. Strings are JSON (starting
/// with `{` or `[`) or the short form `Question 1:opt A|opt B*;Question 2:Yes*|No` (`*` marks
/// the recommended option; a single question may be just `opt A|opt B`).
pub fn parse_buttons(input: &Value, default_all_label: &str) -> Result<ButtonSpec, String> {
    let mut all_recommended = false;
    let mut all_label = None;
    let mut raw = input.clone();
    if raw.is_object() {
        let outer = read_outer(&raw)?;
        all_recommended = outer.all_recommended;
        all_label = outer.all_label;
        raw = outer.questions;
    }
    if let Value::String(s) = &raw {
        if s.is_empty() || s.len() > 10_000 {
            return Err("expected 1-10000 characters".into());
        }
        let trimmed = s.trim();
        raw = if trimmed.starts_with('{') {
            let inner: Value = serde_json::from_str(trimmed).map_err(|e| format!("invalid JSON: {e}"))?;
            let inner = read_outer(&inner)?;
            all_recommended |= inner.all_recommended;
            if all_label.is_none() {
                all_label = inner.all_label;
            }
            match inner.questions {
                Value::String(s) => short_form(&s),
                other => other,
            }
        } else if trimmed.starts_with('[') {
            serde_json::from_str(trimmed).map_err(|e| format!("invalid JSON: {e}"))?
        } else {
            short_form(trimmed)
        };
    }
    let list = raw.as_array().ok_or("expected the short form, a JSON array or {questions}")?;
    if list.is_empty() || list.len() > MAX_QUESTIONS {
        return Err(format!("questions: must have 1-{MAX_QUESTIONS} questions"));
    }
    let questions =
        list.iter().enumerate().map(|(i, q)| read_question(q, i)).collect::<Result<Vec<_>, _>>()?;
    let mut spec = ButtonSpec { questions, all_label: None };
    let several = spec.questions.len() > 1;
    for (i, q) in spec.questions.iter().enumerate() {
        if q.options.iter().any(|o| o.label.is_empty() || utf16_len(&o.label) > MAX_LABEL) {
            return Err(format!("question {}: option labels must be 1-{MAX_LABEL} characters", i + 1));
        }
        if several && q.text.is_none() {
            return Err(format!("question {} has no text", i + 1));
        }
    }
    if all_recommended {
        if let Some(missing) = spec.questions.iter().position(|q| !q.options.iter().any(|o| o.recommended)) {
            return Err(format!("allRecommended: question {} has no recommended option", missing + 1));
        }
        spec.all_label = Some(all_label.unwrap_or_else(|| default_all_label.to_string()));
    }
    Ok(spec)
}

/// Text of a button message: the bot's text, then the questions (numbered when several) so each
/// block of buttons has its question on screen. A question already in the text is not repeated.
pub fn questions_text(spec: &ButtonSpec, text: &str) -> String {
    let intro = text.trim();
    let listed = if spec.questions.len() == 1 {
        spec.questions[0].text.clone().unwrap_or_default()
    } else {
        spec.questions
            .iter()
            .enumerate()
            .map(|(i, q)| format!("{}. {}", i + 1, q.text.as_deref().unwrap_or("")))
            .collect::<Vec<_>>()
            .join("\n")
    };
    if intro.is_empty() {
        return if listed.is_empty() { "Choose an option:".into() } else { listed };
    }
    if listed.is_empty() || intro.contains(&listed) {
        return text.to_string();
    }
    format!("{}\n\n{listed}", text.trim_end())
}

pub fn initial_answers(spec: &ButtonSpec) -> Answers {
    vec![None; spec.questions.len()]
}

fn button_label(spec: &ButtonSpec, q: usize, option: &ButtonOption) -> String {
    let prefix = if spec.questions.len() > 1 { format!("{}·", q + 1) } else { String::new() };
    format!("{prefix}{}{}", option.label, if option.recommended { " ⭐" } else { "" })
}

/// Inline keyboard for the open questions (one block of rows each); empty once all are answered.
pub fn keyboard(spec: &ButtonSpec, answers: &Answers) -> Vec<Vec<Button>> {
    let mut rows = Vec::new();
    for (q, question) in spec.questions.iter().enumerate() {
        if answers.get(q).copied().flatten().is_some() {
            continue;
        }
        let mut row: Vec<Button> = Vec::new();
        let mut chars = 0;
        for (o, option) in question.options.iter().enumerate() {
            let text = button_label(spec, q, option);
            let len = utf16_len(&text);
            if !row.is_empty() && (row.len() >= ROW_MAX_BUTTONS || chars + len > ROW_MAX_CHARS) {
                rows.push(std::mem::take(&mut row));
                chars = 0;
            }
            row.push(Button::new(text, format!("a:{q}:{o}")));
            chars += len;
        }
        if !row.is_empty() {
            rows.push(row);
        }
    }
    let open = answers.iter().filter(|a| a.is_none()).count();
    if let (false, Some(label), true) = (rows.is_empty(), &spec.all_label, open > 1) {
        rows.push(vec![Button::new(format!("⭐ {label}"), ALL_DATA)]);
    }
    rows
}

/// A tap's outcome: the new answers and what the tap answered.
#[derive(Debug, Clone, PartialEq)]
pub struct Tap {
    pub answers: Answers,
    pub answered: Vec<AnswerItem>,
}

/// Applies a tap; `None` when it answers nothing (unknown data, question already answered).
pub fn apply_tap(spec: &ButtonSpec, answers: &Answers, data: &str, message_text: &str) -> Option<Tap> {
    let mut next = answers.clone();
    next.resize(spec.questions.len(), None);
    let mut answered = Vec::new();
    let mut answer = |next: &mut Answers, q: usize, o: usize, all: bool| {
        let option = &spec.questions[q].options[o];
        next[q] = Some(o);
        answered.push(AnswerItem {
            kind: "button".into(),
            question: spec.questions[q].text.clone().unwrap_or_else(|| message_text.to_string()),
            question_index: q,
            options: vec![option.label.clone()],
            option_indexes: vec![o],
            recommended: Some(option.recommended),
            all: all.then_some(true),
        });
    };
    if data == ALL_DATA {
        spec.all_label.as_ref()?;
        for (q, question) in spec.questions.iter().enumerate() {
            if next[q].is_some() {
                continue;
            }
            if let Some(o) = question.options.iter().position(|opt| opt.recommended) {
                answer(&mut next, q, o, true);
            }
        }
    } else {
        let rest = data.strip_prefix("a:")?;
        let (q, o) = rest.split_once(':')?;
        if q.is_empty() || o.is_empty() || !q.bytes().chain(o.bytes()).all(|b| b.is_ascii_digit()) {
            return None;
        }
        let (q, o): (usize, usize) = (q.parse().ok()?, o.parse().ok()?);
        spec.questions.get(q)?.options.get(o)?;
        if next[q].is_some() {
            return None;
        }
        answer(&mut next, q, o, false);
    }
    (!answered.is_empty()).then_some(Tap { answers: next, answered })
}

/// The message text after answers: the original plus a ✅ line per answered question.
pub fn answered_text(text: &str, spec: &ButtonSpec, answers: &Answers) -> String {
    let lines: Vec<String> = spec
        .questions
        .iter()
        .enumerate()
        .filter_map(|(q, question)| {
            let o = answers.get(q).copied().flatten()?;
            let label = question.options.get(o).map_or("?", |opt| opt.label.as_str());
            Some(if spec.questions.len() > 1 {
                format!("✅ {} · {label}", q + 1)
            } else {
                format!("✅ {label}")
            })
        })
        .collect();
    if lines.is_empty() { text.to_string() } else { format!("{text}\n\n{}", lines.join("\n")) }
}

/// Webhook `text` for answers: the label alone for a single question, else one line each.
pub fn answers_text(questions: Option<usize>, answered: &[AnswerItem]) -> String {
    if answered.len() == 1 && questions.is_none_or(|n| n == 1) {
        return answered[0].options.join(", ");
    }
    answered
        .iter()
        .map(|a| format!("{}. {}: {}", a.question_index + 1, a.question, a.options.join(", ")))
        .collect::<Vec<_>>()
        .join("\n")
}

/// A poll vote as an answer; `None` for a retracted vote (no options).
pub fn poll_answer(question: &str, options: &[String], option_ids: &[u32]) -> Option<AnswerItem> {
    let ids: Vec<usize> = option_ids.iter().map(|&i| i as usize).filter(|&i| i < options.len()).collect();
    if ids.is_empty() {
        return None;
    }
    Some(AnswerItem {
        kind: "poll".into(),
        question: question.into(),
        question_index: 0,
        options: ids.iter().map(|&i| options[i].clone()).collect(),
        option_indexes: ids,
        recommended: None,
        all: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(v: Value) -> ButtonSpec {
        parse_buttons(&v, DEFAULT_ALL_LABEL).unwrap()
    }

    fn opt(label: &str, recommended: bool) -> ButtonOption {
        ButtonOption { label: label.into(), recommended }
    }

    fn b(text: &str, data: &str) -> Button {
        Button::new(text, data)
    }

    #[test]
    fn reads_the_short_form() {
        assert_eq!(
            parse(json!("Merge PR #12?:Yes, merge*|No;Deploy:now|later*")),
            ButtonSpec {
                questions: vec![
                    ButtonQuestion {
                        text: Some("Merge PR #12?".into()),
                        options: vec![opt("Yes, merge", true), opt("No", false)]
                    },
                    ButtonQuestion {
                        text: Some("Deploy".into()),
                        options: vec![opt("now", false), opt("later", true)]
                    },
                ],
                all_label: None,
            }
        );
        assert_eq!(
            parse(json!("A|B*")).questions[0],
            ButtonQuestion { text: None, options: vec![opt("A", false), opt("B", true)] }
        );
        assert_eq!(parse(json!("Time: which?:10h|11h")).questions[0].text.as_deref(), Some("Time: which?"));
    }

    #[test]
    fn reads_json_and_structured_input() {
        let from_array = parse(json!(r#"[{"text":"Q","options":["a*","b"]}]"#));
        assert_eq!(
            from_array.questions[0],
            ButtonQuestion { text: Some("Q".into()), options: vec![opt("a", true), opt("b", false)] }
        );
        let from_object = parse(json!(
            r#"{"questions":[{"question":"Q1","options":[{"label":"x","recommended":true}]},{"text":"Q2","options":["y*"]}],"allRecommended":true}"#
        ));
        assert_eq!(from_object.all_label.as_deref(), Some("All recommended"));
        assert_eq!(from_object.questions[0].text.as_deref(), Some("Q1"));
        assert_eq!(
            parse(json!({"questions": "Q1:a*|b;Q2:c*", "allRecommended": true})).all_label.as_deref(),
            Some("All recommended")
        );
        let custom = parse_buttons(
            &json!({"questions": "Q1:a*|b;Q2:c*", "allRecommended": true}),
            "Pick all suggested",
        )
        .unwrap();
        assert_eq!(custom.all_label.as_deref(), Some("Pick all suggested"));
    }

    #[test]
    fn rejects_unusable_input() {
        let err = |v: Value| parse_buttons(&v, DEFAULT_ALL_LABEL).unwrap_err();
        assert!(err(json!("Q1:a|b;c|d")).starts_with("question 2 has no text"));
        assert!(
            err(json!({"questions": "Q1:a*|b;Q2:c|d", "allRecommended": true}))
                .contains("question 2 has no recommended")
        );
        err(json!("[]"));
        err(json!("{not json"));
        err(json!(format!("Q:{}", "x".repeat(62))));
        err(json!(format!("Q:{}", (0..11).map(|i| i.to_string()).collect::<Vec<_>>().join("|"))));
    }

    fn spec() -> ButtonSpec {
        parse(json!({"questions": "Merge?:Yes*|No;Deploy?:Now|Later*", "allRecommended": true}))
    }

    #[test]
    fn numbers_labels_stars_the_recommended_and_adds_the_all_button() {
        let s = spec();
        assert_eq!(
            keyboard(&s, &initial_answers(&s)),
            vec![
                vec![b("1·Yes ⭐", "a:0:0"), b("1·No", "a:0:1")],
                vec![b("2·Now", "a:1:0"), b("2·Later ⭐", "a:1:1")],
                vec![b("⭐ All recommended", "a:all")],
            ]
        );
    }

    #[test]
    fn answers_one_at_a_time() {
        let s = spec();
        let first = apply_tap(&s, &initial_answers(&s), "a:1:0", "msg").unwrap();
        assert_eq!(first.answers, vec![None, Some(0)]);
        assert_eq!(
            first.answered,
            vec![AnswerItem {
                kind: "button".into(),
                question: "Deploy?".into(),
                question_index: 1,
                options: vec!["Now".into()],
                option_indexes: vec![0],
                recommended: Some(false),
                all: None,
            }]
        );
        assert_eq!(keyboard(&s, &first.answers), vec![vec![b("1·Yes ⭐", "a:0:0"), b("1·No", "a:0:1")]]);
        assert_eq!(apply_tap(&s, &first.answers, "a:1:1", "msg"), None);
        let second = apply_tap(&s, &first.answers, "a:0:1", "msg").unwrap();
        assert!(keyboard(&s, &second.answers).is_empty());
        assert_eq!(answered_text("Questions", &s, &second.answers), "Questions\n\n✅ 1 · No\n✅ 2 · Now");
    }

    #[test]
    fn answers_every_open_question_with_its_recommended_option() {
        let s = spec();
        let tap = apply_tap(&s, &initial_answers(&s), "a:all", "msg").unwrap();
        assert_eq!(tap.answers, vec![Some(0), Some(1)]);
        assert_eq!(
            tap.answered.iter().map(|a| (a.options[0].as_str(), a.all)).collect::<Vec<_>>(),
            vec![("Yes", Some(true)), ("Later", Some(true))]
        );
        assert_eq!(answers_text(Some(2), &tap.answered), "1. Merge?: Yes\n2. Deploy?: Later");
        // The serialized answer keeps the old field order.
        assert_eq!(
            serde_json::to_string(&tap.answered[0]).unwrap(),
            r#"{"type":"button","question":"Merge?","questionIndex":0,"options":["Yes"],"optionIndexes":[0],"recommended":true,"all":true}"#
        );
    }

    #[test]
    fn ignores_unknown_data() {
        let s = spec();
        assert_eq!(apply_tap(&s, &initial_answers(&s), "a:5:0", "msg"), None);
        assert_eq!(apply_tap(&s, &initial_answers(&s), "x", "msg"), None);
        let no_all = parse(json!("A|B"));
        assert_eq!(apply_tap(&no_all, &initial_answers(&no_all), "a:all", "msg"), None);
    }

    #[test]
    fn single_question_uses_the_message_text() {
        let single = parse(json!("Yes, merge*|No"));
        let tap = apply_tap(&single, &initial_answers(&single), "a:0:0", "Merge PR #12?").unwrap();
        assert_eq!(tap.answered[0].question, "Merge PR #12?");
        assert_eq!(answers_text(Some(1), &tap.answered), "Yes, merge");
        assert_eq!(answered_text("Merge PR #12?", &single, &tap.answers), "Merge PR #12?\n\n✅ Yes, merge");
        assert_eq!(
            keyboard(&single, &initial_answers(&single)),
            vec![vec![b("Yes, merge ⭐", "a:0:0"), b("No", "a:0:1")]]
        );
    }

    #[test]
    fn wraps_long_rows() {
        let wide = parse(json!(format!(
            "Q:{}",
            ["alpha one", "bravo two", "charlie three", "delta four", "echo"].join("|")
        )));
        let rows = keyboard(&wide, &initial_answers(&wide));
        assert!(rows.len() > 1);
        assert_eq!(rows.iter().flatten().count(), 5);
    }

    #[test]
    fn builds_message_text_from_the_questions() {
        let s = spec();
        assert_eq!(questions_text(&s, ""), "1. Merge?\n2. Deploy?");
        assert_eq!(questions_text(&parse(json!("Q?:a|b")), ""), "Q?");
        assert_eq!(questions_text(&parse(json!("a|b")), ""), "Choose an option:");
        assert_eq!(questions_text(&s, "Two questions"), "Two questions\n\n1. Merge?\n2. Deploy?");
        assert_eq!(questions_text(&parse(json!("a|b")), "Merge?"), "Merge?");
        assert_eq!(questions_text(&parse(json!("Merge?:a|b")), "Merge?"), "Merge?");
        assert_eq!(
            questions_text(&parse(json!("Merge?:a|b")), "PR #12 is green."),
            "PR #12 is green.\n\nMerge?"
        );
    }

    #[test]
    fn poll_answers() {
        let options: Vec<String> = ["a", "b", "c"].map(String::from).to_vec();
        let a = poll_answer("Where?", &options, &[0, 2]).unwrap();
        assert_eq!(a.options, vec!["a", "c"]);
        assert_eq!(
            serde_json::to_string(&a).unwrap(),
            r#"{"type":"poll","question":"Where?","questionIndex":0,"options":["a","c"],"optionIndexes":[0,2]}"#
        );
        assert_eq!(poll_answer("Where?", &options[..1], &[]), None);
        let ab: Vec<String> = ["a", "b"].map(String::from).to_vec();
        assert_eq!(answers_text(None, &[poll_answer("Q", &ab, &[0, 1]).unwrap()]), "a, b");
    }

    #[test]
    fn specs_round_trip_through_the_stored_json() {
        // Rows written by the TypeScript relay.
        let stored = r#"{"questions":[{"text":"Merge?","options":[{"label":"Yes","recommended":true},{"label":"No","recommended":false}]}],"allLabel":"All recommended"}"#;
        let s: ButtonSpec = serde_json::from_str(stored).unwrap();
        assert_eq!(serde_json::to_string(&s).unwrap(), stored);
        let answers: Answers = serde_json::from_str("[null,1]").unwrap();
        assert_eq!(answers, vec![None, Some(1)]);
    }
}
