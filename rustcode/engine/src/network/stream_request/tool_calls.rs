//! Streaming native tool-call accumulation, checkpointing, and speculative parsing.

use std::collections::HashMap;

use super::super::stream::NativeToolCallCheckpoint;

/// Hard limit on one streamed tool call's JSON arguments. The write_to_file
/// spec states it, so the model sees it before generating a large file.
pub(crate) const MAX_NATIVE_TOOL_ARGUMENT_BYTES: usize = 40 * 1024;
const MAX_INVALID_ARGUMENT_PREVIEW_BYTES: usize = 1024;
const MAX_NATIVE_CHECKPOINT_CALLS: usize = 64;
pub(super) const MAX_NATIVE_CHECKPOINT_TEXT_BYTES: usize = 256;

/// Tracks streamed tool-fence markers, including markers split across chunks.
#[cfg(test)]
#[derive(Default)]
struct ToolFenceCounter {
    seen: usize,
    tail: String,
}

#[cfg(test)]
impl ToolFenceCounter {
    const MARKER: &'static str = "```tool";

    fn push(&mut self, chunk: &str) -> usize {
        if chunk.is_empty() {
            return self.seen;
        }
        let mut window = std::mem::take(&mut self.tail);
        window.push_str(chunk);
        self.seen += window.matches(Self::MARKER).count();
        let carry = Self::MARKER.len() - 1;
        let mut kept: Vec<char> = window.chars().rev().take(carry).collect();
        kept.reverse();
        self.tail = kept.into_iter().collect();
        self.seen
    }
}

#[cfg(test)]
mod fence_counter_tests {
    use super::ToolFenceCounter;

    #[test]
    fn survives_chunk_boundaries() {
        let mut counter = ToolFenceCounter::default();
        assert_eq!(counter.push("some text ``"), 0);
        assert_eq!(counter.push("`to"), 0);
        assert_eq!(counter.push("ol\n{\"name\": \"grep\"}"), 1);
        assert_eq!(counter.push("```tool\n{}\n```\n```tool\n{}"), 3);
        assert_eq!(counter.push(" and then I will check the results"), 3);
    }
}

#[derive(Debug, Default)]
pub(super) struct ToolAccumulatorSet {
    pub(super) calls: Vec<ToolAccumulator>,
    pub(super) by_index: HashMap<usize, usize>,
    by_id: HashMap<String, usize>,
}

#[derive(Debug)]
pub(super) struct ToolAccumulator {
    pub(super) index: Option<usize>,
    pub(super) id: String,
    pub(super) name: String,
    pub(super) arguments: String,
    pub(super) argument_bytes: usize,
    pub(super) arguments_overflowed: bool,
}

impl ToolAccumulator {
    fn new() -> Self {
        Self {
            index: None,
            id: String::new(),
            name: String::new(),
            arguments: String::new(),
            argument_bytes: 0,
            arguments_overflowed: false,
        }
    }
}

