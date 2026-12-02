//! SSE line reading, progress deadlines, and provider stream error classification.

use tokio::io::AsyncBufReadExt;

use super::super::lifecycle::{StreamFailure, StreamFailureKind};
#[cfg(test)]
use super::super::retry;

const RESPONSE_BODY_DECODE_ERROR: &str = "error decoding response body";

#[derive(Debug)]
pub(super) enum SseReadError {
    Timeout {
        kind: StreamFailureKind,
        partial_event_bytes: usize,
    },
    Io(String),
}

impl SseReadError {
    pub(super) fn kind(&self) -> StreamFailureKind {
        match self {
            Self::Timeout { kind, .. } => *kind,
            Self::Io(error)
                if error.to_ascii_lowercase().contains("timed out")
                    || error.to_ascii_lowercase().contains("timeout") =>
            {
                // reqwest's transport-level read timeout can surface through
                // StreamReader as an I/O error instead of reaching the
                // application-level timeout wrapper. Keep it recoverable and
                // visible as the same idle-stream failure.
                StreamFailureKind::StreamIdleTimeout
            }
            Self::Io(error) if error.contains("invalid UTF-8") => StreamFailureKind::MalformedSse,
            Self::Io(error) if error.contains(RESPONSE_BODY_DECODE_ERROR) => {
                StreamFailureKind::ResponseBodyDecode
            }
            Self::Io(_) => StreamFailureKind::ProviderError,
        }
    }

    pub(super) fn partial_event_bytes(&self) -> usize {
        match self {
            Self::Timeout {
                partial_event_bytes,
                ..
            } => *partial_event_bytes,
            Self::Io(_) => 0,
        }
    }
}

impl std::fmt::Display for SseReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Timeout {
                kind,
                partial_event_bytes,
            } => write!(
                f,
                "SSE stream {kind} after {partial_event_bytes} partial event bytes"
            ),
            Self::Io(error) => write!(f, "SSE stream read failed: {error}"),
        }
    }
}

#[cfg(test)]
mod sse_read_error_tests {
    use super::{RESPONSE_BODY_DECODE_ERROR, SseReadError};
    use crate::network::lifecycle::StreamFailureKind;

    #[test]
    fn classifies_response_body_decode_errors_without_misclassifying_utf8() {
        assert_eq!(
            SseReadError::Io(RESPONSE_BODY_DECODE_ERROR.to_owned()).kind(),
            StreamFailureKind::ResponseBodyDecode
        );
        assert_eq!(
            SseReadError::Io("SSE stream contained invalid UTF-8".to_owned()).kind(),
            StreamFailureKind::MalformedSse
        );
        assert_eq!(
            SseReadError::Io(
                "SSE stream contained invalid UTF-8: error decoding response body".to_owned()
            )
            .kind(),
            StreamFailureKind::MalformedSse
        );
        assert_eq!(
            SseReadError::Io("error decoding response body: connection reset".to_owned()).kind(),
            StreamFailureKind::ResponseBodyDecode
        );
        assert_eq!(
            SseReadError::Io("request or response body error: operation timed out".to_owned())
                .kind(),
            StreamFailureKind::StreamIdleTimeout
        );
        assert_eq!(
            SseReadError::Io("connection reset by peer".to_owned()).kind(),
            StreamFailureKind::ProviderError
        );
    }
}

/// Backwards-compatible helper used by focused parser tests.  The streaming
/// request uses [`read_sse_line_with_state`] so the first meaningful event has
/// its own deadline.
#[cfg(test)]
pub(super) async fn read_sse_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    line_buf: &mut String,
) -> Result<usize, SseReadError> {
    read_sse_line_with_state(reader, line_buf, false, retry::STREAM_IDLE_TIMEOUT).await
}

