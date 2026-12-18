use super::*;
use crate::pull::requests::{PullError, gh, is_repository};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Build {
    pub(super) tag: String,
    pub(super) commit: String,
    assets: Vec<String>,
}

impl WatchStore {
    pub(super) fn arm_build(
        &self,
        args: &Value,
        session: &str,
        cwd: &Path,
        now: i64,
    ) -> Result<String, String> {
        let number = number_of(args)?.ok_or("release requires the merged PR number")?;
        let repo = args["repo"]
            .as_str()
            .filter(|r| is_repository(r) && r.trim() == *r)
            .ok_or("release requires owner/name")?;
        let build: Build = serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
        if !build.tag.starts_with('v')
            || build.tag.len() > 100
            || !build.tag[1..]
                .split(['.', '-'])
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric()))
            || build.commit.len() != 40
            || !build.commit.bytes().all(|b| b.is_ascii_hexdigit())
            || build.assets.is_empty()
            || build.assets.len() > 32
            || build.assets.iter().any(|a| {
                a.is_empty()
                    || a.len() > 128
                    || !a
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            })
        {
            return Err("invalid release tag, commit or asset names".into());
        }
        self.update(|watches| {
            let previous = watches.iter().position(|w| {
                w.link
                    && w.session_id == session
                    && w.number == number
                    && watch_merge_repo(w).is_some_and(|r| r.eq_ignore_ascii_case(repo))
            });
            if let Some(i) = previous {
                let old = &watches[i];
                if old.release.as_ref() == Some(&build) {
                    return Ok(describe(old, &[]));
                }
                if old.release.is_some()
                    || old
                        .pending()
                        .iter()
                        .any(|e| e.kind != "closed" || e.message != "Merged")
                {
                    return Err("check link status and unlink the existing watch first".to_owned());
                }
            }
            let mut watch = Self::new_link(watches, session, cwd, repo.to_owned(), number, now)?;
            watch.title = format!("Release {}", build.tag);
            watch.url = format!("https://github.com/{repo}/pull/{number}");
            watch.release = Some(build);
            let result = describe(&watch, &[]);
            match previous {
                Some(i) => watches[i] = watch,
                None => watches.push(watch),
            }
            Ok(result)
        })
        .map_err(|e| e.to_string())?
        .map(|v| v.to_string())
    }
}

impl Build {
    fn completed(&self, runs: Vec<Value>) -> Option<Value> {
        runs.into_iter()
            .find(|r| r["headBranch"] == self.tag)
            .filter(|r| r["status"] == "completed")
    }

    pub(super) async fn read(&self, repo: &str, cwd: &Path) -> Result<Value, PullError> {
        let bytes = gh(
            cwd,
            &[
                "run",
                "list",
                "--repo",
                repo,
                "--workflow",
                "build.yml",
                "--commit",
                &self.commit,
                "--event",
                "push",
                "--json",
                "databaseId,headBranch,status,conclusion",
            ],
            None,
        )
        .await?;
        let runs: Vec<Value> = serde_json::from_slice(&bytes).map_err(|e| PullError {
            code: "failed",
            message: e.to_string(),
        })?;
        let Some(mut run) = self.completed(runs) else {
            return Ok(Value::Null);
        };
        if let Ok(bytes) = gh(
            cwd,
            &[
                "release", "view", &self.tag, "--repo", repo, "--json", "assets",
            ],
            None,
        )
        .await
            && let Ok(release) = serde_json::from_slice::<Value>(&bytes)
        {
            run["assets"] = release["assets"].clone();
        }
        Ok(run)
    }
}

