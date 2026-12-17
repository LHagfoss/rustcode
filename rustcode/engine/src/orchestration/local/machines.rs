//! What a paired machine's row is made of: registration, reachability,
//! authentication, actionability and analytics freshness as separate answers
//! (issue 4857).
//!
//! One "state" collapsed all five, so an agent reading `list_machines` could
//! not tell a machine that is reachable and current from one that is only
//! listed in a file and whose numbers are weeks old. Each answer here is its
//! own object with its own reason, and a thing nobody checked is `unknown`
//! rather than `false` or `0`.

use serde_json::{Value, json};

use crate::fleet::capacity::Capacity;

/// What listed this machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Listed {
    /// This computer.
    Here,
    /// `machines.json`: a machine the user paired.
    Paired,
    /// A fleet report from a peer this computer has no pairing for.
    FleetOnly,
}

impl Listed {
    fn name(self) -> &'static str {
        match self {
            Self::Here => "this_computer",
            Self::Paired => "paired",
            Self::FleetOnly => "listed_elsewhere",
        }
    }

    fn source(self) -> &'static str {
        match self {
            Self::Here => "this engine",
            Self::Paired => "machines.json",
            Self::FleetOnly => "a peer's fleet report",
        }
    }

    fn reason(self) -> &'static str {
        match self {
            Self::Here => "this engine is the machine",
            Self::Paired => "the user paired it on this computer",
            Self::FleetOnly => {
                "another machine's fleet report names it; this computer has no pairing for it"
            }
        }
    }
}

/// A machine's figures as this engine can answer them: counted from its own
/// store, or `unknown` with the reason it could not be (issue 4857). An
/// unreachable machine is uncovered; nothing here counts it as zero.
pub(in crate::orchestration) fn stats(coverage: &'static str, reason: &'static str) -> Value {
    json!({
        "coverage": coverage,
        "reason": reason,
        "as_of": Value::Null,
        "threads": "unknown",
        "projects": "unknown",
        "turns": "unknown",
        "cost_usd": "unknown",
    })
}

/// What a fleet-wide figure covers, machine by machine.
pub(in crate::orchestration) fn fleet(rows: &[Value]) -> Value {
    let count = |wanted: &str| {
        rows.iter()
            .filter(|row| row["stats"]["coverage"].as_str() == Some(wanted))
            .count()
    };
    json!({
        "machines": rows.len(),
        "included": count("included"),
        "partial": count("partial"),
        "unreachable": count("unreachable"),
        "unauthenticated": count("unauthenticated"),
        "unauthorized": count("unauthorized"),
        "unknown": count("unknown"),
        "note": "included machines were read for all four figures; partial machines have only some. Uncovered figures are unknown rather than 0. See fleet_usage for usage coverage.",
    })
}

/// This computer's own figures, from its own store.
pub(super) fn local_stats() -> Value {
    let days = crate::data_store::usage(None, crate::data_store::GroupBy::Day, None, 0);
    let Ok(days) = days else {
        return stats("unknown", "its own store could not be read");
    };
    let rows = days["rows"].as_array().cloned().unwrap_or_default();
    let as_of = rows
        .iter()
        .filter_map(|row| row["day"].as_str())
        .max()
        .map(str::to_owned);
    let totals = days.get("totals").cloned().unwrap_or(Value::Null);
    json!({
        "coverage": "included",
        "reason": "this engine read its own store",
        "as_of": as_of,
        "threads": crate::sessions::list_sessions().len(),
        "projects": crate::data_store::usage(None, crate::data_store::GroupBy::Project, None, 0)
            .map(|answer| answer["rows"].as_array().map(|rows| rows.len()).unwrap_or(0))
            .unwrap_or(0),
        "turns": totals["turns"].clone(),
        "cost_usd": match totals["cost_usd"].as_f64() {
            Some(cost) => json!(cost),
            None => json!("unknown"),
        },
    })
}

/// One route, as saved, with what testing it found.
#[derive(Debug, Clone)]
pub(super) struct RouteFacts<'a> {
    pub kind: &'a str,
    pub address: &'a str,
    /// `reachable`, `refused`, `timeout`, or `null` when it was not tested.
    pub outcome: Option<&'a str>,
    pub latency_ms: Option<u64>,
    pub tested_at: Option<&'a str>,
    pub last_connected_at: Option<&'a str>,
}

/// A machine as the caller knows it.
#[derive(Debug, Clone)]
pub(super) struct MachineFacts<'a> {
    pub listed: Listed,
    pub paused: bool,
    pub routes: Vec<RouteFacts<'a>>,
    /// Whether the routes were tested for this answer.
    pub probed: bool,
    pub last_connected_at: Option<&'a str>,
    pub capacity: Option<&'a Capacity>,
}

/// The five answers for one machine, in the order a reader needs them.
pub(super) fn dimensions(facts: &MachineFacts<'_>, now: chrono::DateTime<chrono::Utc>) -> Value {
    let mut registration = json!({
        "state": facts.listed.name(),
        "source": facts.listed.source(),
        "reason": facts.listed.reason(),
    });
    if facts.paused {
        registration["paused"] = json!(true);
    }
    json!({
        "registration": registration,
        "reachability": reachability(facts),
        "authentication": authentication(facts),
        "actionable": actionable(facts),
        "analytics": analytics(facts, now),
    })
}

