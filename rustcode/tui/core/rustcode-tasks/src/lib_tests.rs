use super::*;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::TryRecvError;
use std::time::Duration;

#[derive(Default)]
struct FakeTerminator {
    calls: Mutex<Vec<u32>>,
    result: AtomicBool,
}

impl FakeTerminator {
    fn succeeding() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            result: AtomicBool::new(true),
        })
    }

    fn failing() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            result: AtomicBool::new(false),
        })
    }

    fn called_pids(&self) -> Vec<u32> {
        self.calls.lock().unwrap().clone()
    }
}

impl ProcessTerminator for FakeTerminator {
    fn terminate(&self, pid: u32) -> bool {
        self.calls.lock().unwrap().push(pid);
        self.result.load(Ordering::Acquire)
    }
}

#[test]
fn start_barrier_orders_fast_terminal_event_after_release() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let events = manager.subscribe();
    let barrier = TaskStartBarrier::new();
    manager
        .spawn_with_id_and_start_barrier(
            "barrier-fast",
            TaskSpec::new("session", test_request("printf done")),
            barrier.clone(),
        )
        .unwrap();

    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { .. }));
    std::thread::sleep(Duration::from_millis(20));
    assert!(matches!(events.try_recv(), Err(TryRecvError::Empty)));

    barrier.release();
    assert!(matches!(events.recv().unwrap(), TaskEvent::Finished { .. }));
}

#[test]
fn discarded_start_barrier_drops_the_terminal_event_and_ignores_release() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let events = manager.subscribe();
    let barrier = TaskStartBarrier::new();
    manager
        .spawn_with_id_and_start_barrier(
            "barrier-discarded",
            TaskSpec::new("session", test_request("printf done")),
            barrier.clone(),
        )
        .unwrap();
    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { .. }));
    let deadline = Instant::now() + Duration::from_secs(5);
    while manager.completion("session", "barrier-discarded").is_none() {
        assert!(Instant::now() < deadline, "task never finished");
        std::thread::sleep(Duration::from_millis(5));
    }

    assert!(barrier.discard());
    barrier.release();
    assert!(!barrier.discard(), "a settled barrier cannot be discarded");
    assert!(matches!(
        events.recv_timeout(Duration::from_millis(200)),
        Err(mpsc::RecvTimeoutError::Timeout)
    ));

    assert!(
        manager
            .take_completion("other", "barrier-discarded")
            .is_none()
    );
    let taken = manager
        .take_completion("session", "barrier-discarded")
        .expect("completion is retained until taken");
    assert_eq!(taken.id.as_str(), "barrier-discarded");
    assert!(manager.completion("session", "barrier-discarded").is_none());
}

#[test]
fn released_start_barrier_cannot_be_discarded() {
    let barrier = TaskStartBarrier::new();
    barrier.release();
    assert!(!barrier.discard());
    assert!(barrier.wait());
}

#[test]
fn completion_is_retained_with_full_log_and_session_scoped_reason() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let log_dir = std::env::temp_dir().join(format!(
        "rustcode-task-log-{}-{}",
        std::process::id(),
        manager.inner.next_id.load(Ordering::Relaxed)
    ));
    let log_path = log_dir.join("task.log");
    let command = if cfg!(target_os = "windows") {
        "echo captured-output"
    } else {
        "printf captured-output"
    };
    let handle = manager
        .spawn_with_id(
            "captured-task",
            TaskSpec::new("owner", test_request(command))
                .with_notification(false)
                .with_output_log(log_path.clone()),
        )
        .unwrap();
    let events = manager.subscribe_session("owner");
    while let Ok(event) = events.recv_timeout(Duration::from_secs(5)) {
        if event.task_id() == handle.id() && event.is_terminal() {
            break;
        }
    }

    let completion = manager.completion("owner", handle.id()).unwrap();
    assert!(!completion.notify_on_complete);
    assert!(matches!(
        completion.reason,
        TaskTerminalReason::Exited {
            success: true,
            code: Some(0)
        }
    ));
    assert!(completion.ended_at >= completion.started_at);
    assert!(manager.completion("other-session", handle.id()).is_none());
    let saved_log = std::fs::read_to_string(&log_path).unwrap();
    assert!(saved_log.contains("captured-output"));
    assert!(
        manager
            .spawn_with_id(
                "captured-task",
                TaskSpec::new("owner", test_request(command)).with_output_log(log_path.clone()),
            )
            .is_err()
    );
    assert_eq!(std::fs::read_to_string(&log_path).unwrap(), saved_log);
    let _ = std::fs::remove_dir_all(log_dir);
}

