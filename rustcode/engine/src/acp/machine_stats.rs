//! `_rustcode/machine/stats`: this computer's live load for the machine stats
//! card (Settings › Machines and a thread's Machine row): CPU, memory, disk,
//! network totals, uptime and load average. Read-only numbers, so a paired
//! device at `read` access may ask. Network counters are totals since boot;
//! the app turns two answers into a rate. CPU use is measured between calls
//! against one kept `System`, so the first answer waits one short sample.
//! The engine's own health rides along: its resident memory and how long the
//! request waited for the async runtime before it ran (`engineLagMs`), which
//! grows when something blocks the runtime.

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sysinfo::{Disks, Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System};

/// `_rustcode/machine/stats`.
#[derive(
    Debug,
    Clone,
    Default,
    serde::Serialize,
    serde::Deserialize,
    agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/machine/stats", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MachineStatsRequest {}

/// The samplers kept between calls, so CPU use and counters have a baseline.
struct Samplers {
    system: System,
    networks: Networks,
}

static SAMPLERS: Mutex<Option<Samplers>> = Mutex::new(None);

/// Network interfaces that never leave this computer.
fn is_loopback(name: &str) -> bool {
    name == "lo" || name.starts_with("lo0") || name.eq_ignore_ascii_case("loopback")
}

/// The disk holding the home folder: the mount with the longest matching
/// path, so a Mac reports its data volume rather than the sealed system one.
fn home_disk(disks: &Disks) -> Option<(u64, u64)> {
    let home = crate::home::home_dir().unwrap_or_else(|| std::path::PathBuf::from("/"));
    disks
        .list()
        .iter()
        .filter(|disk| home.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().as_os_str().len())
        .map(|disk| (disk.total_space(), disk.available_space()))
}

/// Overall load pressure on a machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PressureLevel {
    Ok,
    Warn,
    High,
}

impl PressureLevel {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Warn => "warn",
            Self::High => "high",
        }
    }
}

/// Which subsystem triggered a pressure warning.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WarningKind {
    Memory,
    Disk,
    Cpu,
    EngineLag,
}

/// One actionable warning derived from a machine stats sample.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PressureWarning {
    pub(crate) kind: WarningKind,
    pub(crate) severity: PressureLevel,
    pub(crate) summary: String,
    pub(crate) detail: String,
}

/// Inputs used to classify machine load pressure.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PressureInput {
    pub(crate) cpu_percent: f64,
    pub(crate) load_one: f64,
    pub(crate) cores: usize,
    pub(crate) memory_used_bytes: u64,
    pub(crate) memory_total_bytes: u64,
    pub(crate) disk_used_bytes: u64,
    pub(crate) disk_total_bytes: u64,
    pub(crate) engine_lag_ms: Option<f64>,
}

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * 1024 * 1024;

