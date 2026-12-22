use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_util::sync::CancellationToken;

use super::{CommandProgressCallback, Tool, ToolCapability, ToolSafety};

const MAX_PROCESS_OUTPUT: usize = 32 * 1024;
const MAX_VIDEO_WIDTH: u32 = 8192;
const MAX_VIDEO_HEIGHT: u32 = 8192;
const MAX_VIDEO_PIXELS: u64 = 33_177_600;
const MAX_VIDEO_DURATION_SECONDS: f64 = 3_600.0;

fn inspect_schema() -> Value {
    serde_json::json!({
        "type":"object","additionalProperties":false,
        "properties":{"path":{"type":"string","minLength":1}},
        "required":["path"]
    })
}

fn project_schema() -> Value {
    serde_json::json!({
        "type":"object","additionalProperties":false,
        "properties":{"project_path":{"type":"string","minLength":1}},
        "required":["project_path"]
    })
}

pub const INSPECT_MEDIA: Tool = Tool {
    name: "inspect_media",
    description: "Return ffprobe stream metadata for a project-relative video or audio file.",
    arguments: r#"{"path":"media/clip.mp4"}"#,
    handler: inspect_media_handler,
    requires_confirmation: false,
    schema: inspect_schema,
    capabilities: &[ToolCapability::ReadWorkspace],
    safety: ToolSafety::ReadOnly,
};

pub const VALIDATE_VIDEO_PROJECT: Tool = Tool {
    name: "validate_video_project",
    description: "Validate a project-relative JSON video composition without rendering; returns timeline details, errors and warnings.",
    arguments: r#"{"project_path":"video-project.json"}"#,
    handler: validate_handler,
    requires_confirmation: false,
    schema: project_schema,
    capabilities: &[ToolCapability::ReadWorkspace],
    safety: ToolSafety::ReadOnly,
};

