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
    Unconfirmed,
    Claimed,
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
    #[serde(default)]
    pub(crate) attempted_items: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) images: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) confirmed_items: Vec<String>,
    #[serde(default)]
    pub(crate) recovery_decision: Option<bool>,
    #[serde(default)]
    pub(crate) previous_delivery_ids: Vec<String>,
    #[serde(default)]
    pub(crate) answer_fingerprints: HashMap<String, String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
struct Journal {
    records: Vec<Record>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Stored {
    Journal(Journal),
    Record(Record),
}

enum RecordKey<'a> {
    Turn(&'a str),
    Delivery(&'a str),
}

impl RecordKey<'_> {
    fn matches(&self, record: &Record) -> bool {
        match self {
            Self::Turn(id) => record.turn_id == *id,
            Self::Delivery(id) => {
                record.delivery_id == *id
                    || record
                        .previous_delivery_ids
                        .iter()
                        .any(|previous| previous.as_str() == *id)
            }
        }
    }
}

impl Record {
    pub(crate) fn visible_questions(&self) -> Vec<Question> {
        if self.phase != Phase::Unconfirmed {
            return self.questions.clone();
        }
        let saved = self
            .questions
            .iter()
            .filter_map(|question| {
                let answer = question.answer.as_ref()?;
                let text = question
                    .request
                    .pointer("/toolCall/rawInput/question")?
                    .as_str()?;
                Some(format!("{text} [{}]: {answer}", question.id))
            })
            .collect::<Vec<_>>()
            .join("\n");
        let prompt = crate::controller::QuestionPrompt {
            header: "Answer delivery interrupted".to_owned(),
            text: format!(
                "The answer may have reached the previous turn. Check the conversation before sending it again.\n\n{saved}\n\nContinue with these saved answers?"
            ),
            options: vec!["Continue with saved answers".to_owned()],
            descriptions: vec![String::new()],
            multiple: false,
        };
        let mut request = crate::acp::questions::question_permission_request(
            "",
            &format!("recover:{}", self.delivery_id),
            &prompt,
        );
        if let Some(meta) = request
            .meta
            .as_mut()
            .and_then(|meta| meta.get_mut("rustcode"))
        {
            meta["answerKinds"] = json!(["options"]);
        }
        vec![Question {
            item_id: "recovery".to_owned(),
            id: "recovery".to_owned(),
            request: serde_json::to_value(request).expect("question request is serializable"),
            answer: None,
        }]
    }