#[test]
fn terminal_reason_distinguishes_cancellation_and_spawn_failure() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let cancelled = manager.register_for_test("owner", "sleep 1");
    manager.mark_started_for_test(&cancelled, 42);
    assert_eq!(manager.cancel(&cancelled), CancelResult::Cancelled);
    assert_eq!(
        manager.completion("owner", &cancelled).unwrap().reason,
        TaskTerminalReason::Cancelled
    );

    let failed = manager.register_for_test("owner", "missing executable");
    manager.finish_for_test(
        &failed,
        Err("failed to spawn process: executable not found".to_owned()),
    );
    assert!(matches!(
        manager.completion("owner", &failed).unwrap().reason,
        TaskTerminalReason::SpawnFailed(_)
    ));
}

#[cfg(unix)]
#[test]
fn full_log_spools_output_beyond_the_bounded_model_capture() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let temp = std::env::temp_dir().join(format!("rustcode-full-task-log-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&temp);
    let path = temp.join("task.log");
    let events = manager.subscribe_session("owner");
    let handle = manager
        .spawn_with_id(
            "large-output-task",
            TaskSpec::new(
                "owner",
                test_request("head -c 200000 /dev/zero | tr '\\000' x"),
            )
            .with_output_log(path.clone()),
        )
        .unwrap();
    loop {
        let event = events.recv_timeout(Duration::from_secs(10)).unwrap();
        if event.task_id() == handle.id() && event.is_terminal() {
            break;
        }
    }
    let completion = manager.completion("owner", &handle.id()).unwrap();
    let output = completion.output.unwrap();
    assert!(output.stdout.is_truncated());
    assert!(std::fs::metadata(&path).unwrap().len() >= 200_000);
    assert!(completion.log_error.is_none());
    let _ = std::fs::remove_dir_all(temp);
}

#[test]
fn waiting_for_start_does_not_change_completion_event_semantics() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let events = manager.subscribe();
    let task = manager
        .spawn_with_id(
            "start-wait-completion",
            TaskSpec::new("session", test_request("printf done")),
        )
        .unwrap();

    manager.wait_until_started(task.id(), Duration::from_secs(2));
    assert!(matches!(
        events.recv().unwrap(),
        TaskEvent::Started { id, .. } if id == *task.id()
    ));
    assert!(matches!(
        events.recv().unwrap(),
        TaskEvent::Finished { id, output: Ok(_), .. } if id == *task.id()
    ));
    assert!(manager.list("session").is_empty());
}

#[test]
fn subscription_recv_timeout_waits_for_late_terminal_event() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let events = manager.subscribe();
    manager
        .spawn_with_id(
            "recv-timeout-task",
            TaskSpec::new("session", test_request("printf done")),
        )
        .unwrap();

    assert!(matches!(
        events.recv_timeout(Duration::from_secs(5)).unwrap(),
        TaskEvent::Started { .. }
    ));
    assert!(matches!(
        events.recv_timeout(Duration::from_secs(5)).unwrap(),
        TaskEvent::Finished { .. }
    ));
}

#[test]
fn subscription_recv_timeout_expires_without_events() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let events = manager.subscribe();
    assert!(matches!(
        events.recv_timeout(Duration::from_millis(50)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
    ));
}

