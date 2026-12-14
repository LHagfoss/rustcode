//! `_rustcode/session/replay`: the transcript `session/load` would replay,
//! without opening the thread. Another computer's app reads it to keep a
//! complete copy of this machine's threads (docs/data-store.md › Thread
//! mirror). Nothing is attached, started or closed, so a thread someone has
//! open here, in another app or a terminal, is not touched; the answer is
//! what its history file holds.

use super::clients::ClientId;
use agent_client_protocol::schema::v1::SessionUpdate;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Mutex;

/// Target byte budget for one `_rustcode/session/replay` response, kept well
/// below `remote_gateway::gateway::MAX_FRAME_BYTES` (1 MiB) so replaying a
/// large thread never closes the remote ACP connection.
pub(crate) const MAX_REPLAY_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/session/replay", response = serde_json::Value)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReplaySessionRequest {
    pub session_id: String,
    #[serde(default)]
    pub cursor: Option<usize>,
}

static REPLAY_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

pub(super) fn dispatch(
    client: ClientId,
    connection: &agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
    request: ReplaySessionRequest,
    responder: agent_client_protocol::Responder,
) -> Result<(), agent_client_protocol::Error> {
    connection.spawn(async move {
        match replay_in_background(client, request).await {
            Ok(answer) => responder.respond(answer),
            Err(error) => responder.respond_with_error(error),
        }?;
        Ok(())
    })
}

async fn replay_in_background(
    client: ClientId,
    request: ReplaySessionRequest,
) -> Result<Value, agent_client_protocol::Error> {
    let internal = |error: String| agent_client_protocol::Error::internal_error().data(error);
    let worker = REPLAY_WORKERS
        .acquire()
        .await
        .map_err(|error| internal(error.to_string()))?;
    tokio::task::spawn_blocking(move || {
        let _worker = worker;
        replay_session(client, &request.session_id, request.cursor)
    })
    .await
    .map_err(|error| internal(error.to_string()))?
}

/// `{sessionId, cwd, title, updates: [..], nextCursor?}`: one page of updates
/// as `session/update` notifications carry them, bounded to `MAX_REPLAY_BYTES`.
pub(crate) fn replay_session(
    client: ClientId,
    session_id: &str,
    cursor: Option<usize>,
) -> Result<Value, agent_client_protocol::Error> {
    let invalid = |message: String| agent_client_protocol::Error::invalid_params().data(message);
    if !super::valid_acp_session_id(session_id) {
        return Err(invalid("invalid session id".to_owned()));
    }
    let workspace = crate::sessions::load_session_workspace(session_id).map(|w| w.cwd);
    // A thread that ran on an external harness replays its recorded
    // transcript, as `harnesses::load_session` does.
    let record = crate::harness::store::load_for_restore(session_id).map_err(invalid)?;
    let cwd = workspace.or_else(|| record.as_ref().map(|r| r.cwd.clone()));
    let key = ReplayKey::new(client, session_id, cwd.clone(), record.is_some());
    let (title, page, next_cursor) = replay_page(&CACHE, key, cursor, || {
        if record.is_some() {
            let history = crate::sessions::load_session_history_direct(session_id);
            Ok((
                None,
                crate::harness::transcript::replay(&history, cwd.as_deref()),
            ))
        } else {
            let (meta, history) = crate::sessions::load_session_by_id(session_id)
                .ok_or_else(|| invalid(format!("unknown session: {session_id}")))?;
            Ok((
                Some(meta.title),
                super::session_load::replay_history_updates(&history, cwd.as_deref()),
            ))
        }
    })?;
    let title = match record {
        Some(record) => record.title,
        None if cursor.is_some() => crate::sessions::load_session_title(session_id).or(title),
        None => title,
    };
    let mut body = json!({
        "sessionId": session_id,
        "cwd": cwd,
        "title": title,
    });
    body["updates"] = Value::Array(page);
    if let Some(next_cursor) = next_cursor {
        body["nextCursor"] = json!(next_cursor);
    }
    Ok(body)
}

const CACHE_PAGES: usize = 32;
type Cache = Mutex<VecDeque<CachedPage>>;
static CACHE: Cache = Mutex::new(VecDeque::new());

