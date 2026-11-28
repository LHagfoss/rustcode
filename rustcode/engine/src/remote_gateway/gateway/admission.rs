use super::{Arrival, Shared};
use std::net::IpAddr;
use std::sync::{Arc, atomic::Ordering};

/// One of the bounded slots for sockets that have not authenticated.
pub(in crate::remote_gateway) struct UnauthenticatedSlot {
    shared: Arc<Shared>,
    ip: IpAddr,
    arrival: Arrival,
}

impl UnauthenticatedSlot {
    /// The peer's address, canonical.
    pub(in crate::remote_gateway) fn ip(&self) -> IpAddr {
        self.ip
    }
}

impl Drop for UnauthenticatedSlot {
    fn drop(&mut self) {
        let mut slots = self
            .shared
            .unauthenticated
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        slots.total = slots.total.saturating_sub(1);
        if self.arrival != Arrival::Relay
            && let Some(count) = slots.per_ip.get_mut(&self.ip)
        {
            *count -= 1;
            if *count == 0 {
                slots.per_ip.remove(&self.ip);
            }
        }
    }
}

impl Shared {
    /// Reserve a slot for a newly accepted socket, or refuse it.
    pub(super) fn admit_socket(
        self: &Arc<Self>,
        ip: IpAddr,
        arrival: Arrival,
    ) -> Option<UnauthenticatedSlot> {
        let ip = ip.to_canonical();
        self.reached_since_challenge.store(true, Ordering::Relaxed);
        let mut slots = self
            .unauthenticated
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slots.total >= self.limits.max_unauthenticated
            || (arrival != Arrival::Relay
                && slots.per_ip.get(&ip).copied().unwrap_or(0)
                    >= self.limits.max_unauthenticated_per_ip)
        {
            return None;
        }
        slots.total += 1;
        if arrival != Arrival::Relay {
            *slots.per_ip.entry(ip).or_insert(0) += 1;
        }
        Some(UnauthenticatedSlot {
            shared: Arc::clone(self),
            ip,
            arrival,
        })
    }
}