pub const RENDER_VIDEO: Tool = Tool {
    name: "render_video",
    description: "Validate and render a project-relative JSON video composition with FFmpeg: ordered clips, trims, normalization, transitions, clip audio and background music.",
    arguments: r#"{"project_path":"video-project.json"}"#,
    handler: render_handler,
    requires_confirmation: true,
    schema: project_schema,
    capabilities: &[
        ToolCapability::ReadWorkspace,
        ToolCapability::WriteWorkspace,
        ToolCapability::ExecuteCommands,
    ],
    safety: ToolSafety::WorkspaceMutation,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VideoErrorKind {
    InvalidArguments,
    MissingDependency,
    ProcessFailed,
    Cancelled,
}

#[derive(Debug, Clone)]
pub(crate) struct VideoError {
    pub(crate) kind: VideoErrorKind,
    pub(crate) message: String,
}

impl VideoError {
    fn new(kind: VideoErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct VideoProject {
    #[serde(default = "default_version")]
    version: u32,
    output: String,
    #[serde(default)]
    video: VideoSettings,
    clips: Vec<Clip>,
    #[serde(default)]
    transitions: Vec<Transition>,
    #[serde(default)]
    audio: AudioSettings,
}

fn default_version() -> u32 {
    1
}
fn default_width() -> u32 {
    1920
}
fn default_height() -> u32 {
    1080
}
fn default_fps() -> f64 {
    30.0
}
fn default_true() -> bool {
    true
}
fn default_volume() -> f64 {
    1.0
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
struct VideoSettings {
    width: u32,
    height: u32,
    fps: f64,
}

impl Default for VideoSettings {
    fn default() -> Self {
        Self {
            width: default_width(),
            height: default_height(),
            fps: default_fps(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Clip {
    path: String,
    #[serde(default)]
    trim: Option<Trim>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Trim {
    #[serde(default)]
    start: Option<f64>,
    #[serde(default)]
    end: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum TransitionType {
    Crossfade,
    Fade,
    WipeLeft,
    WipeRight,
    SlideLeft,
    SlideRight,
}

impl TransitionType {
    fn ffmpeg_name(&self) -> &'static str {
        match self {
            Self::Crossfade | Self::Fade => "fade",
            Self::WipeLeft => "wipeleft",
            Self::WipeRight => "wiperight",
            Self::SlideLeft => "slideleft",
            Self::SlideRight => "slideright",
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Transition {
    after_clip: usize,
    #[serde(rename = "type")]
    kind: TransitionType,
    duration: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
struct AudioSettings {
    music: Option<Music>,
    keep_clip_audio: bool,
    clip_audio_volume: f64,
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            music: None,
            keep_clip_audio: default_true(),
            clip_audio_volume: default_volume(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Music {
    path: String,
    #[serde(default = "default_volume")]
    volume: f64,
    #[serde(default)]
    fade_in: f64,
    #[serde(default)]
    fade_out: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct MediaMetadata {
    path: String,
    media_type: String,
    duration_seconds: f64,
    width: Option<u32>,
    height: Option<u32>,
    fps: Option<f64>,
    video_codec: Option<String>,
    audio_codec: Option<String>,
    audio_streams: usize,
    sample_rate: Option<u32>,
    channels: Option<u32>,
    has_video: bool,
    has_audio: bool,
    file_size_bytes: u64,
}

#[derive(Debug, Deserialize)]
struct ProbeResult {
    #[serde(default)]
    streams: Vec<ProbeStream>,
    #[serde(default)]
    format: ProbeFormat,
}

#[derive(Debug, Default, Deserialize)]
struct ProbeFormat {
    duration: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ProbeStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    sample_rate: Option<String>,
    channels: Option<u32>,
    duration: Option<String>,
}

#[derive(Debug, Clone)]
struct ProcessOutput {
    status: ExitStatus,
    stdout: String,
    stderr: String,
}

trait ProcessRunner {
    fn run(
        &self,
        program: &Path,
        args: &[OsString],
        cancel: Option<&CancellationToken>,
    ) -> Result<ProcessOutput, VideoError>;

    fn run_with_progress(
        &self,
        program: &Path,
        args: &[OsString],
        cancel: Option<&CancellationToken>,
        _progress: Option<&CommandProgressCallback>,
        _total_seconds: Option<f64>,
    ) -> Result<ProcessOutput, VideoError> {
        self.run(program, args, cancel)
    }
}

struct SystemProcessRunner;

impl ProcessRunner for SystemProcessRunner {
    fn run(
        &self,
        program: &Path,
        args: &[OsString],
        cancel: Option<&CancellationToken>,
    ) -> Result<ProcessOutput, VideoError> {
        self.run_internal(program, args, cancel, None, None)
    }

    fn run_with_progress(
        &self,
        program: &Path,
        args: &[OsString],
        cancel: Option<&CancellationToken>,
        progress: Option<&CommandProgressCallback>,
        total_seconds: Option<f64>,
    ) -> Result<ProcessOutput, VideoError> {
        self.run_internal(program, args, cancel, progress, total_seconds)
    }
}

impl SystemProcessRunner {
    fn run_internal(
        &self,
        program: &Path,
        args: &[OsString],
        cancel: Option<&CancellationToken>,
        progress: Option<&CommandProgressCallback>,
        total_seconds: Option<f64>,
    ) -> Result<ProcessOutput, VideoError> {
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command.spawn().map_err(|error| {
            VideoError::new(VideoErrorKind::MissingDependency, format!("could not start '{}': {error}. Install FFmpeg and ensure ffmpeg and ffprobe are on PATH", program.display()))
        })?;
        let stdout = child.stdout.take().map(read_bounded);
        let stderr = child.stderr.take().map(|stream| match progress {
            Some(callback) => read_bounded_with_progress(stream, total_seconds, callback.clone()),
            None => read_bounded(stream),
        });
        loop {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                terminate_child(&mut child);
                let _ = stdout.map(|reader| reader.join());
                let _ = stderr.map(|reader| reader.join());
                return Err(VideoError::new(
                    VideoErrorKind::Cancelled,
                    "video operation cancelled; partial output was removed",
                ));
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    return Ok(ProcessOutput {
                        status,
                        stdout: stdout.and_then(|r| r.join().ok()).unwrap_or_default(),
                        stderr: stderr.and_then(|r| r.join().ok()).unwrap_or_default(),
                    });
                }
                Ok(None) => thread::sleep(Duration::from_millis(40)),
                Err(error) => {
                    terminate_child(&mut child);
                    return Err(VideoError::new(
                        VideoErrorKind::ProcessFailed,
                        format!("could not monitor media process: {error}"),
                    ));
                }
            }
        }
    }
}

fn terminate_child(child: &mut std::process::Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    #[cfg(not(unix))]
    let _ = child.kill();
    let _ = child.wait();
}

fn read_bounded<R: Read + Send + 'static>(mut stream: R) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut bytes = VecDeque::with_capacity(MAX_PROCESS_OUTPUT);
        let mut chunk = [0u8; 4096];
        loop {
            let read = match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            let excess = bytes
                .len()
                .saturating_add(read)
                .saturating_sub(MAX_PROCESS_OUTPUT);
            if excess > 0 {
                bytes.drain(..excess);
            }
            bytes.extend(&chunk[..read]);
        }
        let bytes: Vec<_> = bytes.into_iter().collect();
        String::from_utf8_lossy(&bytes).trim().to_string()
    })
}

fn read_bounded_with_progress<R: Read + Send + 'static>(
    mut stream: R,
    total_seconds: Option<f64>,
    callback: CommandProgressCallback,
) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut bytes = VecDeque::with_capacity(MAX_PROCESS_OUTPUT);
        let mut parser = FfmpegProgressParser::new(total_seconds);
        let mut chunk = [0u8; 4096];
        loop {
            let read = match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            let excess = bytes
                .len()
                .saturating_add(read)
                .saturating_sub(MAX_PROCESS_OUTPUT);
            if excess > 0 {
                bytes.drain(..excess);
            }
            bytes.extend(&chunk[..read]);
            parser.feed(&chunk[..read], &callback);
        }
        let bytes: Vec<_> = bytes.into_iter().collect();
        String::from_utf8_lossy(&bytes).trim().to_string()
    })
}

struct FfmpegProgressParser {
    pending: Vec<u8>,
    total_seconds: Option<f64>,
    out_time_seconds: f64,
    last_percent: Option<u8>,
}

impl FfmpegProgressParser {
    fn new(total_seconds: Option<f64>) -> Self {
        Self {
            pending: Vec::new(),
            total_seconds,
            out_time_seconds: 0.0,
            last_percent: None,
        }
    }

    fn feed(&mut self, bytes: &[u8], callback: &CommandProgressCallback) {
        self.pending.extend_from_slice(bytes);
        if self.pending.len() > 8192 {
            let excess = self.pending.len() - 8192;
            self.pending.drain(..excess);
        }
        while let Some(newline) = self.pending.iter().position(|byte| *byte == b'\n') {
            let line: Vec<_> = self.pending.drain(..=newline).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim();
            if let Some(value) = line.strip_prefix("out_time_us=") {
                self.out_time_seconds = value
                    .parse::<f64>()
                    .ok()
                    .map_or(self.out_time_seconds, |value| value / 1_000_000.0);
            } else if let Some(value) = line.strip_prefix("out_time_ms=") {
                self.out_time_seconds = value
                    .parse::<f64>()
                    .ok()
                    .map_or(self.out_time_seconds, |value| value / 1_000_000.0);
            } else if let Some(value) = line.strip_prefix("out_time=")
                && let Some(seconds) = parse_progress_timestamp(value)
            {
                self.out_time_seconds = seconds;
            } else if line == "progress=end" {
                self.emit(100, callback);
            } else if line == "progress=continue" {
                let percent = self
                    .total_seconds
                    .filter(|total| total.is_finite() && *total > 0.0)
                    .map_or(0, |total| {
                        (self.out_time_seconds / total * 100.0)
                            .round()
                            .clamp(0.0, 100.0) as u8
                    });
                self.emit(percent, callback);
            }
        }
    }

    fn emit(&mut self, percent: u8, callback: &CommandProgressCallback) {
        if self.last_percent == Some(percent) {
            return;
        }
        self.last_percent = Some(percent);
        let total = self.total_seconds.unwrap_or_default();
        let message = format!(
            "render progress: {percent}% ({:.1}s/{total:.1}s)\n",
            self.out_time_seconds.max(0.0)
        );
        callback(message.as_bytes(), true);
    }
}

fn parse_progress_timestamp(value: &str) -> Option<f64> {
    let mut parts = value.split(':');
    let hours = parts.next()?.parse::<f64>().ok()?;
    let minutes = parts.next()?.parse::<f64>().ok()?;
    let seconds = parts.next()?.parse::<f64>().ok()?;
    (hours >= 0.0 && minutes >= 0.0 && seconds >= 0.0)
        .then_some(hours * 3600.0 + minutes * 60.0 + seconds)
}

fn workspace_root() -> PathBuf {
    super::active_task_working_directory()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."))
}

fn safe_relative(
    raw: &str,
    must_exist: bool,
    create_parent: bool,
) -> Result<(PathBuf, String), VideoError> {
    let value = raw.trim();
    let relative = Path::new(value);
    if value.is_empty()
        || relative.is_absolute()
        || relative.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::Prefix(_) | Component::RootDir
            )
        })
    {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "media paths must be non-empty, project-relative, and must not contain '..'",
        ));
    }
    let root = fs::canonicalize(workspace_root()).map_err(|e| {
        VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!("could not resolve project workspace: {e}"),
        )
    })?;
    let absolute = root.join(relative);
    if must_exist && !absolute.is_file() {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!("project file '{}' does not exist", value),
        ));
    }
    let parent = absolute
        .parent()
        .ok_or_else(|| VideoError::new(VideoErrorKind::InvalidArguments, "invalid project path"))?;
    let mut existing = parent;
    while !existing.exists() {
        existing = existing.parent().ok_or_else(|| {
            VideoError::new(
                VideoErrorKind::InvalidArguments,
                "could not resolve project directory",
            )
        })?;
    }
    if !fs::canonicalize(existing)
        .map_err(|e| VideoError::new(VideoErrorKind::InvalidArguments, e.to_string()))?
        .starts_with(&root)
    {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "media path escapes the project workspace through a symbolic link",
        ));
    }
    if create_parent {
        fs::create_dir_all(parent).map_err(|e| {
            VideoError::new(
                VideoErrorKind::InvalidArguments,
                format!("could not create output directory: {e}"),
            )
        })?;
    }
    if absolute.exists()
        && !fs::canonicalize(&absolute)
            .map_err(|e| VideoError::new(VideoErrorKind::InvalidArguments, e.to_string()))?
            .starts_with(&root)
    {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "media path escapes the project workspace through a symbolic link",
        ));
    }
    Ok((absolute, value.replace('\\', "/")))
}