#[test]
fn cancellation_terminal_event_also_waits_for_start_barrier() {
    let manager = TaskManager::new(FakeTerminator::succeeding());
    let events = manager.subscribe();
    let barrier = TaskStartBarrier::new();
    let handle = manager
        .spawn_with_id_and_start_barrier(
            "barrier-cancel",
            TaskSpec::new("session", test_request("sleep 5")),
            barrier.clone(),
        )
        .unwrap();

    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { .. }));
    assert_eq!(manager.cancel(handle.id()), CancelResult::Cancelled);
    assert!(matches!(events.try_recv(), Err(TryRecvError::Empty)));

    barrier.release();
    assert!(matches!(
        events.recv().unwrap(),
        TaskEvent::Cancelled { .. }
    ));
}

struct BlockingTerminator {
    entered: Arc<std::sync::Barrier>,
    release: Arc<std::sync::Barrier>,
    result: bool,
}

impl ProcessTerminator for BlockingTerminator {
    fn terminate(&self, _pid: u32) -> bool {
        self.entered.wait();
        self.release.wait();
        self.result
    }
}

fn manager(terminator: Arc<FakeTerminator>) -> TaskManager {
    TaskManager::new(terminator)
}

fn successful_output() -> CommandOutput {
    CommandOutput {
        success: true,
        exit_code: Some(0),
        signal: None,
        downstream_consumer_terminated: false,
        stdout: Default::default(),
        stderr: Default::default(),
    }
}

#[test]
fn typed_ids_are_displayable_without_stringly_state_api() {
    let task = TaskId::from("task-7");
    let session = SessionId::from("session-a");
    assert_eq!(task.as_str(), "task-7");
    assert_eq!(session.as_ref(), "session-a");
    assert_eq!(task.to_string(), "task-7");
    assert_eq!(session.to_string(), "session-a");
}

#[test]
fn session_subscriptions_receive_only_their_scope() {
    let terminator = FakeTerminator::succeeding();
    let manager = manager(terminator);
    let session_a = manager.subscribe_session("a");
    let all = manager.subscribe();
    let first = manager.register_for_test("a", "one");
    let second = manager.register_for_test("b", "two");
    manager.mark_started_for_test(&first, 101);
    manager.mark_started_for_test(&second, 102);
    assert_eq!(session_a.recv().unwrap().task_id(), &first);
    assert_eq!(session_a.try_recv(), Err(TryRecvError::Empty));
    assert_eq!(all.recv().unwrap().task_id(), &first);
    assert_eq!(all.recv().unwrap().task_id(), &second);
}

#[test]
fn dropped_subscribers_are_pruned_on_the_next_event() {
    let manager = manager(FakeTerminator::succeeding());
    let subscription = manager.subscribe();
    assert_eq!(manager.subscriber_count_for_test(), 1);
    drop(subscription);
    let id = manager.register_for_test("a", "one");
    manager.mark_started_for_test(&id, 101);
    assert_eq!(manager.subscriber_count_for_test(), 0);
}

#[test]
fn slow_subscribers_are_dropped_when_their_bounded_queue_is_full() {
    let manager = manager(FakeTerminator::succeeding());
    let _subscription = manager.subscribe();
    for index in 0..=SUBSCRIBER_BUFFER_CAPACITY {
        let id = manager.register_for_test("a", &format!("command-{index}"));
        manager.mark_started_for_test(&id, index as u32 + 100);
    }
    assert_eq!(manager.subscriber_count_for_test(), 0);
}

#[test]
fn list_and_running_status_are_session_scoped() {
    let manager = manager(FakeTerminator::succeeding());
    let a = manager.register_for_test("a", "one");
    let _b = manager.register_for_test("b", "two");
    assert_eq!(manager.list("a").len(), 1);
    assert_eq!(manager.list("a")[0].id, a);
    assert!(manager.has_running("a"));
    assert!(!manager.has_running("missing"));
}

