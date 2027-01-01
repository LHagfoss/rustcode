//! Which device keys Connect holds for this machine, and when it learns of a
//! change. Connect closes a device's pipe as soon as its key leaves the list,
//! so a key that goes stays for [`GRACE`]: the gateway's last answer on that
//! pipe (`paired` to a spent invite, `revoked` to a device) still arrives. The
//! gateway itself refuses the key from the moment it goes, and a new key is
//! granted at once.

use std::time::Duration;
use tokio::time::Instant;

pub(super) const GRACE: Duration = Duration::from_secs(1);
/// The most keys Connect takes for one machine.
const MAX_KEYS: usize = 64;

pub(super) struct Grants {
    sent: Vec<String>,
    withdraw_at: Option<Instant>,
}

impl Grants {
    pub(super) fn new(sent: Vec<String>) -> Self {
        Self {
            sent,
            withdraw_at: None,
        }
    }

    /// The list to send now that the gateway allows `allowed`, or `None` while
    /// Connect already holds it.
    pub(super) fn update(&mut self, allowed: Vec<String>, now: Instant) -> Option<Vec<String>> {
        let leaving: Vec<String> = self
            .sent
            .iter()
            .filter(|key| !allowed.contains(key))
            .cloned()
            .collect();
        let mut keys = allowed;
        let due = *self.withdraw_at.get_or_insert(now + GRACE);
        if leaving.is_empty() || now >= due || keys.len() + leaving.len() > MAX_KEYS {
            self.withdraw_at = None;
        } else {
            keys.extend(leaving);
            keys.sort();
        }
        if keys == self.sent {
            return None;
        }
        self.sent.clone_from(&keys);
        Some(keys)
    }

    /// When the keys that are leaving have to be gone.
    pub(super) fn withdraw_at(&self) -> Option<Instant> {
        self.withdraw_at
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_owned()).collect()
    }

    #[test]
    fn a_paired_device_is_granted_at_once_and_its_invite_leaves_after_the_grace() {
        let now = Instant::now();
        let mut grants = Grants::new(keys(&["invite"]));
        assert_eq!(
            grants.update(keys(&["device"]), now),
            Some(keys(&["device", "invite"]))
        );
        assert_eq!(grants.withdraw_at(), Some(now + GRACE));
        assert_eq!(grants.update(keys(&["device"]), now + GRACE / 2), None);
        assert_eq!(
            grants.update(keys(&["device"]), now + GRACE),
            Some(keys(&["device"]))
        );
        assert_eq!(grants.withdraw_at(), None);
    }

    #[test]
    fn a_revoked_device_leaves_after_one_grace_whatever_else_changes() {
        let now = Instant::now();
        let mut grants = Grants::new(keys(&["a", "b"]));
        assert_eq!(grants.update(keys(&["b"]), now), None);
        assert_eq!(
            grants.update(keys(&["b", "c"]), now + GRACE / 2),
            Some(keys(&["a", "b", "c"]))
        );
        assert_eq!(grants.withdraw_at(), Some(now + GRACE));
        assert_eq!(
            grants.update(keys(&["b", "c"]), now + GRACE),
            Some(keys(&["b", "c"]))
        );
    }

    #[test]
    fn a_full_list_drops_the_leaving_key_rather_than_the_new_one() {
        let now = Instant::now();
        let full: Vec<String> = (0..MAX_KEYS).map(|n| format!("{n:02}")).collect();
        let mut grants = Grants::new(full.clone());
        let mut next = full[1..].to_vec();
        next.push("new".to_owned());
        assert_eq!(grants.update(next.clone(), now), Some(next));
        assert_eq!(grants.withdraw_at(), None);
    }

    #[test]
    fn an_unchanged_list_is_not_sent_again() {
        let mut grants = Grants::new(keys(&["a"]));
        assert_eq!(grants.update(keys(&["a"]), Instant::now()), None);
        assert_eq!(grants.withdraw_at(), None);
    }
}