#[derive(Clone, PartialEq, Eq)]
struct ReplayKey {
    client: ClientId,
    session: String,
    cwd: Option<PathBuf>,
    external: bool,
    path: PathBuf,
    modified: std::time::SystemTime,
    len: u64,
    #[cfg(unix)]
    inode: u64,
}

impl ReplayKey {
    fn new(client: ClientId, session: &str, cwd: Option<PathBuf>, external: bool) -> Option<Self> {
        let path = crate::sessions::get_active_session_dir(session)?.join("history.json");
        if !super::session_load::session_file_is_contained(&path) {
            return None;
        }
        let metadata = path.metadata().ok()?;
        Some(Self {
            client,
            session: session.into(),
            cwd,
            external,
            path,
            modified: metadata.modified().ok()?,
            len: metadata.len(),
            #[cfg(unix)]
            inode: std::os::unix::fs::MetadataExt::ino(&metadata),
        })
    }
}

struct CachedPage {
    key: ReplayKey,
    title: Option<String>,
    cursor: usize,
    bytes: Box<[u8]>,
    next: Option<usize>,
}

type Page = (Option<String>, Vec<Value>, Option<usize>);
type Replay = (Option<String>, Vec<SessionUpdate>);

fn replay_page(
    cache: &Cache,
    key: Option<ReplayKey>,
    cursor: Option<usize>,
    build: impl FnOnce() -> Result<Replay, agent_client_protocol::Error>,
) -> Result<Page, agent_client_protocol::Error> {
    if let (Some(key), Some(cursor)) = (&key, cursor) {
        let hit = {
            let mut pages = cache.lock().unwrap_or_else(|e| e.into_inner());
            pages
                .iter()
                .position(|p| p.cursor == cursor && &p.key == key)
                .and_then(|i| pages.remove(i))
        };
        if let Some(hit) = hit
            && let Ok(page) = serde_json::from_slice(&hit.bytes)
        {
            return Ok((hit.title, page, hit.next));
        }
    }
    let (title, updates) = build()?;
    let start = cursor.unwrap_or_default().min(updates.len());
    let mut remaining = updates.into_iter().skip(start).peekable();
    let (page, next) = paginate_updates(&mut remaining, start, MAX_REPLAY_BYTES);
    if let (Some(key), Some(mut offset)) = (key, next)
        && ReplayKey::new(key.client, &key.session, key.cwd.clone(), key.external).as_ref()
            == Some(&key)
    {
        for _ in 0..CACHE_PAGES {
            let (values, after) = paginate_updates(&mut remaining, offset, MAX_REPLAY_BYTES);
            let Ok(bytes) = serde_json::to_vec(&values) else {
                break;
            };
            {
                let mut pages = cache.lock().unwrap_or_else(|e| e.into_inner());
                if pages.len() == CACHE_PAGES {
                    pages.pop_front();
                }
                pages.push_back(CachedPage {
                    key: key.clone(),
                    title: title.clone(),
                    cursor: offset,
                    bytes: bytes.into_boxed_slice(),
                    next: after,
                });
            }
            let Some(after) = after else { break };
            offset = after;
        }
    }
    Ok((title, page, next))
}

