//! Machine load and pressure stats for the CLI and other engine callers.

use serde_json::Value;

/// Sample this computer's live CPU, memory, disk, load and pressure warnings.
pub fn stats() -> Value {
    crate::acp::machine_stats::sample()
}

/// Fill `pressure` and `warnings` on a stats payload returned by an older
/// engine that did not compute them itself.
pub fn ensure_pressure(value: &mut Value) {
    crate::acp::machine_stats::ensure_pressure(value);
}