    pub(crate) fn update(&self) -> Option<SessionUpdate> {
        let mut rustcode = json!({
            "followUpDeliveryId": self.delivery_id,
            "followUpRevision": self.revision,
        });
        if !self.previous_delivery_ids.is_empty() {
            rustcode["followUpReplaces"] = json!(self.previous_delivery_ids);
        }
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
        } else if matches!(self.phase, Phase::FollowUp | Phase::Unconfirmed) {
            let questions = self.visible_questions();
            let first = questions.first()?;
            rustcode["followUpQuestion"] = first.request.clone();
            rustcode["followUpQuestions"] = json!(questions.iter().map(|question| {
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

pub(crate) fn snapshot(id: &str) -> Vec<SessionUpdate> {
    let Ok(store) = Store::for_session(id) else {
        return Vec::new();
    };
    store
        .recovered()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|record| record.update())
        .collect()
}

pub(crate) fn answer_blocks(prompt: Vec<ContentBlock>, images: &[PathBuf]) -> Vec<ContentBlock> {
    split_images(prompt, images, |path| {
        let mime = crate::controller::image_mime(path)?;
        let image = agent_client_protocol::schema::v1::ImageContent::new("", mime)
            .uri(format!("file://{}", path.display()));
        let mut block = ContentBlock::Image(image);
        crate::controller::materialize_images(std::slice::from_mut(&mut block)).ok()?;
        Some(block)
    })
}

fn split_images(
    prompt: Vec<ContentBlock>,
    images: &[PathBuf],
    mut load: impl FnMut(&std::path::Path) -> Option<ContentBlock>,
) -> Vec<ContentBlock> {
    if images.is_empty()
        || prompt
            .iter()
            .any(|block| matches!(block, ContentBlock::Image(_)))
    {
        return prompt;
    }
    let mut markers: HashMap<_, _> = images
        .iter()
        .map(|path| (crate::controller::image_marker(path), path))
        .collect();
    let mut blocks = Vec::new();
    for block in prompt {
        let ContentBlock::Text(text) = &block else {
            blocks.push(block);
            continue;
        };
        let mut rest = text.text.as_str();
        let mut found = false;
        while let Some((offset, marker)) = markers
            .keys()
            .filter_map(|marker| {
                rest.find(marker.as_str())
                    .map(|offset| (offset, marker.clone()))
            })
            .min_by_key(|(offset, _)| *offset)
        {
            let path = markers.remove(&marker).unwrap();
            let Some(image) = load(path) else { continue };
            let before = rest[..offset].trim_end_matches('\n');
            if !before.is_empty() {
                blocks.push(ContentBlock::Text(TextContent::new(before)));
            }
            blocks.push(image);
            found = true;
            rest = rest[offset + marker.len()..].trim_start_matches('\n');
        }
        if !found {
            blocks.push(block);
        } else if !rest.is_empty() {
            blocks.push(ContentBlock::Text(TextContent::new(rest)));
        }
    }
    blocks
}

pub(crate) struct ClaimedDelivery {
    store: Store,
    delivery_id: String,
    pub(crate) images: Vec<PathBuf>,
    _owner: std::fs::File,
}

impl ClaimedDelivery {
    pub(crate) fn finish(self) -> io::Result<Option<SessionUpdate>> {
        match self.store.finish_answered(&self.delivery_id) {
            Ok(record) => Ok(record.and_then(|record| record.update())),
            Err(error) => {
                crate::dbg_log!("could not finish a question delivery: {error}");
                self.unconfirm()
            }
        }
    }

    pub(crate) fn unconfirm(self) -> io::Result<Option<SessionUpdate>> {
        let Self {
            store,
            delivery_id,
            _owner,
            ..
        } = self;
        drop(_owner);
        store.recover()?;
        Ok(store
            .delivery(&delivery_id)?
            .and_then(|record| record.update()))
    }
}

#[derive(Debug)]
pub(crate) enum ClaimError {
    AlreadyClaimed,
    Storage(io::Error),
}

impl From<io::Error> for ClaimError {
    fn from(error: io::Error) -> Self {
        Self::Storage(error)
    }
}

pub(crate) fn claim_delivery(
    id: &str,
    delivery_id: &str,
) -> Result<Option<(SessionUpdate, ClaimedDelivery)>, ClaimError> {
    let Ok(store) = Store::for_session(id) else {
        return Ok(None);
    };
    store.claim_delivery(delivery_id)
}

impl Store {
    pub(crate) fn claim_delivery(
        self,
        delivery_id: &str,
    ) -> Result<Option<(SessionUpdate, ClaimedDelivery)>, ClaimError> {
        let Some(record) = self.delivery(delivery_id)? else {
            return Ok(None);
        };
        if record.delivery_id != delivery_id {
            return Err(invalid("question delivery was replaced").into());
        }
        let owner = self.claim_delivery_owner(delivery_id).map_err(|error| {
            if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() {
                ClaimError::AlreadyClaimed
            } else {
                ClaimError::Storage(error)
            }
        })?;
        let record = self
            .mark_claimed(delivery_id)?
            .ok_or(ClaimError::AlreadyClaimed)?;
        let update = record
            .update()
            .ok_or_else(|| invalid("question delivery has no update"))?;
        Ok(Some((
            update,
            ClaimedDelivery {
                store: self,
                delivery_id: delivery_id.to_owned(),
                images: record.images,
                _owner: owner,
            },
        )))
    }
    pub(crate) fn recovered(&self) -> io::Result<Vec<Record>> {
        self.recover()?;
        self.all()
    }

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

    pub(crate) fn claim_delivery_owner(&self, delivery_id: &str) -> io::Result<std::fs::File> {
        if !rustcode_session::valid_session_id(delivery_id) {
            return Err(invalid("invalid question delivery id"));
        }
        std::fs::create_dir_all(&self.directory)?;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(
                self.directory
                    .join(format!("follow-up-delivery-{delivery_id}.lock")),
            )?;
        fs2::FileExt::try_lock_exclusive(&file)?;
        Ok(file)
    }

    pub(crate) fn recover(&self) -> io::Result<Option<Record>> {
        for existing in self.all()? {
            let owner = match existing.phase {
                Phase::Active => self.claim_owner(),
                Phase::Claimed => self.claim_delivery_owner(&existing.delivery_id),
                _ => continue,
            };
            let _owner = match owner {
                Ok(owner) => owner,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                Err(error) => return Err(error),
            };
            self.edit(RecordKey::Delivery(&existing.delivery_id), |current| {
                let Some(mut record) = current else {
                    return Ok((None, ()));
                };
                if record.phase == existing.phase {
                    record
                        .questions
                        .retain(|q| !record.confirmed_items.contains(&q.item_id));
                    record.phase = if record.questions.is_empty() {
                        Phase::Finished
                    } else if record.phase == Phase::Claimed || !record.attempted_items.is_empty() {
                        Phase::Unconfirmed
                    } else {
                        Phase::FollowUp
                    };
                    bump(&mut record)?;
                }
                Ok((Some(record), ()))
            })?;
        }
        self.load()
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
            if let Ok(Some(record)) = self.delivery(delivery_id) {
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
    pub(crate) fn in_directory(directory: &Path) -> Self {
        Self {
            directory: directory.to_owned(),
        }
    }

    pub(crate) fn load(&self) -> io::Result<Option<Record>> {
        Ok(self.all()?.into_iter().last())
    }

    pub(crate) fn all(&self) -> io::Result<Vec<Record>> {
        Ok(self.load_journal()?.records)
    }

    pub(crate) fn delivery(&self, id: &str) -> io::Result<Option<Record>> {
        Ok(self.all()?.into_iter().find(|record| {
            record.delivery_id == id
                || record
                    .previous_delivery_ids
                    .iter()
                    .any(|previous| previous.as_str() == id)
        }))
    }

    pub(crate) fn question(&self, tool_call_id: &str) -> io::Result<Option<Record>> {
        Ok(self.all()?.into_iter().find(|record| {
            record
                .visible_questions()
                .iter()
                .any(|question| question.tool_call_id() == Some(tool_call_id))
        }))
    }

    fn load_journal(&self) -> io::Result<Journal> {
        match std::fs::File::open(self.directory.join("follow-up-question.json")) {
            Ok(file) => match serde_json::from_reader(file)? {
                Stored::Journal(journal) => Ok(journal),
                Stored::Record(record) => Ok(Journal {
                    records: vec![record],
                }),
            },
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Journal::default()),
            Err(error) => Err(error),
        }
    }

    fn edit<T>(
        &self,
        key: RecordKey<'_>,
        change: impl FnOnce(Option<Record>) -> io::Result<(Option<Record>, T)>,
    ) -> io::Result<T> {
        std::fs::create_dir_all(&self.directory)?;
        let lock = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.directory.join("follow-up-question.lock"))?;
        fs2::FileExt::lock_exclusive(&lock)?;
        let mut journal = self.load_journal()?;
        let index = journal
            .records
            .iter()
            .position(|record| key.matches(record));
        let before = index.map(|index| journal.records[index].clone());
        let (after, result) = change(before.clone())?;
        if before != after
            && let Some(record) = after
        {
            if let Some(index) = index {
                journal.records[index] = record;
            } else {
                journal.records.push(record);
            }
            crate::atomic_file::write_atomic(
                &self.directory.join("follow-up-question.json"),
                &serde_json::to_vec(&journal)?,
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
        self.edit(RecordKey::Turn(turn_id), |current| {
            let mut record = match current {
                Some(record) if record.turn_id == turn_id && record.phase == Phase::Active => {
                    record
                }
                None => Record {
                    revision: 0,
                    turn_id: turn_id.to_owned(),
                    delivery_id: delivery_id.to_owned(),
                    phase: Phase::Active,
                    questions: Vec::new(),
                    attempted_items: Vec::new(),
                    images: Vec::new(),
                    confirmed_items: Vec::new(),
                    recovery_decision: None,
                    previous_delivery_ids: Vec::new(),
                    answer_fingerprints: HashMap::new(),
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
        self.edit(RecordKey::Turn(turn_id), |current| {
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
                if record.confirmed_items.contains(&item.item_id) {
                    continue;
                }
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
            record
                .attempted_items
                .retain(|item| questions.iter().any(|question| &question.item_id == item));
            record.questions = questions;
            record.phase = if !completed {
                Phase::Dismissed
            } else if record.questions.is_empty() {
                Phase::Finished
            } else if !record.attempted_items.is_empty() {
                Phase::Unconfirmed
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
        self.answer_with(delivery_id, tool_call_id, None, |_| Ok(answer.to_owned()))
    }

    pub(crate) fn answer_with(
        &self,
        delivery_id: &str,
        tool_call_id: &str,
        fingerprint: Option<&str>,
        materialize: impl FnOnce(&mut Vec<PathBuf>) -> io::Result<String>,
    ) -> io::Result<(AnswerResult, Record)> {
        self.edit(RecordKey::Delivery(delivery_id), |current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            let mut result = AnswerResult::Conflict;
            if record.delivery_id == delivery_id
                && let Some(index) = record
                    .questions
                    .iter()
                    .position(|question| question.tool_call_id() == Some(tool_call_id))
            {
                let saved = record
                    .answer_fingerprints
                    .get(tool_call_id)
                    .map(String::as_str);
                if record.questions[index].answer.is_some()
                    && fingerprint.is_some()
                    && saved == fingerprint
                {
                    result = AnswerResult::Replayed;
                } else if (record.questions[index].answer.is_some()
                    && (saved.is_none() || fingerprint.is_none()))
                    || (record.questions[index].answer.is_none()
                        && matches!(record.phase, Phase::Active | Phase::FollowUp))
                {
                    let mut images = Vec::new();
                    let answer = materialize(&mut images)?;
                    if answer.trim().is_empty() {
                        return Err(invalid("answer is empty"));
                    }
                    result = match &record.questions[index].answer {
                        Some(previous) if previous == &answer => AnswerResult::Replayed,
                        Some(_) => AnswerResult::Conflict,
                        None => {
                            record.images.extend(images);
                            record.questions[index].answer = Some(answer);
                            if let Some(fingerprint) = fingerprint {
                                record
                                    .answer_fingerprints
                                    .insert(tool_call_id.to_owned(), fingerprint.to_owned());
                            }
                            AnswerResult::Accepted
                        }
                    };
                }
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
        self.edit(RecordKey::Delivery(delivery_id), |current| {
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

    pub(crate) fn mark_steering(&self, delivery_id: &str, item_id: &str) -> io::Result<()> {
        self.edit(RecordKey::Delivery(delivery_id), |current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            let questions: Vec<_> = record
                .questions
                .iter()
                .filter(|question| question.item_id == item_id)
                .collect();
            if record.phase != Phase::Active
                || record.confirmed_items.iter().any(|id| id == item_id)
                || questions.is_empty()
                || questions.iter().any(|question| question.answer.is_none())
            {
                return Err(invalid("question is not ready to steer"));
            }
            if !record.attempted_items.iter().any(|item| item == item_id) {
                record.attempted_items.push(item_id.to_owned());
                bump(&mut record)?;
            }
            Ok((Some(record), ()))
        })
    }

    pub(crate) fn confirm_steer(&self, delivery_id: &str, item_id: &str) -> io::Result<()> {
        self.edit(RecordKey::Delivery(delivery_id), |current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            if record.delivery_id == delivery_id
                && record.phase == Phase::Active
                && record.attempted_items.iter().any(|id| id == item_id)
            {
                record.attempted_items.retain(|id| id != item_id);
                record.confirmed_items.push(item_id.to_owned());
                bump(&mut record)?;
            }
            Ok((Some(record), ()))
        })
    }

    pub(crate) fn decide_recovery(
        &self,
        delivery_id: &str,
        tool_call_id: &str,
        resume: bool,
    ) -> io::Result<(AnswerResult, Record)> {
        self.edit(RecordKey::Delivery(delivery_id), |current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            let matches = tool_call_id == format!("question:recover:{delivery_id}");
            let result = if matches
                && record.delivery_id == delivery_id
                && record.phase == Phase::Unconfirmed
            {
                if resume {
                    record
                        .previous_delivery_ids
                        .push(record.delivery_id.clone());
                    record.delivery_id = format!("question-{}", uuid::Uuid::new_v4());
                }
                record.phase = if resume {
                    Phase::FollowUp
                } else {
                    Phase::Dismissed
                };
                record.attempted_items.clear();
                record.recovery_decision = Some(resume);
                bump(&mut record)?;
                AnswerResult::Accepted
            } else if matches
                && ((record.delivery_id == delivery_id && record.recovery_decision == Some(resume))
                    || (record.delivery_id != delivery_id && resume))
            {
                AnswerResult::Replayed
            } else {
                AnswerResult::Conflict
            };
            Ok((Some(record.clone()), (result, record)))
        })
    }

    pub(crate) fn mark_claimed(&self, delivery_id: &str) -> io::Result<Option<Record>> {
        self.edit(RecordKey::Delivery(delivery_id), |current| {
            let mut record = current.ok_or_else(|| invalid("question batch was not registered"))?;
            if record.delivery_id == delivery_id
                && matches!(record.phase, Phase::Claimed | Phase::Finished)
            {
                return Ok((Some(record), None));
            }
            if record.delivery_id != delivery_id
                || record.phase != Phase::FollowUp
                || record.questions.is_empty()
                || record
                    .questions
                    .iter()
                    .any(|question| question.answer.is_none())
            {
                return Err(invalid("question delivery is not ready"));
            }
            record.phase = Phase::Claimed;
            bump(&mut record)?;
            Ok((Some(record.clone()), Some(record)))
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
            record.phase == Phase::FollowUp
                && record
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
        self.edit(RecordKey::Delivery(delivery_id), |current| {
            let Some(mut record) = current else {
                return Ok((None, None));
            };
            if record.delivery_id == delivery_id
                && (record.phase == Phase::FollowUp
                    || (record.phase == Phase::Claimed && phase == Phase::Finished)
                    || (record.phase == Phase::Unconfirmed && phase == Phase::Dismissed))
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

    #[test]
    fn only_images_saved_with_the_answer_become_input_blocks() {
        let text = |s: &str| ContentBlock::Text(TextContent::new(s));
        let input = vec![text(
            "Look\n\n![image](file:///saved.png)\n\n![image](file:///other.png)",
        )];
        let saved = [PathBuf::from("/saved.png")];
        assert_eq!(split_images(input.clone(), &saved, |_| None), input);
        let image = ContentBlock::Image(agent_client_protocol::schema::v1::ImageContent::new(
            "QUJD",
            "image/png",
        ));
        let blocks = split_images(input, &saved, |path| {
            assert_eq!(path, saved[0]);
            Some(image.clone())
        });
        assert_eq!(
            blocks,
            [text("Look"), image, text("![image](file:///other.png)")]
        );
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
    fn confirmed_steers_do_not_reappear_after_a_restart() {
        for another in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::in_directory(dir.path());
            let owner = store.claim_owner().unwrap();
            store
                .register(
                    "turn",
                    "delivery",
                    vec![question("message", "database", &["SQLite"])],
                )
                .unwrap();
            store
                .answer("delivery", "question:message:database", "SQLite")
                .unwrap();
            store.mark_steering("delivery", "message").unwrap();
            store.confirm_steer("delivery", "message").unwrap();
            if another {
                store
                    .register(
                        "turn",
                        "delivery",
                        vec![question("other", "tests", &["Yes"])],
                    )
                    .unwrap();
            }
            drop(owner);
            let record = Store::in_directory(dir.path()).recover().unwrap().unwrap();
            assert!(record.attempted_items.is_empty());
            if another {
                assert_eq!(record.phase, Phase::FollowUp);
                assert_eq!(record.questions, [question("other", "tests", &["Yes"])]);
            } else {
                assert_eq!(record.phase, Phase::Finished);
                assert!(record.questions.is_empty());
            }
        }
    }

    #[test]
    fn an_interrupted_steer_requires_an_explicit_decision_before_resending() {
        for continue_sending in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::in_directory(dir.path());
            let owner = store.claim_owner().unwrap();
            let questions = vec![question("message", "database", &["Postgres", "SQLite"])];
            store
                .register("turn", "delivery", questions.clone())
                .unwrap();
            store
                .answer("delivery", "question:message:database", "SQLite")
                .unwrap();
            store.mark_steering("delivery", "message").unwrap();
            drop(owner);

            let recovered = Store::in_directory(dir.path()).recover().unwrap().unwrap();
            assert_eq!(recovered.phase, Phase::Unconfirmed);
            assert_eq!(recovered.questions[0].answer.as_deref(), Some("SQLite"));
            assert!(store.dismiss_unanswered("delivery").unwrap().is_none());
            let shown = recovered.visible_questions();
            assert_eq!(shown.len(), 1);
            assert!(
                shown[0].request["toolCall"]["rawInput"]["question"]
                    .as_str()
                    .unwrap()
                    .contains("SQLite")
            );
            let tool_call_id = shown[0].tool_call_id().unwrap();
            let (result, decided) = store
                .decide_recovery("delivery", tool_call_id, continue_sending)
                .unwrap();
            assert_eq!(result, AnswerResult::Accepted);
            assert_eq!(
                decided.phase,
                if continue_sending {
                    Phase::FollowUp
                } else {
                    Phase::Dismissed
                }
            );
            assert_eq!(decided.questions[0].answer.as_deref(), Some("SQLite"));
            assert_eq!(
                store
                    .decide_recovery("delivery", tool_call_id, !continue_sending)
                    .unwrap()
                    .0,
                AnswerResult::Conflict
            );
        }
    }

    #[test]
    fn a_completed_turn_keeps_an_unconfirmed_steer_but_not_one_acknowledged_by_codex() {
        for acknowledged in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::in_directory(dir.path());
            let questions = vec![question("message", "database", &["SQLite"])];
            store
                .register("turn", "delivery", questions.clone())
                .unwrap();
            store
                .answer("delivery", "question:message:database", "SQLite")
                .unwrap();
            store.mark_steering("delivery", "message").unwrap();
            let remaining = if acknowledged {
                &[][..]
            } else {
                &questions[..]
            };
            let completed = store.complete("turn", remaining, true).unwrap();
            assert_eq!(
                completed.phase,
                if acknowledged {
                    Phase::Finished
                } else {
                    Phase::Unconfirmed
                }
            );
        }
    }

    #[test]
    fn a_crashed_claim_keeps_the_answer_and_retries_with_a_new_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let questions = vec![question("message", "database", &["SQLite"])];
        store
            .register("turn", "delivery", questions.clone())
            .unwrap();
        store.complete("turn", &questions, true).unwrap();
        store
            .answer("delivery", "question:message:database", "SQLite")
            .unwrap();
        let owner = store.claim_delivery_owner("delivery").unwrap();
        store.mark_claimed("delivery").unwrap().unwrap();
        assert_eq!(store.recover().unwrap().unwrap().phase, Phase::Claimed);
        drop(owner);
        let interrupted = store.recover().unwrap().unwrap();
        assert_eq!(interrupted.phase, Phase::Unconfirmed);
        assert_eq!(interrupted.questions[0].answer.as_deref(), Some("SQLite"));
        let (decision, retried) = store
            .decide_recovery("delivery", "question:recover:delivery", true)
            .unwrap();
        assert_eq!(decision, AnswerResult::Accepted);
        assert_ne!(retried.delivery_id, "delivery");
        assert_eq!(retried.phase, Phase::FollowUp);
        assert_eq!(retried.questions[0].answer.as_deref(), Some("SQLite"));
        assert_eq!(retried.previous_delivery_ids, vec!["delivery"]);
        assert_eq!(
            store
                .decide_recovery("delivery", "question:recover:delivery", true)
                .unwrap()
                .0,
            AnswerResult::Replayed
        );
        let owner = store.claim_delivery_owner(&retried.delivery_id).unwrap();
        store.mark_claimed(&retried.delivery_id).unwrap().unwrap();
        drop(owner);
        assert_eq!(store.recover().unwrap().unwrap().phase, Phase::Unconfirmed);
        assert_eq!(
            store
                .decide_recovery("delivery", "question:recover:delivery", true)
                .unwrap()
                .0,
            AnswerResult::Replayed
        );
        let still_pending = store.delivery(&retried.delivery_id).unwrap().unwrap();
        assert_eq!(still_pending.phase, Phase::Unconfirmed);
        assert_eq!(still_pending.delivery_id, retried.delivery_id);
        assert_eq!(
            store
                .decide_recovery(
                    &retried.delivery_id,
                    &format!("question:recover:{}", retried.delivery_id),
                    false
                )
                .unwrap()
                .0,
            AnswerResult::Accepted
        );
        assert_eq!(
            store
                .decide_recovery("delivery", "question:recover:delivery", true)
                .unwrap()
                .0,
            AnswerResult::Replayed
        );
    }

    #[test]
    fn identical_attachment_answers_materialize_once_even_after_delivery() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let questions = vec![question("message", "file", &["One"])];
        store
            .register("turn", "delivery", questions.clone())
            .unwrap();
        store.complete("turn", &questions, true).unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let count = Arc::new(AtomicUsize::new(0));
        let mut workers = Vec::new();
        for _ in 0..2 {
            let path = dir.path().to_owned();
            let barrier = Arc::clone(&barrier);
            let count = Arc::clone(&count);
            workers.push(std::thread::spawn(move || {
                barrier.wait();
                Store::in_directory(&path)
                    .answer_with(
                        "delivery",
                        "question:message:file",
                        Some("same-image"),
                        |images| {
                            images.push(PathBuf::from("/saved/image.png"));
                            count.fetch_add(1, Ordering::SeqCst);
                            Ok("Attached image: /saved/image.png".to_owned())
                        },
                    )
                    .unwrap()
                    .0
            }));
        }
        barrier.wait();
        let results: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(
            results
                .iter()
                .filter(|result| **result == AnswerResult::Accepted)
                .count(),
            1
        );
        assert_eq!(
            results
                .iter()
                .filter(|result| **result == AnswerResult::Replayed)
                .count(),
            1
        );
        assert_eq!(count.load(Ordering::SeqCst), 1);
        store.finish_answered("delivery").unwrap().unwrap();
        let replay = store
            .answer_with(
                "delivery",
                "question:message:file",
                Some("same-image"),
                |_| panic!("a replay must not materialize the image again"),
            )
            .unwrap();
        assert_eq!(replay.0, AnswerResult::Replayed);
        assert_eq!(replay.1.images, [PathBuf::from("/saved/image.png")]);
        assert_eq!(
            replay.1.questions[0].answer.as_deref(),
            Some("Attached image: /saved/image.png")
        );
        let conflict = store
            .answer_with(
                "delivery",
                "question:message:file",
                Some("different-image"),
                |_| panic!("a competing answer must not materialize an image"),
            )
            .unwrap();
        assert_eq!(conflict.0, AnswerResult::Conflict);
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
    fn a_later_turn_keeps_an_earlier_answered_batch_until_its_delivery_is_claimed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_directory(dir.path());
        let first = vec![question("first", "database", &["Postgres", "SQLite"])];
        let second = vec![question("second", "tests", &["Yes", "No"])];
        store
            .register("turn-one", "delivery-one", first.clone())
            .unwrap();
        store.complete("turn-one", &first, true).unwrap();
        store
            .answer("delivery-one", "question:first:database", "SQLite")
            .unwrap();
        store
            .register("turn-two", "delivery-two", second.clone())
            .unwrap();
        store.complete("turn-two", &second, true).unwrap();

        let reopened = Store::in_directory(dir.path());
        let records = reopened.all().unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].delivery_id, "delivery-one");
        assert_eq!(records[0].questions[0].answer.as_deref(), Some("SQLite"));
        assert_eq!(records[1].delivery_id, "delivery-two");
        assert_eq!(records[1].questions[0].request, second[0].request);
        assert!(records[1].questions[0].answer.is_none());

        reopened.finish_answered("delivery-one").unwrap().unwrap();
        assert_eq!(
            reopened.delivery("delivery-one").unwrap().unwrap().phase,
            Phase::Finished
        );
        assert_eq!(
            reopened.delivery("delivery-two").unwrap().unwrap().phase,
            Phase::FollowUp
        );
        assert_eq!(
            reopened
                .answer("delivery-two", "question:second:tests", "Yes")
                .unwrap()
                .0,
            AnswerResult::Accepted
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