#[test]
fn cancellation_before_pid_is_applied_when_child_starts() {
    let terminator = FakeTerminator::succeeding();
    let manager = manager(terminator.clone());
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "sleep");
    assert_eq!(manager.cancel(&id), CancelResult::Requested);
    assert_eq!(manager.list("a")[0].state, TaskState::CancelRequested);
    manager.mark_started_for_test(&id, 42);
    assert_eq!(terminator.called_pids(), vec![42]);
    assert!(
        matches!(events.recv().unwrap(), TaskEvent::Cancelled { id: event_id, .. } if event_id == id)
    );
    assert!(manager.list("a").is_empty());
    assert_eq!(manager.cancel(&id), CancelResult::AlreadyFinished);
}

#[test]
fn cancellation_after_pid_commits_before_runner_finishes() {
    let terminator = FakeTerminator::succeeding();
    let manager = manager(terminator.clone());
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "sleep");
    manager.mark_started_for_test(&id, 43);
    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { .. }));
    assert_eq!(manager.cancel(&id), CancelResult::Cancelled);
    assert!(
        matches!(events.recv().unwrap(), TaskEvent::Cancelled { id: event_id, .. } if event_id == id)
    );
    manager.finish_for_test(&id, Ok(successful_output()));
    assert_eq!(terminator.called_pids(), vec![43]);
    assert_eq!(manager.cancel(&id), CancelResult::AlreadyFinished);
}

#[test]
fn cancel_in_session_rejects_other_session_without_terminating() {
    let terminator = FakeTerminator::succeeding();
    let manager = manager(terminator.clone());
    let id = manager.register_for_test("owner", "sleep");
    manager.mark_started_for_test(&id, 45);
    let events = manager.subscribe();
    assert_eq!(
        manager.cancel_in_session("other", &id),
        CancelResult::NotFound
    );
    assert!(manager.list("owner")[0].state == TaskState::Running { pid: 45 });
    assert!(terminator.called_pids().is_empty());
    assert_eq!(events.try_recv(), Err(TryRecvError::Empty));
    assert_eq!(
        manager.cancel_in_session("owner", &id),
        CancelResult::Cancelled
    );
}

#[test]
fn cancellation_does_not_hold_state_lock_during_termination() {
    let entered = Arc::new(std::sync::Barrier::new(2));
    let release = Arc::new(std::sync::Barrier::new(2));
    let terminator = Arc::new(BlockingTerminator {
        entered: entered.clone(),
        release: release.clone(),
        result: true,
    });
    let manager = TaskManager::new(terminator);
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "sleep");
    manager.mark_started_for_test(&id, 46);
    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { .. }));

    let cancelling = {
        let manager = manager.clone();
        let id = id.clone();
        std::thread::spawn(move || manager.cancel(&id))
    };
    entered.wait();
    assert_eq!(
        manager.list("a")[0].state,
        TaskState::Terminating { pid: 46 }
    );
    release.wait();
    assert_eq!(cancelling.join().unwrap(), CancelResult::Cancelled);
    assert!(matches!(
        events.recv().unwrap(),
        TaskEvent::Cancelled { .. }
    ));
}

#[test]
fn cancel_before_pid_does_not_hold_state_lock_during_termination() {
    let entered = Arc::new(std::sync::Barrier::new(2));
    let release = Arc::new(std::sync::Barrier::new(2));
    let terminator = Arc::new(BlockingTerminator {
        entered: entered.clone(),
        release: release.clone(),
        result: true,
    });
    let manager = TaskManager::new(terminator);
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "sleep");
    assert_eq!(manager.cancel(&id), CancelResult::Requested);

    let starting = {
        let manager = manager.clone();
        let id = id.clone();
        std::thread::spawn(move || manager.mark_started_for_test(&id, 48))
    };
    entered.wait();
    assert_eq!(
        manager.list("a")[0].state,
        TaskState::Terminating { pid: 48 }
    );
    release.wait();
    starting.join().unwrap();
    assert!(matches!(
        events.recv().unwrap(),
        TaskEvent::Cancelled { .. }
    ));
}

