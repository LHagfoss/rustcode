//! `rc machines stats [machine]`: live CPU, memory, disk, load and pressure
//! warnings for this computer or a paired machine.

use anyhow::{Context, Result, bail};
use rustcode_client::{ClientKind, Connector, MachineRegistry, TokenStore};
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

/// Fetch and print live load stats for this computer or one paired machine.
pub async fn run(config_dir: &Path, selector: Option<&str>, json: bool) -> Result<()> {
    let (label, is_local, mut stats) = match selector {
        None => {
            let value = tokio::task::spawn_blocking(rustcode::manage::machine::stats)
                .await
                .context("failed to sample local machine stats")?;
            let host = value["hostName"]
                .as_str()
                .filter(|name| !name.is_empty())
                .unwrap_or("local")
                .to_owned();
            (host, true, value)
        }
        Some(selector) => {
            let machine = MachineRegistry::load(config_dir)?.select(selector)?.clone();
            let tokens = TokenStore::open(config_dir)?;
            if tokens.get(&machine.host_id)?.is_none() {
                bail!(
                    "{} is not paired on this computer; run `rc machines add` or `rc machines connect` first",
                    machine.name
                );
            }
            let connector = Connector::new(config_dir, ClientKind::Desktop)?
                .with_timeouts(Duration::from_secs(3), Duration::from_secs(5));
            let connected = connector
                .connect_raced(&machine, &tokens)
                .await
                .with_context(|| format!("could not connect to {}", machine.name))?;
            let mut channel = connected
                .session
                .acp()
                .await
                .with_context(|| format!("could not open ACP channel on {}", machine.name))?;
            let value = rustcode_client::machine::machine_stats(&mut channel)
                .await
                .with_context(|| format!("could not read live stats from {}", machine.name))?;
            (machine.name, false, value)
        }
    };

    rustcode::manage::machine::ensure_pressure(&mut stats);

    if json {
        println!("{}", serde_json::to_string_pretty(&stats)?);
    } else {
        print!("{}", format_stats(&label, is_local, &stats));
    }
    Ok(())
}

/// Render a machine stats JSON payload for terminal reading.
pub(crate) fn format_stats(label: &str, is_local: bool, stats: &Value) -> String {
    let mut out = String::new();
    let title = if is_local {
        format!("{label} (this computer)")
    } else {
        label.to_owned()
    };
    let uptime = format_uptime(stats["uptimeSecs"].as_u64().unwrap_or(0));
    let load = stats["load"].as_array().map_or_else(
        || "0.00 0.00 0.00".to_owned(),
        |values| {
            values
                .iter()
                .take(3)
                .map(|v| format!("{:.2}", v.as_f64().unwrap_or(0.0)))
                .collect::<Vec<_>>()
                .join(" ")
        },
    );
    let pressure = stats["pressure"].as_str().unwrap_or("ok");
    out.push_str(&format!("{title}\n"));
    out.push_str(&format!(
        "  up {uptime} · load {load} · pressure {pressure}\n"
    ));

    let cores = stats["cores"].as_u64().unwrap_or(1).max(1);
    let cpu = stats["cpuPercent"].as_f64().unwrap_or(0.0);
    let core_word = if cores == 1 { "core" } else { "cores" };
    out.push_str(&format!(
        "  CPU     {} ({cores} {core_word})\n",
        format_percent(cpu)
    ));

    let mem_used = stats["memoryUsedBytes"].as_u64().unwrap_or(0);
    let mem_total = stats["memoryTotalBytes"].as_u64().unwrap_or(0);
    if mem_total > 0 {
        let mem_pct = (100.0 * mem_used as f64) / mem_total as f64;
        out.push_str(&format!(
            "  Memory  {} / {} ({})\n",
            format_bytes(mem_used),
            format_bytes(mem_total),
            format_percent(mem_pct)
        ));
    }

    let disk_used = stats["diskUsedBytes"].as_u64().unwrap_or(0);
    let disk_total = stats["diskTotalBytes"].as_u64().unwrap_or(0);
    if disk_total > 0 {
        let disk_pct = (100.0 * disk_used as f64) / disk_total as f64;
        out.push_str(&format!(
            "  Disk    {} / {} ({})\n",
            format_bytes(disk_used),
            format_bytes(disk_total),
            format_percent(disk_pct)
        ));
    }

    let engine_mem = stats["engineMemoryBytes"].as_u64().unwrap_or(0);
    let engine_lag = stats["engineLagMs"].as_f64();
    if engine_mem > 0 {
        match engine_lag {
            Some(ms) => out.push_str(&format!(
                "  Engine  {} · {} lag\n",
                format_bytes(engine_mem),
                format_lag(ms)
            )),
            None => out.push_str(&format!("  Engine  {}\n", format_bytes(engine_mem))),
        }
    }

    if let Some(warnings) = stats["warnings"].as_array()
        && !warnings.is_empty()
    {
        out.push_str("  Warnings:\n");
        for warning in warnings {
            let severity = warning["severity"].as_str().unwrap_or("warn");
            let summary = warning["summary"].as_str().unwrap_or("Pressure warning");
            let detail = warning["detail"].as_str().unwrap_or("");
            if detail.is_empty() {
                out.push_str(&format!("    [{severity}] {summary}\n"));
            } else {
                out.push_str(&format!("    [{severity}] {summary} — {detail}\n"));
            }
        }
    }

    out
}

