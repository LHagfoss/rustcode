use super::*;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

impl Clients {
    pub(crate) fn subscribe_themes(&self, id: ClientId, cwd: Option<PathBuf>) -> Option<PathBuf> {
        let cwd = cwd.filter(|path| path.is_absolute());
        let mut registry = self.registry();
        let Some(entry) = registry.entries.get_mut(&id) else {
            return cwd;
        };
        entry.topics.insert(Topic::Themes);
        if cwd.is_some() {
            entry.theme_workspace = cwd;
        }
        entry.theme_workspace.clone()
    }

    pub(crate) fn theme_workspaces(&self) -> BTreeSet<Option<PathBuf>> {
        self.registry()
            .entries
            .values()
            .filter(|entry| entry.topics.contains(&Topic::Themes))
            .map(|entry| entry.theme_workspace.clone())
            .collect()
    }

    pub(crate) fn publish_themes(
        &self,
        workspace: Option<&Path>,
        notification: super::super::themes::ThemesChangedNotification,
    ) {
        self.send_where(notification, |entry| {
            entry.topics.contains(&Topic::Themes) && entry.theme_workspace.as_deref() == workspace
        });
    }

    /// `id` also gets the notifications of `topic`.
    pub(crate) fn subscribe(&self, id: ClientId, topic: Topic) {
        if let Some(entry) = self.registry().entries.get_mut(&id) {
            entry.topics.insert(topic);
        }
    }

    /// Whether a connected client asked for `topic`.
    pub(crate) fn has_topic(&self, topic: Topic) -> bool {
        self.registry()
            .entries
            .values()
            .any(|entry| entry.topics.contains(&topic))
    }

    /// Tell every connected client.
    pub(crate) fn broadcast<N: JsonRpcNotification>(&self, notification: N) {
        self.send_where(notification, |_| true);
    }

    /// Tell every client with `capability`.
    pub(crate) fn broadcast_to<N: JsonRpcNotification>(
        &self,
        capability: Capability,
        notification: N,
    ) {
        self.send_where(notification, |entry| entry.info.has(capability));
    }

    /// Tell every client that asked for `topic`.
    pub(crate) fn publish<N: JsonRpcNotification>(&self, topic: Topic, notification: N) {
        self.send_where(notification, |entry| entry.topics.contains(&topic));
    }

    /// Tell every client that lists threads and does not have `session_id`: a
    /// thread's name is kept in a thread list, not only in the chat it was
    /// opened in. Sent outside the logged stream, so it has no cursor.
    pub(crate) fn publish_thread_title(&self, session_id: &str, update: SessionUpdate) {
        self.send_where(snapshot(session_id, update), |entry| {
            entry.info.has(Capability::Threads) && !entry.sessions.contains_key(session_id)
        });
    }

    pub(super) fn send_where<N: JsonRpcNotification>(
        &self,
        notification: N,
        to: impl Fn(&Entry) -> bool,
    ) {
        let connections = self
            .registry()
            .entries
            .values()
            .filter(|entry| to(entry))
            .map(|entry| entry.connection.clone())
            .collect::<Vec<_>>();
        if connections.is_empty() {
            return;
        }
        let Ok(untyped) = notification.to_untyped_message() else {
            return;
        };
        send_untyped_to_connections(connections, untyped);
    }
}