fn executable_candidates(name: &str, pathext: Option<&str>) -> Vec<OsString> {
    let mut candidates = vec![OsString::from(name)];
    if Path::new(name).extension().is_none() {
        if let Some(pathext) = pathext {
            candidates.extend(pathext.split(';').filter_map(|extension| {
                let extension = extension.trim();
                (!extension.is_empty())
                    .then(|| OsString::from(format!("{name}{}", extension.to_ascii_lowercase())))
            }));
        }
    }
    candidates
}

fn executable(name: &str) -> Option<PathBuf> {
    let pathext = if cfg!(windows) {
        Some(std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into()))
    } else {
        None
    };
    std::env::split_paths(&crate::platform::augmented_path())
        .flat_map(|dir| {
            executable_candidates(name, pathext.as_deref())
                .into_iter()
                .map(move |candidate| dir.join(candidate))
        })
        .find(|path| path.is_file())
}

fn parse_rate(value: Option<&str>) -> Option<f64> {
    let value = value?;
    let mut parts = value.split('/');
    let numerator = parts.next()?.parse::<f64>().ok()?;
    let denominator = parts
        .next()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(1.0);
    (denominator != 0.0).then_some(numerator / denominator)
}

fn metadata_from_probe(
    path: String,
    file_size_bytes: u64,
    raw: &str,
) -> Result<MediaMetadata, VideoError> {
    let probe: ProbeResult = serde_json::from_str(raw).map_err(|e| {
        VideoError::new(
            VideoErrorKind::ProcessFailed,
            format!("ffprobe returned malformed JSON: {e}"),
        )
    })?;
    let video = probe
        .streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("video"));
    let audios: Vec<_> = probe
        .streams
        .iter()
        .filter(|s| s.codec_type.as_deref() == Some("audio"))
        .collect();
    let audio = audios.first().copied();
    let duration_seconds = probe
        .format
        .duration
        .as_deref()
        .and_then(|v| v.parse().ok())
        .or_else(|| {
            probe
                .streams
                .iter()
                .filter_map(|s| s.duration.as_deref()?.parse::<f64>().ok())
                .reduce(f64::max)
        })
        .unwrap_or(0.0);
    let has_video = video.is_some();
    let has_audio = audio.is_some();
    Ok(MediaMetadata {
        path,
        media_type: match (has_video, has_audio) {
            (true, true) => "video",
            (true, false) => "video",
            (false, true) => "audio",
            _ => "unknown",
        }
        .into(),
        duration_seconds,
        width: video.and_then(|s| s.width),
        height: video.and_then(|s| s.height),
        fps: video.and_then(|s| {
            parse_rate(s.avg_frame_rate.as_deref())
                .or_else(|| parse_rate(s.r_frame_rate.as_deref()))
        }),
        video_codec: video.and_then(|s| s.codec_name.clone()),
        audio_codec: audio.and_then(|s| s.codec_name.clone()),
        audio_streams: audios.len(),
        sample_rate: audio.and_then(|s| s.sample_rate.as_deref()?.parse().ok()),
        channels: audio.and_then(|s| s.channels),
        has_video,
        has_audio,
        file_size_bytes,
    })
}

