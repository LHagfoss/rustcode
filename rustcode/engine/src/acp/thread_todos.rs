use std::collections::HashMap;
use std::time::Duration;

use agent_client_protocol::schema::v1::SessionUpdate;

use crate::orchestration::thread_todos;

use super::{clients::Clients, session::Sessions};

pub(super) fn snapshot(id: &str) -> Option<SessionUpdate> {
    let todos = thread_todos::load(id).ok()??;
    Some(thread_todos::update(&todos))
}

pub(super) fn watch(sessions: Sessions, clients: Clients) {
    tokio::spawn(async move {
        let mut last = HashMap::new();
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let ids: Vec<_> = {
                let sessions = sessions.lock().await;
                last.retain(|id, _| sessions.contains_key(id));
                sessions.keys().cloned().collect()
            };
            let loaded = tokio::task::spawn_blocking(move || {
                ids.into_iter()
                    .filter_map(|id| {
                        thread_todos::load(&id)
                            .ok()
                            .flatten()
                            .map(|todos| (id, todos))
                    })
                    .collect::<Vec<_>>()
            })
            .await;
            let Ok(loaded) = loaded else { continue };
            for (id, todos) in loaded {
                if last.get(&id) != Some(&todos) {
                    let _ = clients.session(&id).update(thread_todos::update(&todos));
                    last.insert(id, todos);
                }
            }
        }
    });
}