/// Populate capacity and the five dimensions on this computer's row.
pub(super) fn apply_local(row: &mut Value, now: chrono::DateTime<chrono::Utc>) {
    let capacity = Capacity::measure(now);
    let facts = MachineFacts {
        listed: Listed::Here,
        paused: false,
        routes: Vec::new(),
        probed: false,
        last_connected_at: None,
        capacity: Some(&capacity),
    };
    if let Value::Object(dims) = dimensions(&facts, now) {
        for (name, value) in dims {
            row[name] = value;
        }
    }
    row["capacity"] = capacity.row(now);
}

fn reachability(facts: &MachineFacts<'_>) -> Value {
    let tested: Vec<&RouteFacts<'_>> = facts
        .routes
        .iter()
        .filter(|route| route.outcome.is_some())
        .collect();
    let rows: Vec<Value> = facts
        .routes
        .iter()
        .map(|route| {
            let mut row = json!({
                "kind": route.kind,
                "address": route.address,
                "state": match route.outcome {
                    Some("reachable") => "reachable",
                    Some("refused" | "timeout") => "unreachable",
                    _ => "unknown",
                },
                "outcome": route.outcome,
                "last_probe": route.tested_at,
                "last_connected": route.last_connected_at,
            });
            if let Some(latency) = route.latency_ms {
                row["latency_ms"] = json!(latency);
            }
            row
        })
        .collect();
    let reachable = tested
        .iter()
        .any(|route| route.outcome == Some("reachable"));
    let (state, reason) = if facts.listed == Listed::Here {
        ("reachable", "this engine is running here")
    } else if facts.routes.is_empty() {
        (
            "unknown",
            "it has no saved route, so nothing was tested: this is not evidence that it is down",
        )
    } else if !facts.probed && tested.is_empty() {
        (
            "unknown",
            "no route was tested for this answer; pass probe: true to test them now",
        )
    } else if reachable {
        ("reachable", "a saved route answered")
    } else if tested.len() == facts.routes.len() {
        (
            "unreachable",
            "every saved route was tested and none answered",
        )
    } else {
        ("unknown", "not every saved route was tested")
    };
    json!({
        "state": state,
        "reason": reason,
        "probed": facts.probed,
        "routes": rows,
    })
}

fn authentication(facts: &MachineFacts<'_>) -> Value {
    match facts.listed {
        Listed::Here => json!({
            "state": "authenticated",
            "reason": "this engine answers this computer",
        }),
        Listed::FleetOnly => json!({
            "state": "unknown",
            "reason": "this computer holds no pairing for it, so no credential was offered",
        }),
        Listed::Paired => json!({
            "state": "unknown",
            "reason": "the probe is a TCP connect with no token, so a pairing was neither accepted nor refused; pair or connect from the RustCode app to learn it",
        }),
    }
}

fn actionable(facts: &MachineFacts<'_>) -> Value {
    match facts.listed {
        Listed::Here => {
            json!({"state": true, "reason": "this engine runs this computer's commands"})
        }
        Listed::FleetOnly => json!({
            "state": null,
            "reason": "no pairing and no route: acting on it needs the user to pair it here",
            "needs": "a pairing on this computer",
        }),
        Listed::Paired => json!({
            "state": null,
            "reason": "paired inventories can be requested directly; availability and permissions are unverified",
            "needs": "for other remote actions, the RustCode app attached to that machine or a hub link",
        }),
    }
}

