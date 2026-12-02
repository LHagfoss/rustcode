use super::{Activity, Capability, Clients, SessionClients, activity_notification, send_all};
use std::collections::HashMap;

impl Clients {
    pub(in crate::acp) fn waiting_commands(&self) -> HashMap<String, usize> {
        self.registry()
            .activities
            .iter()
            .filter(|(_, activity)| activity.state == "waiting" && activity.background > 0)
            .map(|(id, activity)| (id.clone(), activity.background))
            .collect()
    }
}

impl SessionClients {
    /// `_rustcode/session/activity`: what the session does outside a prompt
    /// (`waiting` on background commands, `running` a turn it woke for,
    /// `idle`). Kept, so a client that loads or resumes the session later is
    /// told too. Live changes reach attached clients and clients that list threads.
    pub(crate) fn activity(
        &self,
        state: &str,
        background: usize,
    ) -> Result<(), agent_client_protocol::Error> {
        let activity = Activity {
            state: state.to_owned(),
            background,
        };
        let registry = &mut *self.clients.registry();
        let notification = activity_notification(&self.session_id, &activity);
        registry
            .activities
            .insert(self.session_id.clone(), activity);
        send_all(
            registry
                .entries
                .values()
                .filter(|entry| {
                    entry.info.has(Capability::Threads)
                        || entry.sessions.contains_key(&self.session_id)
                })
                .map(|entry| entry.connection.clone())
                .collect(),
            notification,
        )
    }
}
