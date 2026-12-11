//! The top-level windows on screen and the apps they belong to.

use serde_json::{Value, json};
use std::ffi::c_void;
use std::path::Path;
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GWL_EXSTYLE, GetClassNameW, GetWindowLongW, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, HSTRING, PCWSTR, PWSTR};

/// Shell windows that are part of the desktop rather than an app.
const SHELL_CLASSES: [&str; 4] = [
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
];
/// The process that frames Store apps; the app itself owns a child window.
const FRAME_HOST: &str = "applicationframehost.exe";

/// One window as `computer_windows` lists it. Bounds are physical pixels
/// on the virtual screen, without the invisible resize border.
#[derive(Debug, Clone)]
pub struct Window {
    pub hwnd: HWND,
    pub window_id: u32,
    pub pid: i32,
    pub app: String,
    pub title: String,
    pub bounds: RECT,
}

impl Window {
    pub fn json(&self) -> Value {
        json!({
            "window_id": self.window_id,
            "pid": self.pid,
            "app": self.app,
            "title": self.title,
            "bounds": rect_json(self.bounds),
        })
    }
}

pub fn rect_json(rect: RECT) -> Value {
    json!({
        "x": rect.left,
        "y": rect.top,
        "width": rect.right - rect.left,
        "height": rect.bottom - rect.top,
    })
}

/// A window id as the tools carry it: the handle's low 32 bits, which are
/// all Windows uses.
pub fn window_id(hwnd: HWND) -> u32 {
    hwnd.0 as isize as u32
}

/// The windows on screen, front to back, without minimized, cloaked, tool
/// and shell windows or this worker's own.
pub fn windows() -> Vec<Window> {
    let mut handles: Vec<HWND> = Vec::new();
    // SAFETY: the callback only pushes into `handles`, which outlives the call.
    unsafe {
        let _ = EnumWindows(
            Some(collect),
            LPARAM(&mut handles as *mut Vec<HWND> as isize),
        );
    }
    let own = std::process::id() as i32;
    handles
        .into_iter()
        .filter_map(|hwnd| {
            let window = describe(hwnd)?;
            (window.pid != own).then_some(window)
        })
        .collect()
}

unsafe extern "system" fn collect(hwnd: HWND, list: LPARAM) -> BOOL {
    // SAFETY: `list` is the `Vec<HWND>` that `windows` and `app_child` pass.
    let list = unsafe { &mut *(list.0 as *mut Vec<HWND>) };
    list.push(hwnd);
    BOOL(1)
}

fn describe(hwnd: HWND) -> Option<Window> {
    // SAFETY: every call takes a window handle, which may be stale; a stale
    // handle makes them fail, not misbehave.
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return None;
        }
        if GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0 {
            return None;
        }
        let mut cloaked = 0u32;
        let cloaked_read = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            size_of::<u32>() as u32,
        );
        if cloaked_read.is_ok() && cloaked != 0 {
            return None;
        }
        if SHELL_CLASSES.contains(&class_name(hwnd).as_str()) {
            return None;
        }
        let title = title(hwnd);
        if title.is_empty() {
            return None;
        }
        let bounds = frame(hwnd)?;
        if bounds.right - bounds.left < 2 || bounds.bottom - bounds.top < 2 {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let mut pid = pid as i32;
        let mut image = image_path(pid);
        if image
            .as_deref()
            .and_then(|path| Path::new(path).file_name())
            .is_some_and(|name| name.eq_ignore_ascii_case(FRAME_HOST))
            && let Some(child) = app_child(hwnd, pid)
        {
            pid = child;
            image = image_path(pid);
        }
        let app = image.as_deref().map(display_name).unwrap_or_default();
        Some(Window {
            hwnd,
            window_id: window_id(hwnd),
            pid,
            app,
            title,
            bounds,
        })
    }
}

/// The window's visible frame, without the shadow and resize border.
pub fn frame(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    // SAFETY: `rect` is a RECT, the size DWMWA_EXTENDED_FRAME_BOUNDS writes.
    let framed = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut c_void,
            size_of::<RECT>() as u32,
        )
    };
    if framed.is_err() {
        // SAFETY: as above.
        unsafe { GetWindowRect(hwnd, &mut rect).ok()? };
    }
    Some(rect)
}

