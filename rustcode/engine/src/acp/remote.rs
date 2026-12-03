//! `/remote` for ACP clients such as the macOS app.
//!
//! The engine owns the sharing bridge: it registers the session with the local
//! gateway, publishes the same snapshots and events as the terminal, applies
//! commands from paired devices, and runs prompts that arrive there. The
//! client only asks for status, a fresh pairing offer, or to turn sharing off,
//! and renders the answer.

mod harness;
mod host;
mod manager;
mod protocol;
mod session;
mod share;
mod sink;
#[cfg(test)]
mod tests;

pub(crate) use host::{connect_code, enabled};
pub(crate) use manager::{RemoteManager, StartError, ThreadStart};
pub(crate) use protocol::{
    MAX_SHARED_SESSIONS, REMOTE_CAPABILITY_VERSION, RemoteAnswerRequest, RemoteConnectCodeRequest,
    RemotePairRequest, RemoteRevokeRequest, RemoteStartRequest, RemoteStatusRequest,
    RemoteStopRequest,
};
pub(crate) use session::RemoteSession;
