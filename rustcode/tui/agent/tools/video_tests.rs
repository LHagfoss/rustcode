use super::*;
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
#[cfg(windows)]
use std::os::windows::process::ExitStatusExt;

fn exit_status(code: i32) -> ExitStatus {
    #[cfg(unix)]
    {
        ExitStatus::from_raw(code << 8)
    }
    #[cfg(windows)]
    {
        ExitStatus::from_raw(code as u32)
    }
}

struct ProbeRunner;

impl ProcessRunner for ProbeRunner {
    fn run(
        &self,
        _program: &Path,
        args: &[OsString],
        _cancel: Option<&CancellationToken>,
    ) -> Result<ProcessOutput, VideoError> {
        let path = args.last().unwrap().to_string_lossy();
        let stdout = if path.ends_with("music.wav") {
            r#"{"streams":[{"codec_type":"video"}],"format":{"duration":"1"}}"#
        } else {
            r#"{"streams":[{"codec_type":"video"},{"codec_type":"audio"}],"format":{"duration":"1"}}"#
        };
        Ok(ProcessOutput {
            status: exit_status(0),
            stdout: stdout.into(),
            stderr: String::new(),
        })
    }
}

fn metadata(duration: f64, audio: bool) -> MediaMetadata {
    MediaMetadata {
        path: "clip.mp4".into(),
        media_type: "video".into(),
        duration_seconds: duration,
        width: Some(1280),
        height: Some(720),
        fps: Some(30.0),
        video_codec: Some("h264".into()),
        audio_codec: audio.then(|| "aac".into()),
        audio_streams: usize::from(audio),
        sample_rate: audio.then_some(48000),
        channels: audio.then_some(2),
        has_video: true,
        has_audio: audio,
        file_size_bytes: 1,
    }
}

fn project() -> VideoProject {
    serde_json::from_value(serde_json::json!({"output":"output/final.mp4","clips":[{"path":"media/a.mp4"},{"path":"media/b.mp4"},{"path":"media/c.mp4"}]})).unwrap()
}

#[test]
fn confirmation_preview_reports_resolved_render_details() {
    let dir = tempfile::TempDir::new().unwrap();
    let project_path = dir.path().join("video-project.json");
    fs::write(
        &project_path,
        serde_json::json!({
            "output":"output/final.mp4",
            "video":{"width":1280,"height":720,"fps":24},
            "clips":[
                {"path":"media/a.mp4","trim":{"start":1,"end":5}},
                {"path":"media/b.mp4","trim":{"start":0,"end":3}}
            ]
        })
        .to_string(),
    )
    .unwrap();

    let preview = render_confirmation_preview(
        &serde_json::json!({"project_path":"video-project.json"}),
        Some(dir.path()),
    )
    .unwrap();

    assert!(preview.contains("Project: "));
    assert!(preview.contains("Output: "));
    assert!(preview.contains("Clips: 2"));
    assert!(preview.contains("Resolution: 1280x720 @ 24 FPS"));
    assert!(preview.contains("Duration: 7.0s"));
}

#[test]
fn validation_rejects_excessive_dimensions_and_duration() {
    let mut value = project();
    value.video.width = MAX_VIDEO_WIDTH + 2;
    let error = validate(
        &value,
        &[
            metadata(10.0, true),
            metadata(10.0, true),
            metadata(10.0, true),
        ],
    )
    .unwrap_err();
    assert!(error.message.contains("dimensions"));

    let mut value = project();
    value.video.width = MAX_VIDEO_WIDTH;
    value.video.height = MAX_VIDEO_HEIGHT;
    let error = validate(
        &value,
        &[
            metadata(10.0, true),
            metadata(10.0, true),
            metadata(10.0, true),
        ],
    )
    .unwrap_err();
    assert!(error.message.contains("pixels"));

    let value = project();
    let error = validate(
        &value,
        &[
            metadata(MAX_VIDEO_DURATION_SECONDS + 1.0, true),
            metadata(10.0, true),
            metadata(10.0, true),
        ],
    )
    .unwrap_err();
    assert!(error.message.contains("timeline duration"));
}

#[test]
fn process_output_capture_is_bounded_and_keeps_the_tail() {
    let mut input = b"HEAD_MARKER".to_vec();
    input.extend(std::iter::repeat_n(b'x', MAX_PROCESS_OUTPUT * 4));
    input.extend_from_slice(b"TAIL_MARKER");

    let output = read_bounded(std::io::Cursor::new(input)).join().unwrap();

    assert!(output.len() <= MAX_PROCESS_OUTPUT);
    assert!(output.ends_with("TAIL_MARKER"));
}