#[test]
fn completion_waits_for_termination_and_still_emits_once() {
    let entered = Arc::new(std::sync::Barrier::new(2));
    let release = Arc::new(std::sync::Barrier::new(2));
    let terminator = Arc::new(BlockingTerminator {
        entered: entered.clone(),
        release: release.clone(),
        result: false,
    });
    let manager = TaskManager::new(terminator);
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "sleep");
    manager.mark_started_for_test(&id, 47);
    let _ = events.recv();

    let cancelling = {
        let manager = manager.clone();
        let id = id.clone();
        std::thread::spawn(move || manager.cancel(&id))
    };
    entered.wait();
    manager.finish_for_test(&id, Ok(successful_output()));
    assert_eq!(
        manager.list("a")[0].state,
        TaskState::Terminating { pid: 47 }
    );
    release.wait();
    assert_eq!(cancelling.join().unwrap(), CancelResult::Failed);
    assert!(matches!(events.recv().unwrap(), TaskEvent::Finished { .. }));
    assert_eq!(events.try_recv(), Err(TryRecvError::Empty));
}

#[test]
fn failed_termination_restores_running_and_preserves_finish() {
    let terminator = FakeTerminator::failing();
    let manager = manager(terminator.clone());
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "sleep");
    manager.mark_started_for_test(&id, 44);
    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { .. }));
    assert_eq!(manager.cancel(&id), CancelResult::Failed);
    assert_eq!(manager.list("a")[0].state, TaskState::Running { pid: 44 });
    manager.finish_for_test(&id, Ok(successful_output()));
    assert!(
        matches!(events.recv().unwrap(), TaskEvent::Finished { id: event_id, .. } if event_id == id)
    );
    assert_eq!(terminator.called_pids(), vec![44]);
}

#[test]
fn finish_is_idempotent_and_has_exactly_one_terminal_event() {
    let manager = manager(FakeTerminator::succeeding());
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "true");
    manager.finish_for_test(&id, Ok(successful_output()));
    manager.finish_for_test(&id, Ok(successful_output()));
    assert!(matches!(events.recv().unwrap(), TaskEvent::Finished { .. }));
    assert_eq!(events.try_recv(), Err(TryRecvError::Empty));
    assert_eq!(manager.cancel(&id), CancelResult::AlreadyFinished);
}

#[test]
fn quiescent_check_waits_for_terminal_publication() {
    let manager = manager(FakeTerminator::succeeding());
    let events = manager.subscribe_session("a");
    let id = manager.register_for_test("a", "true");

    let publication = manager
        .inner
        .publication
        .lock()
        .expect("task publication mutex poisoned");
    let finishing = {
        let manager = manager.clone();
        let id = id.clone();
        std::thread::spawn(move || manager.finish_for_test(&id, Ok(successful_output())))
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    while std::time::Instant::now() < deadline {
        if manager.list("a").is_empty() {
            break;
        }
        std::thread::yield_now();
    }
    assert!(manager.list("a").is_empty());
    assert_eq!(events.try_recv(), Err(TryRecvError::Empty));

    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (result_tx, result_rx) = std::sync::mpsc::channel();
    let checking = {
        let manager = manager.clone();
        std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            result_tx.send(manager.has_running("a")).unwrap();
        })
    };
    started_rx.recv().unwrap();
    assert_eq!(result_rx.try_recv(), Err(TryRecvError::Empty));
    drop(publication);

    assert!(!result_rx.recv().unwrap());
    checking.join().unwrap();
    finishing.join().unwrap();
    assert!(
        matches!(events.recv().unwrap(), TaskEvent::Finished { id: event_id, .. } if event_id == id)
    );
}

#[test]
fn terminal_tombstones_are_bounded() {
    let manager = manager(FakeTerminator::succeeding());
    let mut ids = Vec::with_capacity(TERMINAL_ID_CAPACITY + 1);
    for index in 0..=TERMINAL_ID_CAPACITY {
        let id = manager.register_for_test("a", &format!("command-{index}"));
        manager.finish_for_test(&id, Ok(successful_output()));
        ids.push(id);
    }
    assert_eq!(manager.cancel(&ids[0]), CancelResult::NotFound);
    assert_eq!(
        manager.cancel(&ids[TERMINAL_ID_CAPACITY]),
        CancelResult::AlreadyFinished
    );
}

