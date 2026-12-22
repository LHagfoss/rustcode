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
        SseReadError::Io("request or response body error: operation timed out".to_owned()).kind(),
        StreamFailureKind::StreamIdleTimeout
    );
    assert_eq!(
        SseReadError::Io("connection reset by peer".to_owned()).kind(),
        StreamFailureKind::ProviderError
    );
}
