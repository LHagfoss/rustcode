use super::*;

pub(super) enum Approval {
    Pending,
    Allowed,
    Declined,
    Unanswered,
    Cancelled,
}

pub(super) async fn ask_user(
    settings: &Settings,
    grant: &Grant,
    tool: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Approval {
    let key = if tool == super::super::START_SESSION {
        args[super::super::CLIENT_REQUEST_ID]
            .as_str()
            .map(str::to_owned)
    } else {
        None
    };
    ask_summary(settings, grant, tool, summarize(tool, args), key, cancel).await
}

struct Waiting(String);

impl Drop for Waiting {
    fn drop(&mut self) {
        withdraw(&self.0);
    }
}

async fn ask_summary(
    settings: &Settings,
    grant: &Grant,
    tool: &str,
    summary: String,
    request_key: Option<String>,
    cancel: &CancellationToken,
) -> Approval {
    let waiting = Waiting(format!("{:016x}", rand::random::<u64>()));
    let (sender, receiver) = oneshot::channel();
    {
        let mut queue = pending();
        if request_key.is_some()
            && queue
                .iter()
                .any(|item| item.client_id == grant.id && item.request_key == request_key)
        {
            return Approval::Pending;
        }
        queue.push(Pending {
            request_key,
            id: waiting.0.clone(),
            client_id: grant.id.clone(),
            client_name: grant.name.clone(),
            tool: tool.to_owned(),
            summary,
            asked_at: now(),
            answer: Some(sender),
        });
    }
    changed();
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Approval::Cancelled,
        answer = tokio::time::timeout(settings.approval_wait, receiver) => match answer {
            Ok(Ok(true)) => Approval::Allowed,
            Ok(Ok(false)) | Ok(Err(_)) => Approval::Declined,
            Err(_) => Approval::Unanswered,
        },
    }
}

struct Request {
    summary: String,
    resume: oneshot::Sender<()>,
}

tokio::task_local! {
    static START: (String, std::cell::RefCell<Option<oneshot::Sender<Request>>>);
}

pub(in crate::orchestration) async fn approve(caller: &str, login: &str, project: &str) -> bool {
    let (resume, wait) = oneshot::channel();
    let request = Request {
        summary: format!("Allow one thread in {project} to spend usage on {login}?"),
        resume,
    };
    if !START
        .try_with(|(owner, _)| owner == caller)
        .unwrap_or(false)
    {
        return false;
    }
    let Some(send) = START.with(|(_, slot)| slot.take()) else {
        return false;
    };
    send.send(request).is_ok() && wait.await.is_ok()
}

pub(super) async fn run(
    settings: &Settings,
    grant: &Grant,
    args: &Value,
    cancel: &CancellationToken,
    allowed: impl Fn() -> bool,
    call: impl Future<Output = CallAnswer>,
) -> CallAnswer {
    let (send, receive) = oneshot::channel::<Request>();
    let call = START.scope(
        (caller_of(&grant.id), std::cell::RefCell::new(Some(send))),
        call,
    );
    tokio::pin!(call);
    let request = tokio::select! {
        biased;
        result = &mut call => return result,
        request = receive => match request {
            Ok(request) => request,
            Err(_) => return call.await,
        },
    };
    if settings.needs_approver && !approver_connected() {
        return refusal(
            "Account approval is separate from connection access and ask=false. No RustCode app is connected to this machine to approve the login. No thread was started. Ask the user to connect an authorized RustCode desktop to this machine and open Needs you before requesting a retry with the same arguments and client_request_id.",
        );
    }
    let key = args[super::super::CLIENT_REQUEST_ID]
        .as_str()
        .map(str::to_owned);
    let result = ask_summary(
        settings,
        grant,
        super::super::START_SESSION,
        request.summary,
        key,
        cancel,
    )
    .await;
    let reason = match result {
        Approval::Allowed if cancel.is_cancelled() => "cancelled",
        Approval::Allowed if !allowed() => "denied because connection access changed",
        Approval::Allowed => {
            let _ = request.resume.send(());
            return call.await;
        }
        Approval::Declined => "declined in RustCode or revoked",
        Approval::Cancelled => "cancelled",
        Approval::Unanswered => "expired after waiting in RustCode → Needs you",
        Approval::Pending => {
            return refusal(
                "Account approval is already pending in RustCode → Needs you. Wait for the original start_thread call.",
            );
        }
    };
    refusal(format!(
        "Account approval {reason}. No thread was started. Do not retry unless the user asks."
    ))
}
