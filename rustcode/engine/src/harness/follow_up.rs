use std::collections::HashMap;
use std::io;
#[cfg(test)]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use agent_client_protocol::schema::v1::{ContentBlock, ContentChunk, SessionUpdate, TextContent};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Phase {
    Active,
    FollowUp,
    Finished,
    Dismissed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Question {
    pub(crate) item_id: String,
    pub(crate) id: String,
    pub(crate) request: Value,
    pub(crate) answer: Option<String>,
}

impl Question {
    fn tool_call_id(&self) -> Option<&str> {
        self.request.pointer("/toolCall/toolCallId")?.as_str()
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Record {
    pub(crate) revision: u64,
    pub(crate) turn_id: String,
    pub(crate) delivery_id: String,
    pub(crate) phase: Phase,
    pub(crate) questions: Vec<Question>,
}

impl Record {
    pub(crate) fn update(&self) -> Option<SessionUpdate> {
        let mut rustcode = json!({
            "followUpDeliveryId": self.delivery_id,
            "followUpRevision": self.revision,
        });
        if self.phase == Phase::Active {
            let answered: Vec<Value> = self
                .questions
                .iter()
                .filter_map(|question| {
                    Some(json!({
                        "toolCallId": question.tool_call_id()?,
                        "answer": question.answer.as_ref()?,
                    }))
                })
                .collect();
            if answered.is_empty() {
                return None;
            }
            rustcode["followUpActiveAnswers"] = json!(answered);
        } else if self.phase == Phase::FollowUp {
            let first = self.questions.first()?;
            rustcode["followUpQuestion"] = first.request.clone();
            rustcode["followUpQuestions"] = json!(self.questions.iter().map(|question| {
                json!({"id": question.id, "request": question.request, "answer": question.answer})
            }).collect::<Vec<_>>());
        } else {
            rustcode["followUpResolved"] = Value::Bool(true);
            rustcode["followUpDisposition"] = json!(self.phase);
        }
        let meta = serde_json::Map::from_iter([("rustcode".to_owned(), rustcode)]);
        Some(SessionUpdate::AgentMessageChunk(
            ContentChunk::new(ContentBlock::Text(TextContent::new(""))).meta(meta),
        ))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AnswerResult {
    Accepted,
    Replayed,
    Conflict,
}

pub(crate) struct Store {
    directory: PathBuf,
}

type Signals = Mutex<HashMap<PathBuf, Weak<tokio::sync::watch::Sender<()>>>>;

fn signals() -> &'static Signals {
    static SIGNALS: OnceLock<Signals> = OnceLock::new();
    SIGNALS.get_or_init(Default::default)
}

pub(crate) fn snapshot(id: &str) -> Option<SessionUpdate> {
    Store::for_session(id).ok()?.recover().ok()??.update()
}

pub(crate) fn finish_delivery(id: &str, delivery_id: &str) -> io::Result<Option<SessionUpdate>> {
    let store = Store::for_session(id)?;
    Ok(store
        .finish_answered(delivery_id)?
        .and_then(|record| record.update()))
}

impl Store {
    pub(crate) fn claim_owner(&self) -> io::Result<std::fs::File> {
        std::fs::create_dir_all(&self.directory)?;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.directory.join("follow-up-owner.lock"))?;
        fs2::FileExt::try_lock_exclusive(&file)?;
        Ok(file)
    }

    pub(crate) fn recover(&self) -> io::Result<Option<Record>> {
        let current = self.load()?;
        if !current
            .as_ref()
            .is_some_and(|record| record.phase == Phase::Active)
        {
            return Ok(current);
        }
        let _owner = match self.claim_owner() {
            Ok(owner) => owner,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return self.load(),
            Err(error) => return Err(error),
        };
        self.edit(|current| {
            let Some(mut record) = current else {
                return Ok((None, None));
            };
            if record.phase == Phase::Active {
                record.phase = Phase::FollowUp;
                bump(&mut record)?;
            }
            Ok((Some(record.clone()), Some(record)))
        })
    }

    fn signal(&self) -> Arc<tokio::sync::watch::Sender<()>> {
        let mut signals = signals().lock().unwrap_or_else(|error| error.into_inner());
        signals.retain(|_, signal| signal.strong_count() > 0);
        if let Some(signal) = signals.get(&self.directory).and_then(Weak::upgrade) {
            return signal;
        }
        let signal = Arc::new(tokio::sync::watch::channel(()).0);
        signals.insert(self.directory.clone(), Arc::downgrade(&signal));
        signal
    }

    pub(crate) async fn wait_for_answer(
        &self,
        delivery_id: &str,
        tool_call_id: &str,
    ) -> Option<Option<String>> {
        let signal = self.signal();
        let mut changed = signal.subscribe();
        loop {
            if let Ok(Some(record)) = self.load()
                && record.delivery_id == delivery_id
            {
                if record.phase == Phase::Dismissed {
                    return Some(None);
                }
                if let Some(answer) = record
                    .questions
                    .iter()
                    .find(|question| question.tool_call_id() == Some(tool_call_id))
                    .and_then(|question| question.answer.clone())
                {
                    return Some(Some(answer));
                }
            }
            changed.changed().await.ok()?;
        }
    }

    pub(crate) fn for_session(id: &str) -> io::Result<Self> {
        if !rustcode_session::valid_session_id(id) {
            return Err(invalid("invalid thread id"));
        }
        Ok(Self {
            directory: crate::sessions::get_active_session_dir(id)
                .ok_or_else(|| io::Error::other("thread storage is unavailable"))?,
        })
    }

    #[cfg(test)]
    fn in_directory(directory: &Path) -> Self {
        Self {
            directory: directory.to_owned(),
        }
    }

    pub(crate) fn load(&self) -> io::Result<Option<Record>> {
        match std::fs::File::open(self.directory.join("follow-up-question.json")) {
            Ok(file) => Ok(Some(serde_json::from_reader(file)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn edit<T>(
        &self,
        change: impl FnOnce(Option<Record>) -> io::Result<(Option<Record>, T)>,
    ) -> io::Result<T> {
        std::fs::create_dir_all(&self.directory)?;
        let lock = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.directory.join("follow-up-question.lock"))?;
        fs2::FileExt::lock_exclusive(&lock)?;
        let before = self.load()?;
        let (after, result) = change(before.clone())?;
        if before != after
            && let Some(record) = after
        {
            crate::atomic_file::write_atomic(
                &self.directory.join("follow-up-question.json"),
                &serde_json::to_vec(&record)?,
            )?;
            if let Some(signal) = signals()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .get(&self.directory)
                .and_then(Weak::upgrade)
            {
                signal.send_replace(());
            }
        }
        Ok(result)
    }

    pub(crate) fn register(
        &self,
        turn_id: &str,
        delivery_id: &str,
        questions: Vec<Question>,
    ) -> io::Result<Record> {
        self.edit(|current| {
            let mut record = match current {
                Some(record) if record.turn_id == turn_id && record.phase == Phase::Active => {
                    record
                }
                Some(record) if matches!(record.phase, Phase::Finished | Phase::Dismissed) => {
                    Record {
                        revision: record.revision,
                        turn_id: turn_id.to_owned(),
                        delivery_id: delivery_id.to_owned(),
                        phase: Phase::Active,
                        questions: Vec::new(),
                    }
                }
                None => Record {
                    revision: 0,
                    turn_id: turn_id.to_owned(),
                    delivery_id: delivery_id.to_owned(),
                    phase: Phase::Active,
                    questions: Vec::new(),
                },
                _ => return Err(invalid("another question batch is still pending")),
            };
            let mut changed = false;
            for question in questions {
                let id = question
                    .tool_call_id()
                    .ok_or_else(|| invalid("question has no tool call id"))?;
                if let Some(existing) = record
                    .questions
                    .iter()
                    .find(|existing| existing.tool_call_id() == Some(id))
                {
                    if existing.item_id != question.item_id
                        || existing.id != question.id
                        || existing.request != question.request
                    {
                        return Err(invalid("question id was reused"));
                    }
                } else {
                    record.questions.push(question);
                    changed = true;
                }
            }
            if changed {
                bump(&mut record)?;
            }
            Ok((Some(record.clone()), record))
        })
    }

    pub(crate) fn complete(
        &self,
        turn_id: &str,
        remaining: &[Question],
        completed: bool,
    ) -> io::Result<Record> {
        self.edit(|current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            if record.turn_id != turn_id {
                return Err(invalid("question turn is no longer active"));
            }
            if matches!(record.phase, Phase::Finished | Phase::Dismissed) {
                return Ok((Some(record.clone()), record));
            }
            if record.phase != Phase::Active {
                return Err(invalid("question turn is no longer active"));
            }
            let mut questions = Vec::with_capacity(remaining.len());
            for item in remaining {
                let existing = record
                    .questions
                    .iter()
                    .find(|existing| existing.tool_call_id() == item.tool_call_id())
                    .ok_or_else(|| invalid("question was not registered"))?;
                let mut question = existing.clone();
                question.request.clone_from(&item.request);
                if question.answer.is_none() {
                    question.answer.clone_from(&item.answer);
                }
                questions.push(question);
            }
            record.questions = questions;
            record.phase = if !completed {
                Phase::Dismissed
            } else if record.questions.is_empty() {
                Phase::Finished
            } else {
                Phase::FollowUp
            };
            bump(&mut record)?;
            Ok((Some(record.clone()), record))
        })
    }

    pub(crate) fn answer(
        &self,
        delivery_id: &str,
        tool_call_id: &str,
        answer: &str,
    ) -> io::Result<(AnswerResult, Record)> {
        if answer.trim().is_empty() {
            return Err(invalid("answer is empty"));
        }
        self.edit(|current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            let mut result = AnswerResult::Conflict;
            if record.delivery_id == delivery_id
                && matches!(record.phase, Phase::Active | Phase::FollowUp)
                && let Some(question) = record
                    .questions
                    .iter_mut()
                    .find(|question| question.tool_call_id() == Some(tool_call_id))
            {
                result = match &question.answer {
                    Some(previous) if previous == answer => AnswerResult::Replayed,
                    Some(_) => AnswerResult::Conflict,
                    None => {
                        question.answer = Some(answer.to_owned());
                        AnswerResult::Accepted
                    }
                };
            }
            if result == AnswerResult::Accepted {
                bump(&mut record)?;
            }
            Ok((Some(record.clone()), (result, record)))
        })
    }

    pub(crate) fn dismiss(
        &self,
        delivery_id: &str,
        tool_call_id: &str,
    ) -> io::Result<(AnswerResult, Record)> {
        self.edit(|current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            let available = record.delivery_id == delivery_id
                && matches!(record.phase, Phase::Active | Phase::FollowUp)
                && record.questions.iter().any(|question| {
                    question.tool_call_id() == Some(tool_call_id) && question.answer.is_none()
                });
            let result = if available {
                record.phase = Phase::Dismissed;
                bump(&mut record)?;
                AnswerResult::Accepted
            } else {
                AnswerResult::Conflict
            };
            Ok((Some(record.clone()), (result, record)))
        })
    }

    pub(crate) fn finish_answered(&self, delivery_id: &str) -> io::Result<Option<Record>> {
        self.finish_if(delivery_id, Phase::Finished, |record| {
            !record.questions.is_empty()
                && record
                    .questions
                    .iter()
                    .all(|question| question.answer.is_some())
        })
    }

    pub(crate) fn dismiss_unanswered(&self, delivery_id: &str) -> io::Result<Option<Record>> {
        self.finish_if(delivery_id, Phase::Dismissed, |record| {
            record
                .questions
                .iter()
                .any(|question| question.answer.is_none())
        })
    }

    fn finish_if(
        &self,
        delivery_id: &str,
        phase: Phase,
        condition: impl FnOnce(&Record) -> bool,
    ) -> io::Result<Option<Record>> {
        self.edit(|current| {
            let Some(mut record) = current else {
                return Ok((None, None));
            };
            if record.delivery_id == delivery_id
                && record.phase == Phase::FollowUp
                && condition(&record)
            {
                record.phase = phase;
                bump(&mut record)?;
                return Ok((Some(record.clone()), Some(record)));
            }
            Ok((Some(record), None))
        })
    }
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn bump(record: &mut Record) -> io::Result<()> {
    record.revision = record
        .revision
        .checked_add(1)
        .ok_or_else(|| io::Error::other("question revision overflow"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::{Arc, Barrier};

    fn question(item: &str, id: &str, options: &[&str]) -> Question {
        Question {
            item_id: item.to_owned(),
            id: id.to_owned(),
            request: json!({
                "toolCall": {"toolCallId": format!("question:{item}:{id}"),
                    "rawInput": {"question": id, "options": options}},
                "options": options,
            }),
            answer: None,
        }
    }

    #[tokio::test]
    async fn stored_answer_wakes_the_turn_without_a_client_reply() {
        for dismissed in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::in_directory(dir.path());
            store
                .register(
                    "turn",
                    "delivery",
                    vec![question("message", "database", &["SQLite"])],
                )
                .unwrap();
            let waiting = store.wait_for_answer("delivery", "question:message:database");
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            if dismissed {
                store
                    .dismiss("delivery", "question:message:database")
                    .unwrap();
            } else {
                let (_, record) = store
                    .answer("delivery", "question:message:database", "SQLite")
                    .unwrap();
                let update = serde_json::to_value(record.update().unwrap()).unwrap();
                assert_eq!(
                    update["_meta"]["rustcode"]["followUpActiveAnswers"][0]["answer"],
                    "SQLite"
                );
            }
            assert_eq!(
                waiting.await,
                Some(if dismissed {
                    None
                } else {
                    Some("SQLite".to_owned())
                })
            );
        }
    }

    #[test]
    fn reload_recovers_an_orphan_without_stealing_a_live_question() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let owner = store.claim_owner().unwrap();
        let questions = vec![
            question("message", "database", &["Postgres", "SQLite"]),
            question("message", "tests", &["Yes", "No"]),
        ];
        store
            .register("turn", "delivery", questions.clone())
            .unwrap();
        store
            .answer("delivery", "question:message:database", "SQLite")
            .unwrap();
        assert_eq!(store.recover().unwrap().unwrap().phase, Phase::Active);
        drop(owner);
        let recovered = Store::in_directory(dir.path()).recover().unwrap().unwrap();
        assert_eq!(recovered.phase, Phase::FollowUp);
        assert_eq!(recovered.questions[0].answer.as_deref(), Some("SQLite"));
        assert_eq!(recovered.questions[1].request, questions[1].request);
        assert!(recovered.questions[1].answer.is_none());
        assert_eq!(store.recover().unwrap().unwrap(), recovered);
    }

    #[test]
    fn answers_survive_completion_in_either_order_and_reopen() {
        for answer_first in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::in_directory(dir.path());
            let first = question("message", "database", &["Postgres", "SQLite"]);
            let second = question("message", "tests", &["Yes", "No"]);
            let questions = vec![first.clone(), second.clone()];
            store
                .register("turn", "delivery", questions.clone())
                .unwrap();
            if answer_first {
                assert_eq!(
                    store
                        .answer("delivery", "question:message:database", "SQLite")
                        .unwrap()
                        .0,
                    AnswerResult::Accepted
                );
            }
            store.complete("turn", &questions, true).unwrap();
            if !answer_first {
                assert_eq!(
                    store
                        .answer("delivery", "question:message:database", "SQLite")
                        .unwrap()
                        .0,
                    AnswerResult::Accepted
                );
            }
            let reopened = Store::in_directory(dir.path()).load().unwrap().unwrap();
            assert_eq!(reopened.phase, Phase::FollowUp);
            assert_eq!(
                reopened
                    .questions
                    .iter()
                    .map(|question| question.id.as_str())
                    .collect::<Vec<_>>(),
                ["database", "tests"]
            );
            assert_eq!(reopened.questions[0].request, first.request);
            assert_eq!(reopened.questions[0].answer.as_deref(), Some("SQLite"));
            assert_eq!(reopened.questions[1].request, second.request);
            assert_eq!(reopened.questions[1].answer, None);
        }
    }

    #[test]
    fn competing_clients_cannot_replace_the_first_answer() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let questions = vec![question("message", "choice", &["One", "Two"])];
        store
            .register("turn", "delivery", questions.clone())
            .unwrap();
        store.complete("turn", &questions, true).unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let threads = ["One", "Two"].map(|answer| {
            let path = dir.path().to_owned();
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                Store::in_directory(&path)
                    .answer("delivery", "question:message:choice", answer)
                    .unwrap()
                    .0
            })
        });
        barrier.wait();
        let outcomes = threads.map(|thread| thread.join().unwrap());
        assert_eq!(
            outcomes
                .iter()
                .filter(|result| **result == AnswerResult::Accepted)
                .count(),
            1
        );
        assert_eq!(
            outcomes
                .iter()
                .filter(|result| **result == AnswerResult::Conflict)
                .count(),
            1
        );
        let winner = store.load().unwrap().unwrap().questions[0]
            .answer
            .clone()
            .unwrap();
        assert_eq!(
            store
                .answer("delivery", "question:message:choice", &winner)
                .unwrap()
                .0,
            AnswerResult::Replayed
        );
    }

    #[test]
    fn dismissed_and_finished_batches_do_not_accept_late_answers() {
        for phase in [Phase::Dismissed, Phase::Finished] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::in_directory(dir.path());
            let questions = vec![question("message", "choice", &["One"])];
            store
                .register("turn", "delivery", questions.clone())
                .unwrap();
            store.complete("turn", &questions, true).unwrap();
            if phase == Phase::Finished {
                store
                    .answer("delivery", "question:message:choice", "earlier")
                    .unwrap();
                store.finish_answered("delivery").unwrap().unwrap();
            } else {
                store.dismiss_unanswered("delivery").unwrap().unwrap();
            }
            let (result, record) = store
                .answer("delivery", "question:message:choice", "One")
                .unwrap();
            assert_eq!(result, AnswerResult::Conflict);
            assert_eq!(record.phase, phase);
            assert_eq!(
                Store::in_directory(dir.path()).load().unwrap().unwrap(),
                record
            );
        }
    }

    #[test]
    fn a_new_prompt_cannot_dismiss_an_answer_that_won_the_race() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let questions = vec![question("message", "choice", &["One"])];
        store
            .register("turn", "delivery", questions.clone())
            .unwrap();
        store.complete("turn", &questions, true).unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let answer_path = dir.path().to_owned();
        let answer_barrier = Arc::clone(&barrier);
        let answer = std::thread::spawn(move || {
            answer_barrier.wait();
            Store::in_directory(&answer_path)
                .answer("delivery", "question:message:choice", "One")
                .unwrap()
                .0
        });
        let dismiss_path = dir.path().to_owned();
        let dismiss_barrier = Arc::clone(&barrier);
        let dismiss = std::thread::spawn(move || {
            dismiss_barrier.wait();
            Store::in_directory(&dismiss_path)
                .dismiss_unanswered("delivery")
                .unwrap()
                .is_some()
        });
        barrier.wait();
        let answer = answer.join().unwrap();
        let dismissed = dismiss.join().unwrap();
        let record = store.load().unwrap().unwrap();
        if dismissed {
            assert_eq!(answer, AnswerResult::Conflict);
            assert_eq!(record.phase, Phase::Dismissed);
        } else {
            assert_eq!(answer, AnswerResult::Accepted);
            assert_eq!(record.phase, Phase::FollowUp);
            assert_eq!(record.questions[0].answer.as_deref(), Some("One"));
        }
    }

    #[test]
    fn another_item_keeps_the_delivery_and_replay_preserves_the_full_batch() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let first = question("first", "database", &["Postgres", "SQLite"]);
        let second = question("second", "tests", &["Yes", "No"]);
        store
            .register("turn", "delivery-one", vec![first.clone()])
            .unwrap();
        let registered = store
            .register("turn", "delivery-two", vec![second.clone()])
            .unwrap();
        assert_eq!(registered.delivery_id, "delivery-one");
        let answer = "SQLite\nAttached file `schema.sql`:\ncreate table t (id int);";
        store
            .answer("delivery-one", "question:first:database", answer)
            .unwrap();
        let completed = store.complete("turn", &[first, second], true).unwrap();
        let update = serde_json::to_value(completed.update().unwrap()).unwrap();
        let rustcode = &update["_meta"]["rustcode"];
        assert_eq!(rustcode["followUpDeliveryId"], "delivery-one");
        assert_eq!(rustcode["followUpRevision"], completed.revision);
        assert_eq!(rustcode["followUpQuestions"][0]["id"], "database");
        assert_eq!(rustcode["followUpQuestions"][0]["answer"], answer);
        assert_eq!(rustcode["followUpQuestions"][1]["id"], "tests");
        assert_eq!(
            rustcode["followUpQuestions"][1]["request"]["options"],
            json!(["Yes", "No"])
        );
        assert_eq!(
            Store::in_directory(dir.path()).load().unwrap(),
            Some(completed)
        );
    }

    #[test]
    fn an_answer_and_a_dismissal_have_one_winner() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let questions = vec![question("message", "choice", &["One"])];
        store
            .register("turn", "delivery", questions.clone())
            .unwrap();
        store.complete("turn", &questions, true).unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let answer_path = dir.path().to_owned();
        let answer_barrier = Arc::clone(&barrier);
        let answer = std::thread::spawn(move || {
            answer_barrier.wait();
            Store::in_directory(&answer_path)
                .answer("delivery", "question:message:choice", "One")
                .unwrap()
                .0
        });
        let dismiss_path = dir.path().to_owned();
        let dismiss_barrier = Arc::clone(&barrier);
        let dismiss = std::thread::spawn(move || {
            dismiss_barrier.wait();
            Store::in_directory(&dismiss_path)
                .dismiss("delivery", "question:message:choice")
                .unwrap()
                .0
        });
        barrier.wait();
        let answer = answer.join().unwrap();
        let dismiss = dismiss.join().unwrap();
        assert_ne!(answer, dismiss);
        assert!(matches!(
            (answer, dismiss),
            (AnswerResult::Accepted, AnswerResult::Conflict)
                | (AnswerResult::Conflict, AnswerResult::Accepted)
        ));
        let stored = store.load().unwrap().unwrap();
        if answer == AnswerResult::Accepted {
            assert_eq!(stored.phase, Phase::FollowUp);
            assert_eq!(stored.questions[0].answer.as_deref(), Some("One"));
        } else {
            assert_eq!(stored.phase, Phase::Dismissed);
            assert_eq!(stored.questions[0].answer, None);
        }
    }
}
