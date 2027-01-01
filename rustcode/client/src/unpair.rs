//! Ending this computer's pairing on a machine it is about to forget, so that
//! Remove also takes back the access the machine granted this computer.

use crate::{Connector, Machine, TokenStore, needs_new_pairing};
use anyhow::Result;
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

/// How long Remove waits for the machine before forgetting it here anyway.
pub const UNPAIR_TIMEOUT: Duration = Duration::from_secs(10);

/// What became of this computer's access on the machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unpaired {
    /// The machine revoked this computer's device record.
    Ended,
    /// The machine no longer knew this computer: nothing was left to end.
    AlreadyEnded,
    /// No route answered as the machine within the time allowed.
    Unreachable,
    /// The machine took this computer's sign-in but never answered the
    /// request: an older RustCode.
    Unsupported,
    /// The connection ended before the machine answered the request.
    Unconfirmed,
}

/// Sign in to `machine` and ask it to end this computer's pairing, within
/// `timeout` for the whole attempt.
pub async fn unpair_machine(
    connector: &Connector,
    machine: &Machine,
    tokens: &TokenStore,
    timeout: Duration,
) -> Unpaired {
    let deadline = Instant::now() + timeout;
    match timeout_at(deadline, connector.connect_raced(machine, tokens)).await {
        Ok(Ok(connected)) => answered(connected.session.unpair(), deadline).await,
        Ok(Err(error)) if needs_new_pairing(&error) => Unpaired::AlreadyEnded,
        Ok(Err(_)) | Err(_) => Unpaired::Unreachable,
    }
}

async fn answered(unpair: impl Future<Output = Result<()>>, deadline: Instant) -> Unpaired {
    match timeout_at(deadline, unpair).await {
        Ok(Ok(())) => Unpaired::Ended,
        Ok(Err(_)) => Unpaired::Unconfirmed,
        Err(_) => Unpaired::Unsupported,
    }
}

/// What to tell the owner after removing `name`; `None` when the machine was
/// not asked (`--local`).
pub fn removal_message(name: &str, unpaired: Option<Unpaired>) -> String {
    match unpaired {
        Some(Unpaired::Ended | Unpaired::AlreadyEnded) => {
            format!("Removed {name} and ended this computer's access there.")
        }
        Some(Unpaired::Unreachable) => format!(
            "Removed {name} here. {name} was not reachable, so it still lists this computer: run `rc remote revoke` there."
        ),
        Some(Unpaired::Unsupported) => format!(
            "Removed {name} here. {name} runs a RustCode that cannot end the pairing from here, so it still lists this computer: run `rc remote revoke` there."
        ),
        Some(Unpaired::Unconfirmed) => format!(
            "Removed {name} here. The connection ended before {name} confirmed, so it may still list this computer: check `rc remote devices` there."
        ),
        None => format!(
            "Removed {name}. The machine still lists this computer until you revoke it there."
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn only_a_machine_that_never_answers_counts_as_an_older_rustcode() {
        let deadline = Instant::now() + UNPAIR_TIMEOUT;
        assert_eq!(
            answered(std::future::ready(Ok(())), deadline).await,
            Unpaired::Ended
        );
        let cut = std::future::ready(Err(anyhow::anyhow!("closed")));
        assert_eq!(answered(cut, deadline).await, Unpaired::Unconfirmed);
        assert_eq!(
            answered(std::future::pending(), deadline).await,
            Unpaired::Unsupported
        );
    }

    #[test]
    fn the_message_says_whether_the_machine_still_lists_this_computer() {
        assert!(removal_message("Studio", Some(Unpaired::Ended)).contains("ended"));
        assert!(removal_message("Studio", Some(Unpaired::AlreadyEnded)).contains("ended"));
        let unconfirmed = removal_message("Studio", Some(Unpaired::Unconfirmed));
        assert!(
            unconfirmed.contains("may still list this computer"),
            "{unconfirmed}"
        );
        for outcome in [
            Some(Unpaired::Unreachable),
            Some(Unpaired::Unsupported),
            None,
        ] {
            assert!(
                removal_message("Studio", outcome).contains("still lists this computer"),
                "{outcome:?}"
            );
        }
    }
}
