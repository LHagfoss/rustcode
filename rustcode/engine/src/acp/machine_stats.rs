//! `_rustcode/machine/stats`: this computer's live load for the machine stats
//! card (Settings › Machines and a thread's Machine row): CPU, memory, disk,
//! network totals, uptime and load average. Read-only numbers, so a paired
//! device at `read` access may ask. Network counters are totals since boot;
//! the app turns two answers into a rate. CPU use is measured between calls
//! against one kept `System`, so the first answer waits one short sample.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sysinfo::{Disks, Networks, System};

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

/// This computer now.
pub(crate) fn sample() -> Value {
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
    let sampled_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64);
    json!({
        "hostName": System::host_name().unwrap_or_default(),
        "uptimeSecs": System::uptime(),
        "load": [finite(load.one), finite(load.five), finite(load.fifteen)],
        "cores": if cores > 0 {
            cores
        } else {
            std::thread::available_parallelism().map_or(1, |n| n.get())
        },
        "cpuPercent": finite(f64::from(cpu)).clamp(0.0, 100.0),
        "memoryUsedBytes": memory_used,
        "memoryTotalBytes": memory_total,
        "diskUsedBytes": disk_total.saturating_sub(disk_free),
        "diskTotalBytes": disk_total,
        "networkReceivedBytes": received,
        "networkSentBytes": sent,
        "sampledAtMs": sampled_at_ms,
    })
}

fn finite(value: f64) -> f64 {
    if value.is_finite() {
        value.max(0.0)
    } else {
        0.0
    }
}

/// Answer `_rustcode/machine/stats`, forwarding anything else to `config_files::dispatch`.
pub(super) fn dispatch(
    method: String,
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    unhandled: &mut Option<agent_client_protocol::Dispatch>,
) -> Result<(), agent_client_protocol::Error> {
    if method != "_rustcode/machine/stats" {
        return super::config_files::dispatch(method, params, responder, connection, unhandled);
    }
    let _: MachineStatsRequest = super::parse_params(params)?;
    connection.spawn(async move {
        let answer = tokio::task::spawn_blocking(sample)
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
    }

    #[test]
    fn loopback_interfaces_are_not_counted() {
        assert!(is_loopback("lo"));
        assert!(is_loopback("lo0"));
        assert!(!is_loopback("eth0"));
        assert!(!is_loopback("en0"));
    }
}