impl Watch {
    pub(super) fn apply_build(&mut self, run: &Value, now: i64) -> Vec<WatchEvent> {
        let Some(build) = &self.release else {
            return vec![];
        };
        self.checked_at = Some(now);
        self.failures = 0;
        self.last_error = None;
        self.next_check_at = now + 60;
        let tag = &build.tag;
        let message = if let Some(id) = run["databaseId"].as_u64() {
            let result = run["conclusion"].as_str().unwrap_or("unknown");
            let assets = match run["assets"].as_array() {
                Some(list) => {
                    let missing: Vec<_> = build
                        .assets
                        .iter()
                        .filter(|name| {
                            !list
                                .iter()
                                .any(|a| a["name"].as_str() == Some(name.as_str()))
                        })
                        .cloned()
                        .collect();
                    if missing.is_empty() {
                        format!("all {} expected assets listed", build.assets.len())
                    } else {
                        format!("incomplete release, missing {}", missing.join(", "))
                    }
                }
                None => "release assets unverified".to_owned(),
            };
            format!(
                "Release {tag} build {result} https://github.com/{}/actions/runs/{id}, {assets}.",
                self.repo
            )
        } else if now - self.created_at >= 7200 {
            format!("Release {tag} build still unconfirmed after two hours.")
        } else {
            return vec![];
        };
        self.stop("release follow-up");
        let follow_up = "Only after build success verify publication, packages and upgrade. Report any gaps and finish the requested summary with elapsed, active and waiting time, usage and measurable retry waste.";
        vec![self.push_event("release".into(), format!("{message} {follow_up}"), now)]
    }
}

#[test]
fn release_wakes_once_after_restart_even_when_only_some_assets_published() {
    let dir = tempfile::tempdir().unwrap();
    let store = WatchStore::new(dir.path());
    let args = json!({"action":"release","repo":"o/r","number":7,"commit":"a".repeat(40),"tag":"v1.71.8","assets":["mac","linux"]});
    let now = chrono::Utc::now().timestamp();
    let stale = store
        .link(
            "s",
            dir.path(),
            "o/r",
            7,
            &json!({"state":"OPEN","url":"https://github.com/o/r/pull/7","headRefOid":"a"}),
            now,
        )
        .unwrap();
    store.arm_build(&args, "s", dir.path(), now).unwrap();
    assert!(!store.put(&stale).unwrap());
    let store = WatchStore::new(dir.path());
    let mut watch = store.links("s").pop().unwrap();
    let build = watch.release.clone().unwrap();
    let main = json!({"headBranch":"main","status":"completed","conclusion":"skipped"});
    let pending = json!({"headBranch":"v1.71.8","status":"in_progress"});
    assert!(build.completed(vec![main.clone(), pending]).is_none());
    assert!(watch.apply_build(&Value::Null, now).is_empty());
    let failed = json!({"headBranch":"v1.71.8","status":"completed","conclusion":"failure","databaseId":49579419753_u64,"assets":[{"name":"mac"}]});
    let run = build.completed(vec![main, failed]).unwrap();
    watch.apply_build(&run, now + 60);
    assert!(!watch.is_watching());
    assert!(store.put(&watch).unwrap());
    store.arm_build(&args, "s", dir.path(), now + 61).unwrap();
    let (_, events) = store.take("s", 7).unwrap().unwrap();
    assert_eq!(events.len(), 1);
    for text in ["failure", "missing linux", "usage", "49579419753"] {
        assert!(events[0].message.contains(text));
    }
    assert!(store.take("s", 7).unwrap().unwrap().1.is_empty());
}

#[test]
fn release_reports_success_cancellation_and_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let store = WatchStore::new(dir.path());
    let args = json!({"repo":"o/r","number":7,"commit":"a".repeat(40),"tag":"v1.2.3-beta.1","assets":["mac"]});
    store.arm_build(&args, "s", dir.path(), 100).unwrap();
    let watch = store.links("s").pop().unwrap();
    for (run, text) in [
        (
            json!({"databaseId":42,"conclusion":"success","assets":[{"name":"mac"}]}),
            "all 1 expected assets",
        ),
        (
            json!({"databaseId":42,"conclusion":"cancelled"}),
            "cancelled",
        ),
        (Value::Null, "unconfirmed"),
    ] {
        let events = watch.clone().apply_build(&run, 7300);
        assert!(events[0].message.contains(text));
    }
}