fn inspect_path(
    path: &Path,
    relative: String,
    cancel: Option<&CancellationToken>,
    runner: &dyn ProcessRunner,
    ffprobe: &Path,
) -> Result<MediaMetadata, VideoError> {
    let args = vec!["-v".into(), "error".into(), "-show_entries".into(), "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,sample_rate,channels,duration".into(), "-of".into(), "json".into(), path.as_os_str().to_os_string()];
    let output = runner.run(ffprobe, &args, cancel)?;
    if !output.status.success() {
        return Err(VideoError::new(
            VideoErrorKind::ProcessFailed,
            format!(
                "ffprobe failed for '{}': {}",
                relative,
                process_detail(&output.stderr)
            ),
        ));
    }
    let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    metadata_from_probe(relative, size, &output.stdout)
}

fn process_detail(stderr: &str) -> String {
    if stderr.is_empty() {
        "no diagnostic output".into()
    } else {
        stderr.to_string()
    }
}

#[derive(Debug, Clone)]
struct Timeline {
    durations: Vec<f64>,
    transitions: HashMap<usize, (TransitionType, f64)>,
    total: f64,
}

fn validate(
    project: &VideoProject,
    metadata: &[MediaMetadata],
) -> Result<(Timeline, Vec<String>), VideoError> {
    if project.version != 1 {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!(
                "unsupported video project version {}; expected 1",
                project.version
            ),
        ));
    }
    if project.clips.is_empty() {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "video project must contain at least one clip",
        ));
    }
    let output_path = normalized_relative(&project.output)?;
    for input in project
        .clips
        .iter()
        .map(|clip| clip.path.as_str())
        .chain(project.audio.music.iter().map(|music| music.path.as_str()))
    {
        if normalized_relative(input)? == output_path {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                "video output must not overwrite an input clip or music file",
            ));
        }
    }
    if project.video.width == 0
        || project.video.height == 0
        || project.video.width % 2 != 0
        || project.video.height % 2 != 0
    {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "video width and height must be positive even numbers for H.264 output",
        ));
    }
    if project.video.width > MAX_VIDEO_WIDTH || project.video.height > MAX_VIDEO_HEIGHT {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!("video dimensions must be no more than {MAX_VIDEO_WIDTH}x{MAX_VIDEO_HEIGHT}"),
        ));
    }
    if u64::from(project.video.width) * u64::from(project.video.height) > MAX_VIDEO_PIXELS {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!("video resolution must not exceed {MAX_VIDEO_PIXELS} pixels"),
        ));
    }
    if !project.video.fps.is_finite() || project.video.fps <= 0.0 || project.video.fps > 240.0 {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "video fps must be greater than 0 and no more than 240",
        ));
    }
    if metadata.len() != project.clips.len() || metadata.iter().any(|m| !m.has_video) {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "every clip must contain a video stream",
        ));
    }
    let mut durations = Vec::new();
    for (index, (clip, media)) in project.clips.iter().zip(metadata).enumerate() {
        let start = clip.trim.as_ref().and_then(|t| t.start).unwrap_or(0.0);
        let end = clip
            .trim
            .as_ref()
            .and_then(|t| t.end)
            .unwrap_or(media.duration_seconds);
        if !start.is_finite()
            || !end.is_finite()
            || start < 0.0
            || end <= start
            || end > media.duration_seconds + 0.001
        {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                format!(
                    "clip {index} has an invalid trim range ({start}..{end}) for duration {}",
                    media.duration_seconds
                ),
            ));
        }
        durations.push(end - start);
    }
    let mut transitions = HashMap::new();
    for transition in &project.transitions {
        if transition.after_clip >= project.clips.len().saturating_sub(1) {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                format!(
                    "transition after_clip {} has no following clip",
                    transition.after_clip
                ),
            ));
        }
        if transitions.contains_key(&transition.after_clip) {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                format!(
                    "multiple transitions target boundary {}",
                    transition.after_clip
                ),
            ));
        }
        if !transition.duration.is_finite()
            || transition.duration <= 0.0
            || transition.duration
                >= durations[transition.after_clip].min(durations[transition.after_clip + 1])
        {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                format!(
                    "transition after clip {} must be positive and shorter than both adjacent clips",
                    transition.after_clip
                ),
            ));
        }
        transitions.insert(
            transition.after_clip,
            (transition.kind.clone(), transition.duration),
        );
    }
    for (name, volume) in [
        ("clip_audio_volume", project.audio.clip_audio_volume),
        (
            "music volume",
            project
                .audio
                .music
                .as_ref()
                .map(|m| m.volume)
                .unwrap_or(1.0),
        ),
    ] {
        if !volume.is_finite() || volume < 0.0 {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                format!("{name} must be a finite non-negative number"),
            ));
        }
    }
    if let Some(music) = &project.audio.music {
        if !music.fade_in.is_finite()
            || !music.fade_out.is_finite()
            || music.fade_in < 0.0
            || music.fade_out < 0.0
        {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                "music fades must be finite non-negative numbers",
            ));
        }
    }
    let total = durations.iter().sum::<f64>()
        - transitions
            .values()
            .map(|(_, duration)| duration)
            .sum::<f64>();
    if !total.is_finite() || total <= 0.0 || total > MAX_VIDEO_DURATION_SECONDS {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!(
                "video timeline duration must be greater than 0 and no more than {MAX_VIDEO_DURATION_SECONDS:.0} seconds"
            ),
        ));
    }
    let mut warnings = Vec::new();
    if project.audio.keep_clip_audio && metadata.iter().any(|m| !m.has_audio) {
        warnings.push(
            "one or more clips have no audio; silence will be inserted for those clips".into(),
        );
    }
    Ok((
        Timeline {
            durations,
            transitions,
            total,
        },
        warnings,
    ))
}