pub(super) async fn read_sse_line_with_state<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    line_buf: &mut String,
    waiting_for_first_event: bool,
    timeout: std::time::Duration,
) -> Result<usize, SseReadError> {
    let mut bytes = Vec::new();

    loop {
        let (chunk_len, line_complete) = {
            let chunk = match tokio::time::timeout(timeout, reader.fill_buf()).await {
                Ok(Ok(chunk)) => chunk,
                Ok(Err(error)) => return Err(SseReadError::Io(error.to_string())),
                Err(_) => {
                    return Err(SseReadError::Timeout {
                        kind: if waiting_for_first_event {
                            StreamFailureKind::FirstEventTimeout
                        } else {
                            StreamFailureKind::StreamIdleTimeout
                        },
                        partial_event_bytes: bytes.len(),
                    });
                }
            };

            if chunk.is_empty() {
                if bytes.is_empty() {
                    return Ok(0);
                }
                break;
            }

            let chunk_len = chunk
                .iter()
                .position(|&byte| byte == b'\n')
                .map_or(chunk.len(), |newline| newline + 1);
            bytes.extend_from_slice(&chunk[..chunk_len]);
            (chunk_len, chunk[chunk_len - 1] == b'\n')
        };
        reader.consume(chunk_len);

        if line_complete {
            break;
        }
    }

    let line = std::str::from_utf8(&bytes).map_err(|error| {
        SseReadError::Io(format!("SSE stream contained invalid UTF-8: {error}"))
    })?;
    line_buf.push_str(line);
    Ok(bytes.len())
}

/// Absolute read deadline for the SSE stream loop.
///
/// While no meaningful event arrived, the first-event budget
/// (`FIRST_EVENT_TIMEOUT` since headers) applies; afterwards the idle budget
/// (`STREAM_IDLE_TIMEOUT` since the last meaningful event) applies. Only
/// meaningful events move the progress markers — keep-alive blank/comment
/// lines and partial line bytes must not extend these budgets, otherwise a
/// provider or proxy emitting periodic blank lines could stall the stream
/// forever without any timeout firing.
#[cfg(test)]
pub(super) fn sse_progress_deadline(
    first_event_deadline: tokio::time::Instant,
    last_progress: tokio::time::Instant,
    events_received: usize,
) -> tokio::time::Instant {
    sse_progress_deadline_with_timeouts(
        first_event_deadline,
        last_progress,
        events_received,
        retry::STREAM_IDLE_TIMEOUT,
    )
}

pub(super) fn sse_progress_deadline_with_timeouts(
    first_event_deadline: tokio::time::Instant,
    last_progress: tokio::time::Instant,
    events_received: usize,
    stream_idle_timeout: std::time::Duration,
) -> tokio::time::Instant {
    if events_received == 0 {
        first_event_deadline.min(last_progress + stream_idle_timeout)
    } else {
        last_progress + stream_idle_timeout
    }
}

pub(super) fn stream_error_from_event(
    error: &serde_json::Value,
    bytes_received: usize,
    events_received: usize,
) -> StreamFailure {
    let status = error
        .get("status_code")
        .and_then(|value| value.as_u64())
        .and_then(|value| u16::try_from(value).ok());
    let message = error
        .get("message")
        .and_then(|value| value.as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| error.to_string());
    let code = error.get("code").and_then(|value| value.as_str());
    let detail = match code {
        Some(code @ "subscription_sharing_usage_limit_exceeded") => format!(
            "ChatGPT plan usage limit reached ({code}): {message}. Wait for the account limit to reset or select another eligible ChatGPT account. RustCode did not retry with an API key."
        ),
        Some(code @ "subscription_sharing_usage_unavailable") => format!(
            "ChatGPT plan usage is unavailable ({code}): {message}. Check the selected account's plan usage permission and sign in again if needed. RustCode did not retry with an API key."
        ),
        Some("response_incomplete") => format!(
            "ChatGPT Responses request ended without a completed response: {message}. Review the response limit and retry the request."
        ),
        Some(code) => format!("{message} ({code})"),
        None => message,
    };
    StreamFailure {
        kind: StreamFailureKind::ProviderError,
        status,
        detail: Some(detail),
        bytes_received,
        events_received,
        partial_event_bytes: 0,
    }
}