#[test]
fn process_output_capture_keeps_small_output_intact() {
    let output = read_bounded(std::io::Cursor::new(br#"{"streams":[]}"#.to_vec()))
        .join()
        .unwrap();

    assert_eq!(output, r#"{"streams":[]}"#);
}

#[cfg(unix)]
#[test]
fn process_runner_drains_large_output_before_waiting() {
    let output = SystemProcessRunner
        .run(
            Path::new("/bin/sh"),
            &["-c".into(), "head -c 200000 /dev/zero".into()],
            None,
        )
        .unwrap();

    assert!(output.status.success());
    assert!(output.stdout.len() <= MAX_PROCESS_OUTPUT);
}

#[test]
fn ffmpeg_progress_parser_emits_stable_percentage_updates() {
    let messages = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured = messages.clone();
    let callback: CommandProgressCallback = std::sync::Arc::new(move |bytes, _| {
        captured
            .lock()
            .unwrap()
            .push(String::from_utf8_lossy(bytes).into_owned());
    });
    let mut parser = FfmpegProgressParser::new(Some(2.0));
    parser.feed(b"out_time_us=500000\nprogress=cont", &callback);
    parser.feed(b"inue\nout_time_us=500000\nprogress=continue\n", &callback);
    parser.feed(
        b"out_time=00:00:01.500\nprogress=continue\nprogress=end\n",
        &callback,
    );

    let messages = messages.lock().unwrap();
    assert_eq!(messages.len(), 3);
    assert!(messages[0].contains("25%"));
    assert!(messages[1].contains("75%"));
    assert!(messages[2].contains("100%"));
}

#[test]
fn defaults_are_stable() {
    let value = project();
    assert_eq!(value.version, 1);
    assert_eq!(value.video.width, 1920);
    assert_eq!(value.video.height, 1080);
    assert_eq!(value.video.fps, 30.0);
    assert!(value.audio.keep_clip_audio);
    assert_eq!(value.audio.clip_audio_volume, 1.0);
}

#[test]
fn transition_overlap_reduces_timeline() {
    let mut value = project();
    value.transitions = vec![
        Transition {
            after_clip: 0,
            kind: TransitionType::Crossfade,
            duration: 0.5,
        },
        Transition {
            after_clip: 1,
            kind: TransitionType::Fade,
            duration: 0.5,
        },
    ];
    let (timeline, _) = validate(
        &value,
        &[
            metadata(10.0, true),
            metadata(10.0, true),
            metadata(10.0, true),
        ],
    )
    .unwrap();
    assert_eq!(timeline.total, 29.0);
}

#[test]
fn rejects_invalid_trim_transition_and_index() {
    let mut value = project();
    value.clips[0].trim = Some(Trim {
        start: Some(8.0),
        end: Some(2.0),
    });
    assert!(
        validate(
            &value,
            &[
                metadata(10.0, true),
                metadata(10.0, true),
                metadata(10.0, true)
            ]
        )
        .is_err()
    );
    let mut value = project();
    value.transitions.push(Transition {
        after_clip: 2,
        kind: TransitionType::Crossfade,
        duration: 0.5,
    });
    assert!(
        validate(
            &value,
            &[
                metadata(10.0, true),
                metadata(10.0, true),
                metadata(10.0, true)
            ]
        )
        .is_err()
    );
    let mut value = project();
    value.transitions.push(Transition {
        after_clip: 0,
        kind: TransitionType::Crossfade,
        duration: 10.0,
    });
    assert!(
        validate(
            &value,
            &[
                metadata(10.0, true),
                metadata(10.0, true),
                metadata(10.0, true)
            ]
        )
        .is_err()
    );
}

#[test]
fn rejects_output_that_overwrites_an_input() {
    let mut value = project();
    value.output = "media/./a.mp4".into();
    let error = validate(
        &value,
        &[
            metadata(10.0, true),
            metadata(10.0, true),
            metadata(10.0, true),
        ],
    )
    .unwrap_err();
    assert!(error.message.contains("must not overwrite"));
}

#[test]
fn parses_concise_probe_metadata() {
    let raw = r#"{"streams":[{"codec_type":"video","codec_name":"h264","width":1920,"height":1080,"avg_frame_rate":"30000/1001"},{"codec_type":"audio","codec_name":"aac","sample_rate":"48000","channels":2}],"format":{"duration":"12.5"}}"#;
    let value = metadata_from_probe("media/a.mp4".into(), 42, raw).unwrap();
    assert!(value.has_video);
    assert!(value.has_audio);
    assert_eq!(value.duration_seconds, 12.5);
    assert!((value.fps.unwrap() - 29.970).abs() < 0.001);
    assert_eq!(value.audio_streams, 1);
}

#[test]
fn ffmpeg_graph_has_offsets_normalization_and_music_fades() {
    let mut value = project();
    value.transitions.push(Transition {
        after_clip: 0,
        kind: TransitionType::WipeLeft,
        duration: 0.5,
    });
    value.audio.music = Some(Music {
        path: "media/music.wav".into(),
        volume: 0.2,
        fade_in: 1.0,
        fade_out: 2.0,
    });
    let media = [
        metadata(10.0, true),
        metadata(10.0, false),
        metadata(10.0, true),
    ];
    let (timeline, _) = validate(&value, &media).unwrap();
    let dir = tempfile::TempDir::new().unwrap();
    fs::create_dir_all(dir.path().join("media")).unwrap();
    for name in ["a.mp4", "b.mp4", "c.mp4", "music.wav"] {
        fs::write(dir.path().join("media").join(name), b"x").unwrap();
    }
    super::super::set_active_workspace_root(Some(dir.path().to_path_buf()));
    let args = compile_ffmpeg(&value, &timeline, &media, &dir.path().join("out.mp4")).unwrap();
    let joined = args
        .iter()
        .map(|v| v.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(joined.contains("xfade=transition=wipeleft:duration=0.5:offset=9.5"));
    assert!(joined.contains("scale=1920:1080"));
    assert!(joined.contains("anullsrc"));
    assert!(joined.contains("volume=1,apad,atrim=duration=10[a0]"));
    assert!(joined.contains("volume=0.2"));
    assert!(joined.contains("afade=t=out:st=27.5:d=2"));
    super::super::set_active_workspace_root(None);
}

#[test]
fn project_paths_reject_traversal() {
    let dir = tempfile::TempDir::new().unwrap();
    super::super::set_active_workspace_root(Some(dir.path().to_path_buf()));
    assert!(safe_relative("../outside.mp4", false, false).is_err());
    assert!(safe_relative("media/../../outside.mp4", false, false).is_err());
    super::super::set_active_workspace_root(None);
}

#[test]
fn executable_candidates_include_windows_extensions() {
    let candidates = executable_candidates("ffmpeg", Some(".COM;.EXE;.BAT"));
    assert_eq!(
        candidates,
        vec![
            OsString::from("ffmpeg"),
            OsString::from("ffmpeg.com"),
            OsString::from("ffmpeg.exe"),
            OsString::from("ffmpeg.bat"),
        ]
    );
}

#[test]
fn validation_rejects_missing_music_file_before_dependency_lookup() {
    let dir = tempfile::TempDir::new().unwrap();
    super::super::set_active_workspace_root(Some(dir.path().to_path_buf()));
    let mut value = project();
    value.audio.music = Some(Music {
        path: "media/missing.wav".into(),
        volume: 1.0,
        fade_in: 0.0,
        fade_out: 0.0,
    });
    fs::write(
        dir.path().join("video-project.json"),
        serde_json::to_vec(&value).unwrap(),
    )
    .unwrap();
    let error = validate_project(
        &serde_json::json!({"project_path":"video-project.json"}),
        None,
        &SystemProcessRunner,
    )
    .unwrap_err();
    super::super::set_active_workspace_root(None);
    assert!(error.message.contains("music"));
}

#[test]
fn project_media_preflight_rejects_music_without_audio() {
    let dir = tempfile::TempDir::new().unwrap();
    fs::create_dir_all(dir.path().join("media")).unwrap();
    for name in ["a.mp4", "b.mp4", "c.mp4", "music.wav"] {
        fs::write(dir.path().join("media").join(name), b"media").unwrap();
    }
    let mut value = project();
    value.audio.music = Some(Music {
        path: "media/music.wav".into(),
        volume: 1.0,
        fade_in: 0.0,
        fade_out: 0.0,
    });
    super::super::set_active_workspace_root(Some(dir.path().to_path_buf()));
    let error =
        inspect_project_media(&value, None, &ProbeRunner, Path::new("ffprobe")).unwrap_err();
    super::super::set_active_workspace_root(None);
    assert_eq!(error.kind, VideoErrorKind::InvalidArguments);
    assert_eq!(error.message, "background music file has no audio stream");
}

#[test]
fn malformed_and_unknown_json_are_rejected() {
    assert!(serde_json::from_str::<VideoProject>("{").is_err());
    assert!(
        serde_json::from_value::<VideoProject>(
            serde_json::json!({"output":"x.mp4","clips":[],"raw_ffmpeg":"-i x"})
        )
        .is_err()
    );
}

#[test]
fn missing_dependency_has_typed_error() {
    let error = SystemProcessRunner
        .run(Path::new("/definitely/missing/ffprobe"), &[], None)
        .unwrap_err();
    assert_eq!(error.kind, VideoErrorKind::MissingDependency);
    assert!(error.message.contains("Install FFmpeg"));
}

#[cfg(unix)]
#[test]
fn cancellation_kills_external_process() {
    use std::sync::mpsc;
    let token = CancellationToken::new();
    let worker_token = token.clone();
    let (tx, rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        tx.send(SystemProcessRunner.run(
            Path::new("/bin/sh"),
            &["-c".into(), "sleep 10".into()],
            Some(&worker_token),
        ))
        .unwrap();
    });
    thread::sleep(Duration::from_millis(100));
    token.cancel();
    let result = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    worker.join().unwrap();
    assert_eq!(result.unwrap_err().kind, VideoErrorKind::Cancelled);
}

#[test]
fn renders_tiny_crossfade_when_ffmpeg_is_available() {
    let require_ffmpeg = std::env::var_os("RUSTCODE_REQUIRE_FFMPEG_TESTS").is_some();
    let Some(ffmpeg) = executable("ffmpeg") else {
        assert!(
            !require_ffmpeg,
            "ffmpeg is required for this integration test"
        );
        return;
    };
    let Some(_ffprobe) = executable("ffprobe") else {
        assert!(
            !require_ffmpeg,
            "ffprobe is required for this integration test"
        );
        return;
    };
    let dir = tempfile::TempDir::new().unwrap();
    fs::create_dir_all(dir.path().join("media")).unwrap();
    for (name, color) in [("a.mp4", "red"), ("b.mp4", "blue")] {
        let status = Command::new(&ffmpeg)
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                &format!("color=c={color}:s=64x64:d=0.5:r=10"),
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(dir.path().join("media").join(name))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    }
    fs::write(
        dir.path().join("video-project.json"),
        serde_json::to_vec(&serde_json::json!({
            "output":"output/final.mp4",
            "video":{"width":64,"height":64,"fps":10},
            "clips":[{"path":"media/a.mp4"},{"path":"media/b.mp4"}],
            "transitions":[{"after_clip":0,"type":"crossfade","duration":0.1}],
            "audio":{"keep_clip_audio":false}
        }))
        .unwrap(),
    )
    .unwrap();
    super::super::set_active_workspace_root(Some(dir.path().to_path_buf()));
    let result = render_project(
        &serde_json::json!({"project_path":"video-project.json"}),
        None,
        &SystemProcessRunner,
        None,
    )
    .unwrap();
    super::super::set_active_workspace_root(None);
    let result: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["status"], "rendered");
    assert_eq!(result["resolution"]["width"], 64);
    assert!(dir.path().join("output/final.mp4").is_file());
}

#[test]
fn renders_short_clip_audio_to_full_timeline_when_ffmpeg_is_available() {
    let require_ffmpeg = std::env::var_os("RUSTCODE_REQUIRE_FFMPEG_TESTS").is_some();
    let Some(ffmpeg) = executable("ffmpeg") else {
        assert!(
            !require_ffmpeg,
            "ffmpeg is required for this integration test"
        );
        return;
    };
    let Some(ffprobe) = executable("ffprobe") else {
        assert!(
            !require_ffmpeg,
            "ffprobe is required for this integration test"
        );
        return;
    };
    let dir = tempfile::TempDir::new().unwrap();
    fs::create_dir_all(dir.path().join("media")).unwrap();
    for (name, color) in [("a.mp4", "red"), ("b.mp4", "blue")] {
        let status = Command::new(&ffmpeg)
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                &format!("color=c={color}:s=64x64:d=1:r=10"),
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=0.2",
                "-map",
                "0:v",
                "-map",
                "1:a",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-t",
                "1",
            ])
            .arg(dir.path().join("media").join(name))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    }
    fs::write(
        dir.path().join("video-project.json"),
        serde_json::to_vec(&serde_json::json!({
            "output":"output/final.mp4",
            "video":{"width":64,"height":64,"fps":10},
            "clips":[{"path":"media/a.mp4"},{"path":"media/b.mp4"}]
        }))
        .unwrap(),
    )
    .unwrap();
    let output = dir.path().join("output/final.mp4");
    super::super::set_active_workspace_root(Some(dir.path().to_path_buf()));
    render_project(
        &serde_json::json!({"project_path":"video-project.json"}),
        None,
        &SystemProcessRunner,
        None,
    )
    .unwrap();
    super::super::set_active_workspace_root(None);

    let probe = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(output)
        .output()
        .unwrap();
    assert!(probe.status.success());
    let duration: f64 = String::from_utf8_lossy(&probe.stdout)
        .trim()
        .parse()
        .unwrap();
    assert!(duration >= 1.8, "audio duration was only {duration}s");
}