impl ToolAccumulatorSet {
    /// Resolve a streamed tool call without treating a missing index as index
    /// zero. Providers commonly omit `index` while still sending stable IDs.
    /// If neither identity is present, each delta gets a new accumulator: this
    /// deliberately fails closed instead of guessing that unrelated fragments
    /// belong to one JSON document.
    fn resolve(&mut self, index: Option<usize>, id: Option<&str>) -> usize {
        let call_index = index
            .and_then(|index| self.by_index.get(&index).copied())
            .or_else(|| id.and_then(|id| self.by_id.get(id).copied()))
            .unwrap_or_else(|| {
                let index = self.calls.len();
                self.calls.push(ToolAccumulator::new());
                index
            });

        if let Some(index) = index {
            self.by_index.insert(index, call_index);
        }
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            self.by_id.insert(id.to_owned(), call_index);
        }
        call_index
    }

    pub(super) fn add_delta(&mut self, tc: &serde_json::Value) -> usize {
        let index = tc
            .get("index")
            .and_then(|index| index.as_u64())
            .map(|index| index as usize);
        let id = tc.get("id").and_then(|id| id.as_str());
        let call_index = self.resolve(index, id);
        let acc = &mut self.calls[call_index];
        if let Some(index) = index {
            acc.index = Some(index);
        }
        if acc.id.is_empty() {
            if let Some(id) = id.filter(|id| !id.is_empty()) {
                acc.id = id.to_owned();
            }
        }
        if acc.name.is_empty() {
            if let Some(name) = tc
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(|name| name.as_str())
            {
                acc.name = name.to_owned();
            }
        }
        if let Some(arguments) = tc
            .get("function")
            .and_then(|function| function.get("arguments"))
            .and_then(|arguments| arguments.as_str())
        {
            acc.argument_bytes = acc.argument_bytes.saturating_add(arguments.len());
            if append_bounded_native_arguments(&mut acc.arguments, arguments) {
                acc.arguments_overflowed = true;
            }
        }
        call_index
    }

    pub(super) fn checkpoints(&self) -> Vec<NativeToolCallCheckpoint> {
        self.calls
            .iter()
            .take(MAX_NATIVE_CHECKPOINT_CALLS)
            .filter(|call| {
                !call.id.is_empty() || !call.name.is_empty() || !call.arguments.is_empty()
            })
            .map(|call| {
                let (parsed_complete, mut diagnostic) =
                    match serde_json::from_str::<serde_json::Value>(&call.arguments) {
                        Ok(value) if value.is_object() => (true, String::new()),
                        Ok(_) => (false, "tool arguments must be a JSON object".to_owned()),
                        Err(error) => (false, bounded_checkpoint_text(&error.to_string())),
                    };
                let arguments_complete = if call.arguments_overflowed {
                    if diagnostic.is_empty() {
                        diagnostic = "tool arguments exceeded the local streaming limit".to_owned();
                    }
                    false
                } else {
                    parsed_complete
                };
                NativeToolCallCheckpoint {
                    index: call.index,
                    call_id: (!call.id.is_empty()).then(|| bounded_checkpoint_text(&call.id)),
                    tool_name: bounded_checkpoint_text(&call.name),
                    argument_bytes: call.argument_bytes,
                    arguments_complete,
                    arguments_overflowed: call.arguments_overflowed,
                    argument_fingerprint: argument_fingerprint(&call.arguments),
                    diagnostic,
                }
            })
            .collect()
    }

    pub(super) fn into_tool_calls(&self) -> (Vec<String>, Vec<crate::tools::ToolCallEnvelope>) {
        let mut streamed_call_ids: Vec<String> = Vec::new();
        let mut native_tool_calls: Vec<crate::tools::ToolCallEnvelope> = Vec::new();
        let mut call_order: Vec<usize> = (0..self.calls.len()).collect();
        // Indexed streams have a provider-defined response order. Unidentified
        // deltas retain arrival order and are placed after identified calls.
        call_order.sort_by_key(|&position| {
            let acc = &self.calls[position];
            (
                acc.index.is_none(),
                acc.index.unwrap_or(usize::MAX),
                position,
            )
        });
        for (position, call_index) in call_order.into_iter().enumerate() {
            let acc = &self.calls[call_index];
            if acc.name.is_empty() {
                continue;
            }

            let args_json = if acc.arguments_overflowed {
                serde_json::json!({
                    "_invalid_arguments": {
                        "kind": "argument_limit",
                        "original_bytes_at_least": acc.argument_bytes,
                        "max_bytes": MAX_NATIVE_TOOL_ARGUMENT_BYTES,
                        "truncated": true,
                        "execution": "rejected",
                    },
                    "_parse_error": "tool arguments exceeded the local streaming limit",
                    "_recovery": "No tool was executed. Emit one smaller complete call or use a focused edit; never continue from the truncated preview.",
                })
            } else {
                parse_native_tool_arguments(&acc.arguments)
            };

            let call_id = if acc.id.is_empty() {
                format!("call_{position}")
            } else {
                acc.id.clone()
            };
            streamed_call_ids.push(call_id.clone());
            native_tool_calls.push(crate::tools::ToolCallEnvelope {
                call_id,
                tool_name: acc.name.clone(),
                arguments: args_json,
            });
        }
        (streamed_call_ids, native_tool_calls)
    }
}

fn bounded_checkpoint_text(value: &str) -> String {
    let end = value.floor_char_boundary(MAX_NATIVE_CHECKPOINT_TEXT_BYTES.min(value.len()));
    let mut bounded = value[..end]
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    if end < value.len() {
        bounded.push('…');
    }
    bounded
}

pub(super) fn argument_fingerprint(value: &str) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in value.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn invalid_argument_marker(raw: &str, kind: &str, error: impl Into<String>) -> serde_json::Value {
    let preview_end = raw.floor_char_boundary(raw.len().min(MAX_INVALID_ARGUMENT_PREVIEW_BYTES));
    serde_json::json!({
        "_invalid_arguments": {
            "kind": kind,
            "original_bytes": raw.len(),
            "preview": &raw[..preview_end],
            "truncated": raw.len() > preview_end,
            "execution": "rejected",
        },
        "_parse_error": error.into(),
        "_recovery": "No tool was executed. Emit one complete JSON object with the full arguments; do not rely on the preview.",
    })
}

pub(super) fn append_bounded_native_arguments(target: &mut String, chunk: &str) -> bool {
    let remaining = MAX_NATIVE_TOOL_ARGUMENT_BYTES.saturating_sub(target.len());
    let keep = chunk.floor_char_boundary(chunk.len().min(remaining));
    target.push_str(&chunk[..keep]);
    keep < chunk.len()
}