/// The window's full rectangle, borders included, as `PrintWindow` draws it.
pub fn outer(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    // SAFETY: `rect` is a live RECT.
    unsafe { GetWindowRect(hwnd, &mut rect).ok()? };
    Some(rect)
}

fn title(hwnd: HWND) -> String {
    // SAFETY: the buffer is as long as the length passed.
    unsafe {
        let length = GetWindowTextLengthW(hwnd);
        if length <= 0 {
            return String::new();
        }
        let mut buffer = vec![0u16; length as usize + 1];
        let copied = GetWindowTextW(hwnd, &mut buffer);
        String::from_utf16_lossy(&buffer[..copied.max(0) as usize])
    }
}

fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 128];
    // SAFETY: the buffer's length is passed with it.
    let copied = unsafe { GetClassNameW(hwnd, &mut buffer) };
    String::from_utf16_lossy(&buffer[..copied.max(0) as usize])
}

/// The Store app inside a frame window: the first child of another process.
fn app_child(frame: HWND, frame_pid: i32) -> Option<i32> {
    let mut children: Vec<HWND> = Vec::new();
    // SAFETY: the callback only pushes into `children`, which outlives the call.
    unsafe {
        let _ = EnumChildWindows(
            Some(frame),
            Some(collect),
            LPARAM(&mut children as *mut Vec<HWND> as isize),
        );
    }
    children.into_iter().find_map(|child| {
        let mut pid = 0u32;
        // SAFETY: `child` is a window handle.
        unsafe { GetWindowThreadProcessId(child, Some(&mut pid)) };
        let pid = pid as i32;
        (pid != 0 && pid != frame_pid).then_some(pid)
    })
}

/// The full path of a process's executable.
pub fn image_path(pid: i32) -> Option<String> {
    // SAFETY: the handle is closed before returning; the buffer's length is passed.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid as u32).ok()?;
        let mut buffer = vec![0u16; 1024];
        let mut length = buffer.len() as u32;
        let read = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut length,
        );
        let _ = CloseHandle(process);
        read.ok()?;
        Some(String::from_utf16_lossy(&buffer[..length as usize]))
    }
}

/// What an executable calls itself (its file description, such as
/// "Google Chrome"), or its file name without `.exe`.
pub fn display_name(path: &str) -> String {
    description(path).unwrap_or_else(|| {
        Path::new(path)
            .file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
            .unwrap_or_default()
    })
}

fn description(path: &str) -> Option<String> {
    let path = HSTRING::from(path);
    // SAFETY: the buffer is as large as the size Windows reported, and every
    // pointer VerQueryValueW returns points into it.
    unsafe {
        let size = GetFileVersionInfoSizeW(PCWSTR(path.as_ptr()), None);
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(
            PCWSTR(path.as_ptr()),
            None,
            size,
            data.as_mut_ptr() as *mut c_void,
        )
        .ok()?;
        let mut pointer: *mut c_void = std::ptr::null_mut();
        let mut length = 0u32;
        let translation = HSTRING::from("\\VarFileInfo\\Translation");
        let languages = if VerQueryValueW(
            data.as_ptr() as *const c_void,
            PCWSTR(translation.as_ptr()),
            &mut pointer,
            &mut length,
        )
        .as_bool()
            && length >= 4
        {
            let pair = std::slice::from_raw_parts(pointer as *const u16, 2);
            vec![(pair[0], pair[1]), (0x0409, 0x04B0)]
        } else {
            vec![(0x0409, 0x04B0), (0x0409, 0x04E4)]
        };
        for (language, codepage) in languages {
            let key = HSTRING::from(format!(
                "\\StringFileInfo\\{language:04x}{codepage:04x}\\FileDescription"
            ));
            if VerQueryValueW(
                data.as_ptr() as *const c_void,
                PCWSTR(key.as_ptr()),
                &mut pointer,
                &mut length,
            )
            .as_bool()
                && length > 1
            {
                let text = std::slice::from_raw_parts(pointer as *const u16, length as usize);
                let text = String::from_utf16_lossy(text);
                let text = text.trim_end_matches('\0').trim();
                if !text.is_empty() {
                    return Some(text.to_owned());
                }
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_executable_without_a_description_is_named_by_its_file() {
        assert_eq!(display_name("C:\\nowhere\\Tool.exe"), "Tool");
    }
}
