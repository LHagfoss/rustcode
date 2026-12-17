use super::*;

#[tokio::test(start_paused = true)]
async fn external_login_consent_resumes_only_the_waiting_start_once() {
    let fixture = Fixture::new();
    let (mut grant, _) = fixture.grant(Scope::Admin, false);
    grant.name = "External login test".into();
    let caller = caller_of(&grant.id);
    let args = json!({"prompt": "private text", "client_request_id": "private key"});
    let ran = AtomicUsize::new(0);
    let cancel = CancellationToken::new();
    let attempt = |valid: bool| {
        approval::run(
            &fixture.settings,
            &grant,
            &args,
            &cancel,
            move || valid,
            async {
                assert!(
                    approval::approve(&caller, "the default sign-in on codex", "/work/app").await
                );
                ran.fetch_add(1, Ordering::SeqCst);
                CallAnswer {
                    success: true,
                    content: "started".into(),
                }
            },
        )
    };
    for (allow, valid, expected) in [
        (false, true, "declined"),
        (true, false, "access changed"),
        (true, true, "started"),
    ] {
        let start = attempt(valid);
        tokio::pin!(start);
        assert!(futures_util::poll!(&mut start).is_pending());
        let card = pending_view()
            .into_iter()
            .find(|item| item["clientId"] == grant.id)
            .unwrap();
        assert_eq!(card["tool"], "start_thread");
        assert!(
            card["summary"]
                .as_str()
                .unwrap()
                .contains("default sign-in on codex")
        );
        assert!(!card.to_string().contains("private"));
        assert!(attempt(valid).await.content.contains("pending"));
        assert_eq!(ran.load(Ordering::SeqCst), 0);
        let id = card["id"].as_str().unwrap();
        assert!(answer_pending(id, allow));
        assert!(!answer_pending(id, true));
        let result = start.await;
        assert_eq!(result.success, allow && valid);
        assert!(result.content.contains(expected));
        assert!(!pending_view().iter().any(|item| item["id"] == id));
    }
    assert!(attempt(true).await.content.contains("expired"));
    cancel.cancel();
    assert!(attempt(true).await.content.contains("cancelled"));
    assert_eq!(ran.load(Ordering::SeqCst), 1);
    assert!(
        !pending_view()
            .iter()
            .any(|item| item["clientId"] == grant.id)
    );
}