fn format_percent(value: f64) -> String {
    if value < 10.0 {
        format!("{value:.1}%")
    } else {
        format!("{value:.0}%")
    }
}

fn format_bytes(bytes: u64) -> String {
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

fn format_uptime(seconds: u64) -> String {
    let days = seconds / 86_400;
    let hours = (seconds % 86_400) / 3600;
    let minutes = (seconds % 3600) / 60;
    if days > 0 {
        format!("{days}d {hours}h")
    } else if hours > 0 {
        format!("{hours}h {minutes}m")
    } else {
        format!("{minutes}m")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const GIB: u64 = 1024 * 1024 * 1024;

    #[test]
    fn formats_quiet_local_machine_without_warnings_section() {
        let mut stats = json!({
            "hostName": "lagosvps",
            "uptimeSecs": 2 * 86_400 + 5 * 3600,
            "load": [0.25, 0.30, 0.28],
            "cores": 4,
            "cpuPercent": 6.4,
            "memoryUsedBytes": 4 * GIB,
            "memoryTotalBytes": 16 * GIB,
            "diskUsedBytes": 40 * GIB,
            "diskTotalBytes": 200 * GIB,
            "engineMemoryBytes": 96 * 1024 * 1024,
            "engineLagMs": 1.4,
        });
        rustcode::manage::machine::ensure_pressure(&mut stats);
        let text = format_stats("lagosvps", true, &stats);
        assert!(text.contains("lagosvps (this computer)"));
        assert!(text.contains("up 2d 5h · load 0.25 0.30 0.28 · pressure ok"));
        assert!(text.contains("CPU     6.4% (4 cores)"));
        assert!(text.contains("Memory  4.0 GiB / 16.0 GiB (25%)"));
        assert!(text.contains("Disk    40.0 GiB / 200.0 GiB (20%)"));
        assert!(text.contains("Engine  96.0 MiB · 1.4 ms lag"));
        assert!(!text.contains("Warnings:"));
    }

    #[test]
    fn formats_remote_machine_with_pressure_warnings() {
        let mut stats = json!({
            "hostName": "build-box",
            "uptimeSecs": 4 * 3600 + 15 * 60,
            "load": [6.2, 5.1, 4.0],
            "cores": 2,
            "cpuPercent": 98.0,
            "memoryUsedBytes": 15 * GIB,
            "memoryTotalBytes": 16 * GIB,
            "diskUsedBytes": 96 * GIB,
            "diskTotalBytes": 100 * GIB,
            "engineMemoryBytes": 120 * 1024 * 1024,
            "engineLagMs": 620.0,
        });
        rustcode::manage::machine::ensure_pressure(&mut stats);
        let text = format_stats("build-box", false, &stats);
        assert!(text.starts_with("build-box\n"));
        assert!(text.contains("pressure high"));
        assert!(text.contains("Warnings:"));
        assert!(text.contains("[high] Memory nearly full"));
        assert!(text.contains("[high] Disk nearly full"));
        assert!(text.contains("[high] Heavy CPU load"));
        assert!(text.contains("[high] Engine runtime stalled"));
    }
}