fn paginate_updates(
    updates: &mut std::iter::Peekable<impl Iterator<Item = SessionUpdate>>,
    start: usize,
    max_bytes: usize,
) -> (Vec<Value>, Option<usize>) {
    let mut page = Vec::new();
    let mut used = 0usize;
    let mut next = start;
    while let Some(update) = updates.peek() {
        let Ok(value) = serde_json::to_value(update) else {
            updates.next();
            next += 1;
            continue;
        };
        let size = serde_json::to_vec(&value).map_or(usize::MAX, |bytes| bytes.len());
        if size > max_bytes {
            if page.is_empty() {
                crate::dbg_log!(
                    "session/replay: skipped oversized update ({size} bytes > {max_bytes})"
                );
                updates.next();
                next += 1;
                continue;
            }
            break;
        }
        let added = if page.is_empty() { size } else { size + 1 };
        if !page.is_empty() && used.saturating_add(added) > max_bytes {
            break;
        }
        used = used.saturating_add(added);
        updates.next();
        page.push(value);
        next += 1;
    }
    let next_cursor = updates.peek().map(|_| next);
    (page, next_cursor)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::schema::v1::{ContentBlock, ContentChunk, TextContent};

    fn text_update(text: &str) -> SessionUpdate {
        SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(TextContent::new(
            text,
        ))))
    }

    #[test]
    fn sequential_pages_build_once_and_match_uncached_replay() {
        let id = crate::sessions::create_detached_session();
        let path = crate::sessions::get_active_session_dir(&id)
            .unwrap()
            .join("history.json");
        std::fs::write(&path, "[]").unwrap();
        let key = |client| ReplayKey::new(client, &id, None, false).unwrap();
        let cache = Cache::default();
        for count in [1, 4] {
            let build = || {
                Ok((
                    Some("title".to_owned()),
                    (0..count)
                        .map(|n| text_update(&n.to_string().repeat(MAX_REPLAY_BYTES / 2)))
                        .collect(),
                ))
            };
            let mut builds = 0;
            let mut cursor = None;
            for _ in 0..count {
                let expected = replay_page(&cache, None, cursor, build).unwrap();
                let actual = replay_page(&cache, Some(key(1)), cursor, || {
                    builds += 1;
                    build()
                })
                .unwrap();
                assert_eq!(actual, expected);
                cursor = actual.2;
            }
            assert_eq!(cursor, None);
            assert_eq!(builds, 1);
            assert!(cache.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn changed_history_another_client_and_eviction_rebuild_at_the_requested_cursor() {
        let id = crate::sessions::create_detached_session();
        let path = crate::sessions::get_active_session_dir(&id)
            .unwrap()
            .join("history.json");
        std::fs::write(&path, "[]").unwrap();
        let key = |client| ReplayKey::new(client, &id, None, false).unwrap();
        let cache = Cache::default();
        let old = key(1);
        let (_, _, cursor) = replay_page(&cache, Some(old.clone()), None, || {
            Ok((
                None,
                vec![
                    text_update(&"x".repeat(MAX_REPLAY_BYTES - 256)),
                    text_update(&"y".repeat(512)),
                ],
            ))
        })
        .unwrap();
        assert_eq!(cursor, Some(1));
        assert_eq!(cache.lock().unwrap().len(), 1);
        let check_miss = |key| {
            let (_, page, next) = replay_page(&cache, Some(key), cursor, || {
                Ok((None, vec![text_update("first"), text_update("fresh")]))
            })
            .unwrap();
            assert_eq!(
                page,
                vec![serde_json::to_value(text_update("fresh")).unwrap()]
            );
            assert_eq!(next, None);
        };
        check_miss(key(2));
        std::fs::write(&path, "[ ]").unwrap();
        check_miss(key(1));
        cache.lock().unwrap().clear();
        check_miss(old);
    }

    #[test]
    fn refuses_an_invalid_or_unknown_id() {
        assert!(replay_session(0, "../escape", None).is_err());
        assert!(replay_session(0, "no-such-thread-0000", None).is_err());
    }

    #[test]
    fn paginates_updates_within_the_byte_budget() {
        let updates = vec![
            text_update(&"a".repeat(80)),
            text_update(&"b".repeat(80)),
            text_update(&"c".repeat(80)),
            text_update(&"d".repeat(80)),
        ];
        let single_size = serde_json::to_vec(&updates[0]).unwrap().len();
        let budget = single_size * 2 + 5;

        let mut updates = updates.into_iter().peekable();
        let (first, cursor1) = paginate_updates(&mut updates, 0, budget);
        assert_eq!(first.len(), 2);
        assert_eq!(cursor1, Some(2));

        let (second, cursor2) = paginate_updates(&mut updates, cursor1.unwrap(), budget);
        assert_eq!(second.len(), 2);
        assert_eq!(cursor2, None);
    }

    #[test]
    fn skips_a_single_update_larger_than_the_budget_and_keeps_progressing() {
        let updates = vec![
            text_update("first"),
            text_update(&"x".repeat(500)),
            text_update("last"),
        ];
        let budget = 200;

        let mut updates = updates.into_iter().peekable();
        let (first, cursor1) = paginate_updates(&mut updates, 0, budget);
        assert_eq!(first.len(), 1);
        assert_eq!(cursor1, Some(1));

        let (second, cursor2) = paginate_updates(&mut updates, cursor1.unwrap(), budget);
        assert_eq!(second.len(), 1);
        assert_eq!(cursor2, None);
        assert!(second[0].to_string().contains("last"));
    }
}
