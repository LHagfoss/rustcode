//! What one machine's supervisor remembers between attempts, for the
//! connection log (`connections.log`).

use rustcode_client::Cause;
use std::time::{Duration, Instant, SystemTime};

/// How long an attempt lasted, by the wall clock: macOS stops the monotonic
/// clock while it sleeps, so a link that was up for an hour around a sleep
/// read as one that dropped after 20 s, and its log line said so.
pub(super) fn lasted((monotonic, wall): (Instant, SystemTime)) -> Duration {
    let walled = SystemTime::now().duration_since(wall).unwrap_or_default();
    monotonic.elapsed().max(walled)
}

/// The unreachable attempts already written to `connections.log`, so a
/// machine that stays off writes one line, not one per retry: an offline
/// Mac's lines once took 327 of the log's 400. Every other failure is a
/// connection that came up or a machine that answered, and is always written.
#[derive(Default)]
pub(super) struct Repeats {
    last: Option<String>,
    skipped: u32,
}

impl Repeats {
    /// The line to write for this failure, or none when it repeats the last
    /// unreachable one. The next line written says how many were left out.
    pub(super) fn line(&mut self, cause: Cause, reason: &str) -> Option<String> {
        if cause == Cause::Unreachable && self.last.as_deref() == Some(reason) {
            self.skipped += 1;
            return None;
        }
        self.last = (cause == Cause::Unreachable).then(|| reason.to_owned());
        Some(match std::mem::take(&mut self.skipped) {
            0 => reason.to_owned(),
            skipped => {
                format!("{reason} (the attempt before failed the same way {skipped} more times)")
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AWAY: &str = "could not reach Lagos: 10.0.0.31:17879: No route to host";

    #[test]
    fn a_machine_that_stays_off_writes_one_line_until_something_changes() {
        let mut repeats = Repeats::default();
        assert_eq!(
            repeats.line(Cause::Unreachable, AWAY).as_deref(),
            Some(AWAY)
        );
        for _ in 0..5 {
            assert_eq!(repeats.line(Cause::Unreachable, AWAY), None);
        }
        let other = "could not reach Lagos: 10.0.0.31:17879: Host is down";
        let line = repeats.line(Cause::Unreachable, other).unwrap();
        assert!(line.starts_with(other), "{line}");
        assert!(line.contains("5 more times"), "{line}");
        assert_eq!(repeats.line(Cause::Unreachable, other), None);
    }

    #[test]
    fn a_connection_that_came_up_is_always_written() {
        let mut repeats = Repeats::default();
        let dropped = "the machine did not answer a ping within 10 s; the connection is gone";
        for _ in 0..3 {
            assert_eq!(
                repeats.line(Cause::Dropped, dropped).as_deref(),
                Some(dropped)
            );
        }
        // A drop between two identical unreachable runs starts the count again.
        assert!(repeats.line(Cause::Unreachable, AWAY).is_some());
        assert!(repeats.line(Cause::Dropped, dropped).is_some());
        assert_eq!(
            repeats.line(Cause::Unreachable, AWAY).as_deref(),
            Some(AWAY)
        );
    }

    #[test]
    fn an_attempt_lasts_at_least_the_wall_clock_time_since_it_started() {
        let hour_ago = SystemTime::now() - Duration::from_secs(3600);
        assert!(lasted((Instant::now(), hour_ago)) >= Duration::from_secs(3600));
        assert!(lasted((Instant::now(), SystemTime::now())) < Duration::from_secs(5));
    }
}