fn normalized_relative(raw: &str) -> Result<PathBuf, VideoError> {
    let path = Path::new(raw.trim());
    if raw.trim().is_empty()
        || path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::Prefix(_) | Component::RootDir
            )
        })
    {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "media paths must be non-empty, project-relative, and must not contain '..'",
        ));
    }
    Ok(path
        .components()
        .filter(|component| !matches!(component, Component::CurDir))
        .collect())
}

fn load_project(args: &Value) -> Result<(VideoProject, PathBuf), VideoError> {
    let raw = args
        .get("project_path")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            VideoError::new(VideoErrorKind::InvalidArguments, "missing 'project_path'")
        })?;
    if Path::new(raw)
        .extension()
        .and_then(|v| v.to_str())
        .is_none_or(|v| !v.eq_ignore_ascii_case("json"))
    {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "video project path must use the .json extension",
        ));
    }
    let (path, _) = safe_relative(raw, true, false)?;
    let bytes = fs::read(&path).map_err(|e| {
        VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!("could not read video project: {e}"),
        )
    })?;
    let project = serde_json::from_slice(&bytes).map_err(|e| {
        VideoError::new(
            VideoErrorKind::InvalidArguments,
            format!("invalid video project JSON: {e}"),
        )
    })?;
    Ok((project, path))
}