#[test]
fn multiple_subscribers_each_receive_the_same_terminal_event() {
    let manager = manager(FakeTerminator::succeeding());
    let first = manager.subscribe();
    let second = manager.subscribe();
    let id = manager.register_for_test("a", "true");
    manager.finish_for_test(&id, Ok(successful_output()));
    assert_eq!(first.recv().unwrap().task_id(), &id);
    assert_eq!(second.recv().unwrap().task_id(), &id);
}

#[test]
fn cancelling_a_session_does_not_touch_other_sessions() {
    let terminator = FakeTerminator::succeeding();
    let manager = manager(terminator.clone());
    let events = manager.subscribe();
    let a = manager.register_for_test("a", "one");
    let b = manager.register_for_test("b", "two");
    manager.mark_started_for_test(&a, 51);
    manager.mark_started_for_test(&b, 52);
    let _ = events.recv();
    let _ = events.recv();
    let summary = manager.cancel_session("a");
    assert_eq!(summary.cancelled, 1);
    assert_eq!(summary.failed, 0);
    assert!(manager.list("a").is_empty());
    assert_eq!(manager.list("b").len(), 1);
    assert_eq!(terminator.called_pids(), vec![51]);
    assert!(matches!(events.recv().unwrap(), TaskEvent::Cancelled { id, .. } if id == a));
    manager.finish_for_test(&b, Ok(successful_output()));
    assert!(matches!(events.recv().unwrap(), TaskEvent::Finished { id, .. } if id == b));
}

#[test]
fn spawn_executes_command_and_publishes_started_then_finished() {
    let manager = manager(FakeTerminator::succeeding());
    let events = manager.subscribe();
    let request = test_request(if cfg!(target_os = "windows") {
        "echo ok"
    } else {
        "printf ok"
    });
    let handle = manager
        .spawn(TaskSpec::new("a", request).with_call_id("call-1"))
        .unwrap();
    let started = events.recv().unwrap();
    assert!(
        matches!(started, TaskEvent::Started { ref id, ref call_id, .. } if id == handle.id() && call_id.as_deref() == Some("call-1"))
    );
    let finished = events.recv().unwrap();
    assert!(
        matches!(finished, TaskEvent::Finished { ref id, ref call_id, output: Ok(ref output), .. } if id == handle.id() && call_id.as_deref() == Some("call-1") && output.success)
    );
    assert!(manager.list("a").is_empty());
}

#[test]
fn cancelled_task_suppresses_late_runner_completion() {
    let terminator = FakeTerminator::succeeding();
    let manager = manager(terminator);
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "long");
    manager.mark_started_for_test(&id, 61);
    let _ = events.recv();
    assert_eq!(manager.cancel(&id), CancelResult::Cancelled);
    manager.finish_for_test(&id, Err("late failure".to_owned()));
    assert!(matches!(
        events.recv().unwrap(),
        TaskEvent::Cancelled { .. }
    ));
    assert_eq!(events.try_recv(), Err(TryRecvError::Empty));
}

#[test]
fn cancellation_requested_twice_is_not_a_second_transition() {
    let manager = manager(FakeTerminator::succeeding());
    let id = manager.register_for_test("a", "long");
    assert_eq!(manager.cancel(&id), CancelResult::Requested);
    assert_eq!(manager.cancel(&id), CancelResult::Requested);
    assert_eq!(manager.list("a")[0].state, TaskState::CancelRequested);
}

#[test]
fn cancel_session_reports_pre_pid_requests_separately() {
    let manager = manager(FakeTerminator::succeeding());
    let _id = manager.register_for_test("a", "long");
    let summary = manager.cancel_session("a");
    assert_eq!(summary.requested, 1);
    assert_eq!(summary.cancelled, 0);
    assert_eq!(summary.failed, 0);
}

