use std::collections::HashMap;
use std::time::Duration;

use agent_client_protocol::schema::v1::SessionUpdate;

use crate::orchestration::thread_todos;

use super::{clients::Clients, harnesses::ExternalSessions, session::Sessions};

pub(super) fn snapshot(id: &str) -> Option<SessionUpdate> {
    let todos = thread_todos::load(id).ok()??;
    Some(thread_todos::update(&todos))
}

pub(super) fn watch(sessions: Sessions, external: ExternalSessions, clients: Clients) {
    tokio::spawn(async move {
        let mut last = HashMap::new();
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let mut ids: Vec<String> = sessions.lock().await.keys().cloned().collect();
            ids.extend(external.lock().await.keys().cloned());
            last.retain(|id, _| ids.contains(id));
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