/// Build a lightweight confirmation preview without probing media or creating
/// output directories. Media durations are shown only when every clip has an
/// explicit trim range.
pub(crate) fn render_confirmation_preview(
    args: &Value,
    root_override: Option<&Path>,
) -> Option<String> {
    let raw_path = args.get("project_path").and_then(Value::as_str)?;
    let relative_path = normalized_relative(raw_path).ok()?;
    let root = root_override
        .map(Path::to_path_buf)
        .unwrap_or_else(workspace_root);
    let project_path = root.join(relative_path);
    let bytes = fs::read(&project_path).ok()?;
    let project: VideoProject = serde_json::from_slice(&bytes).ok()?;
    let output = normalized_relative(&project.output).ok()?;
    let duration = requested_duration(&project)
        .map(|duration| format!("{duration:.1}s"))
        .unwrap_or_else(|| "unavailable until media validation".into());

    Some(format!(
        "Project: {}\nOutput: {}\nClips: {}\nResolution: {}x{} @ {} FPS\nDuration: {duration}",
        project_path.display(),
        root.join(output).display(),
        project.clips.len(),
        project.video.width,
        project.video.height,
        number(project.video.fps),
    ))
}

fn requested_duration(project: &VideoProject) -> Option<f64> {
    let durations = project.clips.iter().map(|clip| {
        let trim = clip.trim.as_ref()?;
        let start = trim.start.unwrap_or(0.0);
        let end = trim.end?;
        (start.is_finite() && end.is_finite() && end > start).then_some(end - start)
    });
    let durations: Vec<f64> = durations.collect::<Option<_>>()?;
    let transition_duration = project
        .transitions
        .iter()
        .map(|transition| transition.duration)
        .sum::<f64>();
    let total = durations.into_iter().sum::<f64>() - transition_duration;
    (total.is_finite() && total > 0.0).then_some(total)
}

fn inspect_inputs(
    project: &VideoProject,
    cancel: Option<&CancellationToken>,
    runner: &dyn ProcessRunner,
    ffprobe: &Path,
) -> Result<Vec<MediaMetadata>, VideoError> {
    project
        .clips
        .iter()
        .map(|clip| {
            let (path, relative) = safe_relative(&clip.path, true, false)?;
            inspect_path(&path, relative, cancel, runner, ffprobe)
        })
        .collect()
}

fn validate_media_paths(project: &VideoProject) -> Result<(), VideoError> {
    if let Some(music) = &project.audio.music {
        safe_relative(&music.path, true, false).map_err(|error| {
            VideoError::new(
                error.kind,
                format!("background music file is invalid: {}", error.message),
            )
        })?;
    }
    Ok(())
}

fn inspect_project_media(
    project: &VideoProject,
    cancel: Option<&CancellationToken>,
    runner: &dyn ProcessRunner,
    ffprobe: &Path,
) -> Result<Vec<MediaMetadata>, VideoError> {
    let metadata = inspect_inputs(project, cancel, runner, ffprobe)?;
    if let Some(music) = &project.audio.music {
        let (path, relative) = safe_relative(&music.path, true, false)?;
        let music_meta = inspect_path(&path, relative, cancel, runner, ffprobe)?;
        if !music_meta.has_audio {
            return Err(VideoError::new(
                VideoErrorKind::InvalidArguments,
                "background music file has no audio stream",
            ));
        }
    }
    Ok(metadata)
}

fn number(value: f64) -> String {
    format!("{value:.6}")
        .trim_end_matches('0')
        .trim_end_matches('.')
        .to_string()
}