fn format_bytes_binary(bytes: u64) -> String {
    const UNITS: [&str; 6] = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit + 1 < UNITS.len() {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn format_lag(ms: f64) -> String {
    if ms >= 1000.0 {
        format!("{:.1} s", ms / 1000.0)
    } else if ms < 10.0 {
        format!("{ms:.1} ms")
    } else {
        format!("{} ms", ms.round() as u64)
    }
}

/// Classify CPU, memory, disk and engine runtime lag into warnings and an
/// overall pressure level.
pub(crate) fn assess_pressure(input: &PressureInput) -> (PressureLevel, Vec<PressureWarning>) {
    let mut warnings = Vec::new();

    if input.memory_total_bytes > 0 {
        let used_pct = (100.0 * input.memory_used_bytes as f64) / input.memory_total_bytes as f64;
        let free = input
            .memory_total_bytes
            .saturating_sub(input.memory_used_bytes);
        let severe = used_pct >= 93.0 || (input.memory_total_bytes >= 4 * GIB && free < 512 * MIB);
        let elevated =
            used_pct >= 85.0 || (input.memory_total_bytes >= 4 * GIB && free < 1536 * MIB);
        if severe {
            warnings.push(PressureWarning {
                kind: WarningKind::Memory,
                severity: PressureLevel::High,
                summary: "Memory nearly full".to_owned(),
                detail: format!("{used_pct:.0}% used ({} free)", format_bytes_binary(free)),
            });
        } else if elevated {
            warnings.push(PressureWarning {
                kind: WarningKind::Memory,
                severity: PressureLevel::Warn,
                summary: "Memory pressure".to_owned(),
                detail: format!("{used_pct:.0}% used ({} free)", format_bytes_binary(free)),
            });
        }
    }

    if input.disk_total_bytes > 0 {
        let used_pct = (100.0 * input.disk_used_bytes as f64) / input.disk_total_bytes as f64;
        let free = input.disk_total_bytes.saturating_sub(input.disk_used_bytes);
        let severe = used_pct >= 95.0 || (input.disk_total_bytes >= 20 * GIB && free < 3 * GIB);
        let elevated = used_pct >= 88.0 || (input.disk_total_bytes >= 20 * GIB && free < 10 * GIB);
        if severe {
            warnings.push(PressureWarning {
                kind: WarningKind::Disk,
                severity: PressureLevel::High,
                summary: "Disk nearly full".to_owned(),
                detail: format!("{used_pct:.0}% used ({} free)", format_bytes_binary(free)),
            });
        } else if elevated {
            warnings.push(PressureWarning {
                kind: WarningKind::Disk,
                severity: PressureLevel::Warn,
                summary: "Low disk space".to_owned(),
                detail: format!("{used_pct:.0}% used ({} free)", format_bytes_binary(free)),
            });
        }
    }

    let cores = input.cores.max(1);
    let load_per_core = finite(input.load_one) / cores as f64;
    let cpu_pct = finite(input.cpu_percent).clamp(0.0, 100.0);
    let core_label = if cores == 1 { "core" } else { "cores" };
    if load_per_core >= 2.5 || (load_per_core >= 1.8 && cpu_pct >= 95.0) {
        warnings.push(PressureWarning {
            kind: WarningKind::Cpu,
            severity: PressureLevel::High,
            summary: "Heavy CPU load".to_owned(),
            detail: format!(
                "load {:.2} on {cores} {core_label} · {cpu_pct:.0}% CPU",
                finite(input.load_one),
            ),
        });
    } else if load_per_core >= 1.5 || cpu_pct >= 90.0 {
        warnings.push(PressureWarning {
            kind: WarningKind::Cpu,
            severity: PressureLevel::Warn,
            summary: "High CPU load".to_owned(),
            detail: format!(
                "load {:.2} on {cores} {core_label} · {cpu_pct:.0}% CPU",
                finite(input.load_one),
            ),
        });
    }

    if let Some(lag) = input.engine_lag_ms.map(finite) {
        if lag >= 500.0 {
            warnings.push(PressureWarning {
                kind: WarningKind::EngineLag,
                severity: PressureLevel::High,
                summary: "Engine runtime stalled".to_owned(),
                detail: format!("{} event-loop lag", format_lag(lag)),
            });
        } else if lag >= 150.0 {
            warnings.push(PressureWarning {
                kind: WarningKind::EngineLag,
                severity: PressureLevel::Warn,
                summary: "Engine runtime lagging".to_owned(),
                detail: format!("{} event-loop lag", format_lag(lag)),
            });
        }
    }

    let level = warnings
        .iter()
        .map(|warning| warning.severity)
        .max()
        .unwrap_or(PressureLevel::Ok);
    (level, warnings)
}

/// Populate `pressure` and `warnings` on a stats JSON payload when an older
/// engine omitted them.
pub(crate) fn ensure_pressure(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    if object.get("pressure").and_then(Value::as_str).is_some()
        && object.get("warnings").and_then(Value::as_array).is_some()
    {
        return;
    }
    let input = PressureInput {
        cpu_percent: object
            .get("cpuPercent")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        load_one: object
            .get("load")
            .and_then(Value::as_array)
            .and_then(|load| load.first())
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
        cores: object
            .get("cores")
            .and_then(Value::as_u64)
            .map_or(1, |n| (n as usize).max(1)),
        memory_used_bytes: object
            .get("memoryUsedBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        memory_total_bytes: object
            .get("memoryTotalBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        disk_used_bytes: object
            .get("diskUsedBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        disk_total_bytes: object
            .get("diskTotalBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        engine_lag_ms: object.get("engineLagMs").and_then(Value::as_f64),
    };
    let (pressure, warnings) = assess_pressure(&input);
    object.insert("pressure".to_owned(), json!(pressure.as_str()));
    object.insert("warnings".to_owned(), json!(warnings));
}

/// This computer now.
pub(crate) fn sample() -> Value {
    sample_with_optional_lag(None)
}

/// [`sample`] with how long the request waited for the runtime.
fn sample_with_lag(lag: Duration) -> Value {
    sample_with_optional_lag(Some(lag))
}

fn sample_with_optional_lag(lag: Option<Duration>) -> Value {
    let mut guard = SAMPLERS.lock().unwrap_or_else(|poison| poison.into_inner());
    let samplers = guard.get_or_insert_with(|| {
        let mut system = System::new();
        system.refresh_cpu_usage();
        std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
        Samplers {
            system,
            networks: Networks::new_with_refreshed_list(),
        }
    });
    samplers.system.refresh_cpu_usage();
    samplers.system.refresh_memory();
    samplers.networks.refresh(true);
    let engine_pid = Pid::from_u32(std::process::id());
    samplers.system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[engine_pid]),
        true,
        ProcessRefreshKind::nothing().with_memory(),
    );
    let engine_memory = samplers
        .system
        .process(engine_pid)
        .map_or(0, |process| process.memory());

    let (received, sent) = samplers
        .networks
        .iter()
        .filter(|(name, _)| !is_loopback(name))
        .fold((0u64, 0u64), |(rx, tx), (_, data)| {
            (
                rx.saturating_add(data.total_received()),
                tx.saturating_add(data.total_transmitted()),
            )
        });
    let cpu = samplers.system.global_cpu_usage();
    let memory_total = samplers.system.total_memory();
    let memory_used = memory_total.saturating_sub(samplers.system.available_memory());
    let cores = samplers.system.cpus().len();
    drop(guard);

    let load = System::load_average();
    let (disk_total, disk_free) = home_disk(&Disks::new_with_refreshed_list()).unwrap_or((0, 0));
    let disk_used = disk_total.saturating_sub(disk_free);
    let resolved_cores = if cores > 0 {
        cores
    } else {
        std::thread::available_parallelism().map_or(1, |n| n.get())
    };
    let cpu_percent = finite(f64::from(cpu)).clamp(0.0, 100.0);
    let load_one = finite(load.one);
    let engine_lag_ms = lag.map(lag_ms);
    let (pressure, warnings) = assess_pressure(&PressureInput {
        cpu_percent,
        load_one,
        cores: resolved_cores,
        memory_used_bytes: memory_used,
        memory_total_bytes: memory_total,
        disk_used_bytes: disk_used,
        disk_total_bytes: disk_total,
        engine_lag_ms,
    });
    let sampled_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64);
    let mut answer = json!({
        "hostName": System::host_name().unwrap_or_default(),
        "uptimeSecs": System::uptime(),
        "load": [load_one, finite(load.five), finite(load.fifteen)],
        "cores": resolved_cores,
        "cpuPercent": cpu_percent,
        "memoryUsedBytes": memory_used,
        "memoryTotalBytes": memory_total,
        "diskUsedBytes": disk_used,
        "diskTotalBytes": disk_total,
        "networkReceivedBytes": received,
        "networkSentBytes": sent,
        "engineMemoryBytes": engine_memory,
        "sampledAtMs": sampled_at_ms,
        "pressure": pressure.as_str(),
        "warnings": warnings,
    });
    if let Some(ms) = engine_lag_ms {
        answer["engineLagMs"] = json!(ms);
    }
    answer
}

fn lag_ms(lag: Duration) -> f64 {
    (lag.as_secs_f64() * 1000.0 * 10.0).round() / 10.0
}

fn finite(value: f64) -> f64 {
    if value.is_finite() {
        value.max(0.0)
    } else {
        0.0
    }
}

/// Answer `_rustcode/machine/stats`, forwarding anything else to `machine_memory::dispatch`.
pub(super) fn dispatch(
    method: String,
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    unhandled: &mut Option<agent_client_protocol::Dispatch>,
) -> Result<(), agent_client_protocol::Error> {
    if method != "_rustcode/machine/stats" {
        return super::machine_memory::dispatch(method, params, responder, connection, unhandled);
    }
    let _: MachineStatsRequest = super::parse_params(params)?;
    let queued = Instant::now();
    connection.spawn(async move {
        let lag = queued.elapsed();
        let answer = tokio::task::spawn_blocking(move || sample_with_lag(lag))
            .await
            .unwrap_or_else(|error| json!({ "error": error.to_string() }));
        responder.respond(answer)?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sample_reports_this_computer_in_bounds() {
        sample();
        let second = sample();
        assert!(second["cores"].as_u64().unwrap() >= 1);
        let cpu = second["cpuPercent"].as_f64().unwrap();
        assert!((0.0..=100.0).contains(&cpu));
        assert!(second["memoryUsedBytes"].as_u64() <= second["memoryTotalBytes"].as_u64());
        assert!(second["diskUsedBytes"].as_u64() <= second["diskTotalBytes"].as_u64());
        assert!(second["networkReceivedBytes"].is_u64());
        assert_eq!(second["load"].as_array().unwrap().len(), 3);
        assert!(second["engineMemoryBytes"].as_u64().unwrap() > 0);
    }

    #[test]
    fn the_answer_carries_runtime_lag_in_tenths_of_a_millisecond() {
        let answer = sample_with_lag(Duration::from_micros(12_345));
        assert_eq!(answer["engineLagMs"].as_f64(), Some(12.3));
        assert_eq!(lag_ms(Duration::ZERO), 0.0);
    }

    #[test]
    fn loopback_interfaces_are_not_counted() {
        assert!(is_loopback("lo"));
        assert!(is_loopback("lo0"));
        assert!(!is_loopback("eth0"));
        assert!(!is_loopback("en0"));
    }

    #[test]
    fn sample_includes_pressure_and_warnings_fields() {
        let answer = sample_with_lag(Duration::from_millis(12));
        let pressure = answer["pressure"].as_str().unwrap();
        assert!(matches!(pressure, "ok" | "warn" | "high"));
        assert!(answer["warnings"].is_array());
    }

    #[test]
    fn assess_pressure_reports_ok_for_quiet_machine() {
        let (level, warnings) = assess_pressure(&PressureInput {
            cpu_percent: 18.0,
            load_one: 0.4,
            cores: 4,
            memory_used_bytes: 4 * GIB,
            memory_total_bytes: 16 * GIB,
            disk_used_bytes: 40 * GIB,
            disk_total_bytes: 200 * GIB,
            engine_lag_ms: Some(1.2),
        });
        assert_eq!(level, PressureLevel::Ok);
        assert!(warnings.is_empty());
    }

    #[test]
    fn assess_pressure_reports_warn_and_high_across_subsystems() {
        let (warn_level, warn_list) = assess_pressure(&PressureInput {
            cpu_percent: 91.0,
            load_one: 3.2,
            cores: 2,
            memory_used_bytes: 7 * GIB,
            memory_total_bytes: 8 * GIB,
            disk_used_bytes: 90 * GIB,
            disk_total_bytes: 100 * GIB,
            engine_lag_ms: Some(210.0),
        });
        assert_eq!(warn_level, PressureLevel::Warn);
        assert_eq!(warn_list.len(), 4);
        assert!(warn_list.iter().all(|w| w.severity == PressureLevel::Warn));

        let (high_level, high_list) = assess_pressure(&PressureInput {
            cpu_percent: 98.0,
            load_one: 5.5,
            cores: 2,
            memory_used_bytes: 7_700 * MIB,
            memory_total_bytes: 8 * GIB,
            disk_used_bytes: 98 * GIB,
            disk_total_bytes: 100 * GIB,
            engine_lag_ms: Some(640.0),
        });
        assert_eq!(high_level, PressureLevel::High);
        assert_eq!(high_list.len(), 4);
        assert!(high_list.iter().all(|w| w.severity == PressureLevel::High));
    }

    #[test]
    fn assess_pressure_handles_zero_totals_and_small_volumes() {
        let (level, warnings) = assess_pressure(&PressureInput {
            cpu_percent: 5.0,
            load_one: 0.1,
            cores: 0,
            memory_used_bytes: 0,
            memory_total_bytes: 0,
            disk_used_bytes: 0,
            disk_total_bytes: 0,
            engine_lag_ms: None,
        });
        assert_eq!(level, PressureLevel::Ok);
        assert!(warnings.is_empty());

        let (small_level, small_warnings) = assess_pressure(&PressureInput {
            cpu_percent: 5.0,
            load_one: 0.1,
            cores: 2,
            memory_used_bytes: 1536 * MIB,
            memory_total_bytes: 2 * GIB,
            disk_used_bytes: 8 * GIB,
            disk_total_bytes: 16 * GIB,
            engine_lag_ms: None,
        });
        assert_eq!(small_level, PressureLevel::Ok);
        assert!(small_warnings.is_empty());
    }

    #[test]
    fn ensure_pressure_fills_missing_fields_without_overwriting_existing_ones() {
        let mut legacy = json!({
            "cpuPercent": 96.0,
            "load": [6.0, 4.0, 2.0],
            "cores": 2,
            "memoryUsedBytes": 2 * GIB,
            "memoryTotalBytes": 8 * GIB,
            "diskUsedBytes": 10 * GIB,
            "diskTotalBytes": 100 * GIB,
        });
        ensure_pressure(&mut legacy);
        assert_eq!(legacy["pressure"].as_str(), Some("high"));
        assert_eq!(legacy["warnings"].as_array().unwrap().len(), 1);
        assert_eq!(legacy["warnings"][0]["kind"].as_str(), Some("cpu"));

        let mut existing = json!({
            "pressure": "ok",
            "warnings": [],
            "cpuPercent": 99.0,
        });
        ensure_pressure(&mut existing);
        assert_eq!(existing["pressure"].as_str(), Some("ok"));
        assert!(existing["warnings"].as_array().unwrap().is_empty());
    }
}