/// Preserve bounded malformed-argument metadata for validation and model
/// feedback. Raw provider output is never replayed wholesale into history.
pub(crate) fn parse_native_tool_arguments(raw: &str) -> serde_json::Value {
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(value) if value.is_object() => value,
        Ok(_) => {
            invalid_argument_marker(raw, "invalid_shape", "tool arguments must be a JSON object")
        }
        Err(error) => invalid_argument_marker(
            raw,
            if error.is_eof() {
                "incomplete_syntax"
            } else {
                "invalid_syntax"
            },
            error.to_string(),
        ),
    }
}

/// Speculatively parse partial JSON argument fragments emitted chunk-by-chunk
/// by the model over SSE, allowing the TUI to project tool names and targets in real time.
pub(crate) fn parse_speculative_arguments(raw: &str) -> serde_json::Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return serde_json::json!({});
    }

    // 1. Exact parse if complete
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if value.is_object() {
            return value;
        }
    }

    // 2. Synthesize closing quotes / brackets / braces for in-flight streams
    let mut repaired = trimmed.to_string();
    let mut in_quote = false;
    let mut escaped = false;
    for ch in repaired.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            in_quote = !in_quote;
        }
    }
    if in_quote {
        repaired.push('"');
    }
    let open_braces = repaired.chars().filter(|&c| c == '{').count();
    let close_braces = repaired.chars().filter(|&c| c == '}').count();
    for _ in close_braces..open_braces {
        repaired.push('}');
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&repaired) {
        if value.is_object() {
            return value;
        }
    }

    // 3. Fallback: Extract key arguments via pattern matching from partial stream
    let mut map = serde_json::Map::new();
    for (key, re) in SPECULATIVE_ARGUMENT_PATTERNS.iter() {
        if let Some(caps) = re.captures(trimmed) {
            if let Some(m) = caps.get(1) {
                map.insert(
                    (*key).to_string(),
                    serde_json::Value::String(m.as_str().replace(r#"\""#, "\"")),
                );
            }
        }
    }
    serde_json::Value::Object(map)
}

/// One pattern per argument worth showing while a tool call is still
/// streaming. Compiled once: `parse_speculative_arguments` runs on every
/// argument delta, and a delta that ends mid-key or mid-escape always reaches
/// this fallback.
static SPECULATIVE_ARGUMENT_PATTERNS: std::sync::LazyLock<Vec<(&'static str, regex::Regex)>> =
    std::sync::LazyLock::new(|| {
        [
            "TargetFile",
            "AbsolutePath",
            "path",
            "DirectoryPath",
            "SearchPath",
            "CommandLine",
            "command",
            "pattern",
            "Query",
            "query",
            "name",
            "src",
            "dest",
        ]
        .into_iter()
        .map(|key| {
            let pattern = format!(r#""{}"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"#, key);
            let re = regex::Regex::new(&pattern).expect("speculative argument regex");
            (key, re)
        })
        .collect()
    });

/// Speculatively extract tool name and arguments from an in-flight text-fenced tool call (```tool ...).
pub(crate) fn parse_speculative_text_tool_call(
    content: &str,
) -> Option<(String, serde_json::Value)> {
    let pos = content
        .rfind("```tool\n")
        .or_else(|| content.rfind("```tool\r\n"))?;
    let tail = &content[pos + 7..];
    if tail.contains("\n```") {
        return None;
    }
    let parsed = parse_speculative_arguments(tail);
    let name = parsed.get("name").and_then(|n| n.as_str())?.to_string();
    let args = parsed
        .get("arguments")
        .cloned()
        .unwrap_or(serde_json::json!({}));
    Some((name, args))
}

/// Speculatively extract a native [TOOL_CALLS]name[ARGS]{...} call. Native
/// tool output is streamed as plain text, so the name must become visible
/// before the argument object is complete.
pub(crate) fn parse_speculative_native_tool_call(
    content: &str,
) -> Option<(String, serde_json::Value)> {
    let marker = "[TOOL_CALLS]";
    let pos = content.rfind(marker)?;
    let tail = content[pos + marker.len()..].trim_start();
    let name_end = tail
        .char_indices()
        .find_map(|(index, character)| {
            (!character.is_ascii_alphanumeric() && character != '_' && character != '-')
                .then_some(index)
        })
        .unwrap_or(tail.len());
    if name_end == 0 {
        return None;
    }

    let name = tail[..name_end].to_owned();
    let arguments = tail[name_end..]
        .find('{')
        .map(|start| parse_speculative_arguments(&tail[name_end + start..]))
        .unwrap_or_else(|| serde_json::json!({}));
    Some((name, arguments))
}