fn compile_ffmpeg(
    project: &VideoProject,
    timeline: &Timeline,
    metadata: &[MediaMetadata],
    output: &Path,
) -> Result<Vec<OsString>, VideoError> {
    let mut args: Vec<OsString> = vec![
        "-y".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-progress".into(),
        "pipe:2".into(),
    ];
    for clip in &project.clips {
        let (path, _) = safe_relative(&clip.path, true, false)?;
        args.extend(["-i".into(), path.into_os_string()]);
    }
    if let Some(music) = &project.audio.music {
        let (path, _) = safe_relative(&music.path, true, false)?;
        args.extend([
            "-stream_loop".into(),
            "-1".into(),
            "-i".into(),
            path.into_os_string(),
        ]);
    }
    let mut filters = Vec::new();
    for (index, (clip, duration)) in project.clips.iter().zip(&timeline.durations).enumerate() {
        let start = clip.trim.as_ref().and_then(|t| t.start).unwrap_or(0.0);
        filters.push(format!("[{index}:v]trim=start={}:duration={},setpts=PTS-STARTPTS,scale={}:{}:force_original_aspect_ratio=decrease,pad={}:{}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={},format=yuv420p[v{index}]", number(start), number(*duration), project.video.width, project.video.height, project.video.width, project.video.height, number(project.video.fps)));
        if project.audio.keep_clip_audio {
            if metadata[index].has_audio {
                filters.push(format!("[{index}:a]atrim=start={}:duration={},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume={},apad,atrim=duration={}[a{index}]", number(start), number(*duration), number(project.audio.clip_audio_volume), number(*duration)));
            } else {
                filters.push(format!(
                    "anullsrc=r=48000:cl=stereo,atrim=duration={}[a{index}]",
                    number(*duration)
                ));
            }
        }
    }
    let mut video_label = "v0".to_string();
    let mut audio_label = "a0".to_string();
    let mut current_duration = timeline.durations[0];
    for index in 0..project.clips.len() - 1 {
        let next_video = format!("v{}", index + 1);
        let out_video = format!("vc{}", index + 1);
        if let Some((kind, duration)) = timeline.transitions.get(&index) {
            let offset = current_duration - duration;
            filters.push(format!("[{video_label}][{next_video}]xfade=transition={}:duration={}:offset={}[{out_video}]", kind.ffmpeg_name(), number(*duration), number(offset)));
            if project.audio.keep_clip_audio {
                let next_audio = format!("a{}", index + 1);
                let out_audio = format!("ac{}", index + 1);
                filters.push(format!(
                    "[{audio_label}][{next_audio}]acrossfade=d={}:c1=tri:c2=tri[{out_audio}]",
                    number(*duration)
                ));
                audio_label = out_audio;
            }
            current_duration += timeline.durations[index + 1] - duration;
        } else {
            filters.push(format!(
                "[{video_label}][{next_video}]concat=n=2:v=1:a=0[{out_video}]"
            ));
            if project.audio.keep_clip_audio {
                let next_audio = format!("a{}", index + 1);
                let out_audio = format!("ac{}", index + 1);
                filters.push(format!(
                    "[{audio_label}][{next_audio}]concat=n=2:v=0:a=1[{out_audio}]"
                ));
                audio_label = out_audio;
            }
            current_duration += timeline.durations[index + 1];
        }
        video_label = out_video;
    }
    filters.push(format!(
        "[{video_label}]trim=duration={},setpts=PTS-STARTPTS[vout]",
        number(timeline.total)
    ));
    let mut audio_output = None;
    if let Some(music) = &project.audio.music {
        let input = project.clips.len();
        let mut chain = format!(
            "[{input}:a]atrim=duration={},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume={}",
            number(timeline.total),
            number(music.volume)
        );
        if music.fade_in > 0.0 {
            chain.push_str(&format!(
                ",afade=t=in:st=0:d={}",
                number(music.fade_in.min(timeline.total))
            ));
        }
        if music.fade_out > 0.0 {
            let duration = music.fade_out.min(timeline.total);
            chain.push_str(&format!(
                ",afade=t=out:st={}:d={}",
                number(timeline.total - duration),
                number(duration)
            ));
        }
        chain.push_str("[music]");
        filters.push(chain);
        if project.audio.keep_clip_audio {
            filters.push(format!("[{audio_label}][music]amix=inputs=2:duration=first:dropout_transition=0,atrim=duration={}[aout]", number(timeline.total)));
        } else {
            filters.push(format!(
                "[music]atrim=duration={}[aout]",
                number(timeline.total)
            ));
        }
        audio_output = Some("aout");
    } else if project.audio.keep_clip_audio {
        filters.push(format!(
            "[{audio_label}]atrim=duration={}[aout]",
            number(timeline.total)
        ));
        audio_output = Some("aout");
    }
    args.extend([
        "-filter_complex".into(),
        filters.join(";").into(),
        "-map".into(),
        "[vout]".into(),
    ]);
    if let Some(label) = audio_output {
        args.extend(["-map".into(), format!("[{label}]").into()]);
    }
    args.extend([
        "-c:v".into(),
        "libx264".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-r".into(),
        number(project.video.fps).into(),
        "-movflags".into(),
        "+faststart".into(),
    ]);
    if audio_output.is_some() {
        args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "192k".into()]);
    }
    args.extend([
        "-t".into(),
        number(timeline.total).into(),
        output.as_os_str().to_os_string(),
    ]);
    Ok(args)
}

fn temp_output(output: &Path) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    output.with_file_name(format!(
        ".{}.rustcode-{stamp}-{}.tmp.mp4",
        output
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("video.mp4"),
        std::process::id()
    ))
}

fn inspect_media(
    args: &Value,
    cancel: Option<&CancellationToken>,
    runner: &dyn ProcessRunner,
) -> Result<String, VideoError> {
    let raw = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| VideoError::new(VideoErrorKind::InvalidArguments, "missing 'path'"))?;
    let (path, relative) = safe_relative(raw, true, false)?;
    let ffprobe = executable("ffprobe").ok_or_else(|| {
        VideoError::new(
            VideoErrorKind::MissingDependency,
            "ffprobe is unavailable; install FFmpeg and ensure ffprobe is on PATH",
        )
    })?;
    let metadata = inspect_path(&path, relative, cancel, runner, &ffprobe)?;
    serde_json::to_string(&metadata)
        .map_err(|e| VideoError::new(VideoErrorKind::ProcessFailed, e.to_string()))
}