fn analytics(facts: &MachineFacts<'_>, now: chrono::DateTime<chrono::Utc>) -> Value {
    match facts.capacity {
        Some(capacity) => {
            let age = (now - capacity.at).num_seconds().max(0);
            json!({
                "state": if age > crate::fleet::capacity::FRESH_SECS { "stale" } else { "fresh" },
                "as_of": capacity.at,
                "age_secs": age,
                "reason": "its own capacity report, which an unreachable machine cannot refresh",
            })
        }
        None => json!({
            "state": "unknown",
            "as_of": facts.last_connected_at,
            "reason": "it has published no capacity report, so its numbers are unknown rather than zero",
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeDelta, Utc};

    fn route(kind: &'static str, outcome: Option<&'static str>) -> RouteFacts<'static> {
        RouteFacts {
            kind,
            address: "10.0.0.2:17879",
            outcome,
            latency_ms: (outcome == Some("reachable")).then_some(4),
            tested_at: outcome.map(|_| "2026-12-04T10:00:00Z"),
            last_connected_at: None,
        }
    }

    fn facts<'a>(listed: Listed, routes: Vec<RouteFacts<'a>>) -> MachineFacts<'a> {
        MachineFacts {
            listed,
            paused: false,
            probed: !routes.is_empty(),
            routes,
            last_connected_at: None,
            capacity: None,
        }
    }

    #[test]
    fn a_fleet_figure_says_what_it_covers_rather_than_adding_an_unknown() {
        let rows = vec![
            json!({"stats": {"coverage": "included"}}),
            json!({"stats": {"coverage": "included"}}),
            json!({"stats": {"coverage": "unreachable"}}),
            json!({"stats": {"coverage": "unauthorized"}}),
        ];
        let fleet = fleet(&rows);
        assert_eq!(fleet["machines"], json!(4));
        assert_eq!(fleet["included"], json!(2));
        assert_eq!(fleet["unreachable"], json!(1));
        assert_eq!(fleet["unauthorized"], json!(1));
        assert!(
            fleet["note"]
                .as_str()
                .unwrap()
                .contains("unknown rather than 0")
        );
    }

    #[test]
    fn an_uncovered_machine_reports_no_zero_for_anything_it_could_not_read() {
        let row = stats(
            "unreachable",
            "it is not reachable, so its numbers are unknown",
        );
        for figure in ["threads", "projects", "turns", "cost_usd"] {
            assert_eq!(row[figure], json!("unknown"), "{figure}");
        }
        assert_eq!(row["as_of"], Value::Null);
        assert_eq!(row["coverage"], json!("unreachable"));
    }

    #[test]
    fn a_machine_with_no_saved_route_is_unknown_not_down() {
        let answer = dimensions(&facts(Listed::Paired, Vec::new()), Utc::now());
        assert_eq!(answer["reachability"]["state"], json!("unknown"));
        assert!(
            answer["reachability"]["reason"]
                .as_str()
                .unwrap()
                .contains("not evidence")
        );
        assert_eq!(answer["registration"]["state"], json!("paired"));
        assert_eq!(answer["authentication"]["state"], json!("unknown"));
        assert_eq!(answer["analytics"]["state"], json!("unknown"));
    }

    #[test]
    fn a_probed_machine_says_which_route_answered_and_which_did_not() {
        let answer = dimensions(
            &facts(
                Listed::Paired,
                vec![
                    route("lan", Some("refused")),
                    route("tailscale", Some("reachable")),
                ],
            ),
            Utc::now(),
        );
        assert_eq!(answer["reachability"]["state"], json!("reachable"));
        assert_eq!(
            answer["reachability"]["routes"][0]["state"],
            json!("unreachable")
        );
        assert_eq!(
            answer["reachability"]["routes"][1]["state"],
            json!("reachable")
        );
        assert_eq!(answer["reachability"]["routes"][1]["latency_ms"], json!(4));
        assert_eq!(
            answer["reachability"]["routes"][0].get("latency_ms"),
            None,
            "a refused route has no latency to report"
        );
    }

    #[test]
    fn a_route_nobody_tested_is_unknown_rather_than_unreachable() {
        let mut untested = facts(Listed::Paired, vec![route("lan", None)]);
        untested.probed = false;
        assert_eq!(
            dimensions(&untested, Utc::now())["reachability"]["state"],
            json!("unknown")
        );
    }

    #[test]
    fn a_listed_machine_is_not_actionable_and_says_what_it_needs() {
        let answer = dimensions(
            &facts(Listed::Paired, vec![route("lan", Some("reachable"))]),
            Utc::now(),
        );
        assert_eq!(answer["actionable"]["state"], Value::Null);
        assert!(
            answer["actionable"]["needs"]
                .as_str()
                .unwrap()
                .contains("RustCode app")
        );
    }

    #[test]
    fn apply_local_sets_fresh_capacity_and_all_five_dimensions() {
        let mut row = json!({"id": "local", "name": "vps"});
        apply_local(&mut row, Utc::now());
        assert_eq!(row["registration"]["state"], "this_computer");
        assert_eq!(row["reachability"]["state"], "reachable");
        assert_eq!(row["authentication"]["state"], "authenticated");
        assert_eq!(row["actionable"]["state"], true);
        assert_eq!(row["analytics"]["state"], "fresh");
        assert_eq!(row["analytics"]["as_of"], row["capacity"]["at"]);
        let elsewhere = dimensions(&facts(Listed::FleetOnly, Vec::new()), Utc::now());
        assert_eq!(
            elsewhere["registration"]["state"],
            json!("listed_elsewhere")
        );
        assert_eq!(elsewhere["authentication"]["state"], json!("unknown"));
    }

    #[test]
    fn an_old_capacity_report_is_stale_rather_than_missing() {
        let now = Utc::now();
        let old = Capacity {
            cores: 8,
            load1_hundredths: 100,
            memory_free_mb: 2048,
            on_battery: None,
            running_turns: 1,
            at: now - TimeDelta::hours(18),
        };
        let mut with_capacity = facts(Listed::Paired, vec![route("lan", Some("reachable"))]);
        with_capacity.capacity = Some(&old);
        let answer = dimensions(&with_capacity, now);
        assert_eq!(answer["analytics"]["state"], json!("stale"));
        assert_eq!(answer["analytics"]["age_secs"], json!(64_800));
        assert_eq!(answer["analytics"]["as_of"], json!(old.at));
    }
}
