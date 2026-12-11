use super::{
    discovered, overlay_peers, DiscoveredView, Discovery, Machines, ThisComputer, DISCOVERY,
};
use rustcode_client::{browse_with_updates, DiscoveredMachine};
use std::sync::Arc;
use tauri::ipc::Channel;

/// Report overlay peers and progressively resolved Bonjour peers to the Add sheet.
#[tauri::command]
pub async fn machines_discover(
    machines: tauri::State<'_, Arc<Machines>>,
    on_event: Channel<Vec<DiscoveredView>>,
) -> Result<Discovery, String> {
    let machines = Arc::clone(machines.inner());
    tokio::task::spawn_blocking(move || {
        let saved = machines.list().unwrap_or_default();
        let this = ThisComputer::read();
        let views = |found: &[DiscoveredMachine]| {
            let mut rows: Vec<_> = found
                .iter()
                .filter(|machine| !this.is(machine))
                .map(|machine| discovered(machine, &saved))
                .collect();
            rows.extend(overlay_peers(&saved, &rows));
            rows
        };
        let initial = views(&[]);
        if !initial.is_empty() {
            let _ = on_event.send(initial);
        }
        match browse_with_updates(DISCOVERY, |found| {
            let _ = on_event.send(views(found));
        }) {
            Ok(found) => Discovery {
                rows: views(&found),
                notice: None,
            },
            Err(error) => Discovery {
                rows: views(&[]),
                notice: Some(format!(
                    "Could not look for machines on this network: {error}"
                )),
            },
        }
    })
    .await
    .map_err(|error| error.to_string())
}