fn validate_project(
    args: &Value,
    cancel: Option<&CancellationToken>,
    runner: &dyn ProcessRunner,
) -> Result<String, VideoError> {
    let (project, _) = load_project(args)?;
    validate_media_paths(&project)?;
    let ffprobe = executable("ffprobe").ok_or_else(|| {
        VideoError::new(
            VideoErrorKind::MissingDependency,
            "ffprobe is unavailable; install FFmpeg and ensure ffprobe is on PATH",
        )
    })?;
    let metadata = inspect_project_media(&project, cancel, runner, &ffprobe)?;
    let (timeline, warnings) = validate(&project, &metadata)?;
    Ok(serde_json::json!({"valid":true,"duration_seconds":timeline.total,"resolution":{"width":project.video.width,"height":project.video.height},"fps":project.video.fps,"warnings":warnings}).to_string())
}

fn render_project(
    args: &Value,
    cancel: Option<&CancellationToken>,
    runner: &dyn ProcessRunner,
    progress: Option<&CommandProgressCallback>,
) -> Result<String, VideoError> {
    let (project, _) = load_project(args)?;
    validate_media_paths(&project)?;
    if Path::new(&project.output)
        .extension()
        .and_then(|v| v.to_str())
        .is_none_or(|v| !v.eq_ignore_ascii_case("mp4"))
    {
        return Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "video output must use the .mp4 extension",
        ));
    }
    let ffprobe = executable("ffprobe").ok_or_else(|| {
        VideoError::new(
            VideoErrorKind::MissingDependency,
            "ffprobe is unavailable; install FFmpeg and ensure ffprobe is on PATH",
        )
    })?;
    let ffmpeg = executable("ffmpeg").ok_or_else(|| {
        VideoError::new(
            VideoErrorKind::MissingDependency,
            "ffmpeg is unavailable; install FFmpeg and ensure ffmpeg is on PATH",
        )
    })?;
    let metadata = inspect_project_media(&project, cancel, runner, &ffprobe)?;
    let (timeline, warnings) = validate(&project, &metadata)?;
    let (output, relative) = safe_relative(&project.output, false, true)?;
    let temporary = temp_output(&output);
    let command = compile_ffmpeg(&project, &timeline, &metadata, &temporary)?;
    let result =
        runner.run_with_progress(&ffmpeg, &command, cancel, progress, Some(timeline.total));
    let process = match result {
        Ok(v) => v,
        Err(e) => {
            let _ = fs::remove_file(&temporary);
            return Err(e);
        }
    };
    if !process.status.success() {
        let _ = fs::remove_file(&temporary);
        return Err(VideoError::new(
            VideoErrorKind::ProcessFailed,
            format!("FFmpeg render failed: {}", process_detail(&process.stderr)),
        ));
    }
    let rendered =
        inspect_path(&temporary, relative.clone(), cancel, runner, &ffprobe).map_err(|e| {
            let _ = fs::remove_file(&temporary);
            e
        })?;
    crate::atomic_file::replace_file(&temporary, &output).map_err(|e| {
        let _ = fs::remove_file(&temporary);
        VideoError::new(
            VideoErrorKind::ProcessFailed,
            format!("could not finalize rendered video: {e}"),
        )
    })?;
    Ok(serde_json::json!({"status":"rendered","output_path":relative,"duration_seconds":rendered.duration_seconds,"resolution":{"width":rendered.width,"height":rendered.height},"file_size_bytes":rendered.file_size_bytes,"warnings":warnings}).to_string())
}

pub(crate) fn execute_with_cancel(
    name: &str,
    args: &Value,
    cancel: Option<CancellationToken>,
) -> Result<String, VideoError> {
    execute_with_cancel_and_progress(name, args, cancel, None)
}

pub(crate) fn execute_with_cancel_and_progress(
    name: &str,
    args: &Value,
    cancel: Option<CancellationToken>,
    progress: Option<CommandProgressCallback>,
) -> Result<String, VideoError> {
    match name {
        "inspect_media" => inspect_media(args, cancel.as_ref(), &SystemProcessRunner),
        "validate_video_project" => validate_project(args, cancel.as_ref(), &SystemProcessRunner),
        "render_video" => render_project(
            args,
            cancel.as_ref(),
            &SystemProcessRunner,
            progress.as_ref(),
        ),
        _ => Err(VideoError::new(
            VideoErrorKind::InvalidArguments,
            "unknown video tool",
        )),
    }
}

fn inspect_media_handler(args: &Value) -> Result<String, String> {
    execute_with_cancel("inspect_media", args, None).map_err(|e| e.message)
}
fn validate_handler(args: &Value) -> Result<String, String> {
    execute_with_cancel("validate_video_project", args, None).map_err(|e| e.message)
}
fn render_handler(args: &Value) -> Result<String, String> {
    execute_with_cancel("render_video", args, None).map_err(|e| e.message)
}

pub(crate) fn map_error_kind(kind: VideoErrorKind) -> super::ToolErrorKind {
    match kind {
        VideoErrorKind::InvalidArguments => super::ToolErrorKind::InvalidArguments,
        VideoErrorKind::MissingDependency => super::ToolErrorKind::UnavailableDependency,
        VideoErrorKind::ProcessFailed => super::ToolErrorKind::CommandFailed,
        VideoErrorKind::Cancelled => super::ToolErrorKind::Cancelled,
    }
}

#[cfg(test)]
#[path = "video_tests.rs"]
mod tests;