#[test]
fn event_helpers_identify_scope_and_terminal_state() {
    let id = TaskId::from("id");
    let session = SessionId::from("session");
    let event = TaskEvent::Cancelled {
        id: id.clone(),
        session_id: session.clone(),
        call_id: None,
        command: String::new(),
        notify_on_complete: true,
    };
    assert_eq!(event.task_id(), &id);
    assert_eq!(event.session_id(), &session);
    assert!(event.is_terminal());
}

#[test]
fn task_spec_copies_original_command_for_display() {
    let request = test_request("printf hello");
    let spec = TaskSpec::new("a", request);
    assert_eq!(spec.command, "printf hello");
    assert!(spec.request.process_group);
}

#[test]
fn cancelled_before_pid_with_failed_termination_can_finish_normally() {
    let terminator = FakeTerminator::failing();
    let manager = manager(terminator);
    let events = manager.subscribe();
    let id = manager.register_for_test("a", "long");
    assert_eq!(manager.cancel(&id), CancelResult::Requested);
    manager.mark_started_for_test(&id, 71);
    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { .. }));
    assert_eq!(manager.list("a")[0].state, TaskState::Running { pid: 71 });
    manager.finish_for_test(&id, Ok(successful_output()));
    assert!(matches!(events.recv().unwrap(), TaskEvent::Finished { .. }));
}

#[test]
fn subscribe_session_accepts_typed_session_id() {
    let manager = manager(FakeTerminator::succeeding());
    let _subscription = manager.subscribe_session(SessionId::new("typed"));
    assert_eq!(manager.subscriber_count_for_test(), 1);
}

#[test]
fn task_ids_are_unique() {
    let manager = manager(FakeTerminator::succeeding());
    let first = manager.register_for_test("a", "one");
    let second = manager.register_for_test("a", "two");
    assert_ne!(first, second);
}

#[test]
fn terminal_events_are_scoped_even_when_all_subscriber_is_present() {
    let manager = manager(FakeTerminator::succeeding());
    let session = manager.subscribe_session("a");
    let other = manager.subscribe_session("b");
    let id = manager.register_for_test("a", "one");
    manager.finish_for_test(&id, Ok(successful_output()));
    assert!(matches!(
        session.recv().unwrap(),
        TaskEvent::Finished { .. }
    ));
    assert_eq!(other.try_recv(), Err(TryRecvError::Empty));
}

#[test]
fn a_subscription_remains_usable_after_unrelated_event() {
    let manager = manager(FakeTerminator::succeeding());
    let session = manager.subscribe_session("a");
    let first = manager.register_for_test("b", "other");
    manager.finish_for_test(&first, Ok(successful_output()));
    assert_eq!(session.try_recv(), Err(TryRecvError::Empty));
    let second = manager.register_for_test("a", "wanted");
    manager.finish_for_test(&second, Ok(successful_output()));
    assert!(matches!(session.recv().unwrap(), TaskEvent::Finished { id, .. } if id == second));
}

#[test]
fn spawn_failure_is_reported_as_a_terminal_finish() {
    let manager = manager(FakeTerminator::succeeding());
    let events = manager.subscribe();
    let request = test_request("exit 7");
    let handle = manager.spawn(TaskSpec::new("a", request)).unwrap();
    assert!(matches!(events.recv().unwrap(), TaskEvent::Started { id, .. } if id == *handle.id()));
    match events.recv().unwrap() {
        TaskEvent::Finished {
            id,
            output: Ok(output),
            ..
        } => {
            assert_eq!(id, *handle.id());
            assert!(!output.success);
        }
        other => panic!("unexpected event: {other:?}"),
    }
}

#[test]
fn snapshots_retain_creation_time_and_state() {
    let manager = manager(FakeTerminator::succeeding());
    let id = manager.register_for_test("a", "one");
    let snapshot = manager.list("a").pop().unwrap();
    assert_eq!(snapshot.id, id);
    assert_eq!(snapshot.state, TaskState::Starting);
    assert!(snapshot.started_at.elapsed() < Duration::from_secs(1));
}
