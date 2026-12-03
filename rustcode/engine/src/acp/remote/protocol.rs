//! ACP JSON-RPC request types and constants for `_rustcode/remote*`.

use serde::{Deserialize, Serialize};

pub(crate) const REMOTE_CAPABILITY_VERSION: u64 = 1;

/// Shared threads the gateway holds per host (`SessionHub`'s own bound). A
/// Mac with more threads open shares the ones used most recently.
pub(crate) const MAX_SHARED_SESSIONS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/remote", response = serde_json::Value)]
pub(crate) struct RemoteStatusRequest {
    /// The thread to report on; empty for the machine itself (Settings ›
    /// Remote access).
    #[serde(default)]
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/remote/start", response = serde_json::Value)]
pub(crate) struct RemoteStartRequest {
    /// The thread to share; empty switches remote access on for the machine.
    #[serde(default)]
    pub session_id: String,
    /// Ask for a pairing offer as soon as the gateway is connected.
    #[serde(default)]
    pub pair: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/remote/pair", response = serde_json::Value)]
pub(crate) struct RemotePairRequest {
    /// The thread whose share shows the code; empty pairs the machine.
    #[serde(default)]
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/remote/stop", response = serde_json::Value)]
pub(crate) struct RemoteStopRequest {
    #[serde(default)]
    pub session_id: String,
}

/// Accept or deny a device's connection request (`connectRequests` in the
/// machine's status). The answer is the machine's status plus
/// `connectAnswer`; on acceptance it carries the code to show, the only copy.
#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/remote/answer", response = serde_json::Value)]
pub(crate) struct RemoteAnswerRequest {
    pub id: String,
    pub accept: bool,
}

/// Create a connect code for another computer (Settings › Machines › Create
/// connect code), or withdraw the open one with `cancel`. The answer is the
/// machine's status plus `connectCode` (shown once) or `connectCodeError`.
#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/remote/connect_code", response = serde_json::Value)]
pub(crate) struct RemoteConnectCodeRequest {
    #[serde(default)]
    pub cancel: bool,
}

/// Forget a paired device and close its connections. The answer is the
/// machine's status plus `revoked`, or `revokeError`.
#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[serde(rename_all = "camelCase")]
#[request(method = "_rustcode/remote/revoke", response = serde_json::Value)]
pub(crate) struct RemoteRevokeRequest {
    pub device_id: String,
}
