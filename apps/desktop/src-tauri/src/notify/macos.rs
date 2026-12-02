use std::{
    ffi::{c_char, CStr, CString},
    sync::OnceLock,
};

use tauri::AppHandle;

static APP: OnceLock<AppHandle> = OnceLock::new();

extern "C" {
    fn rustcode_notifications_register(open: extern "C" fn(*const c_char));
    fn rustcode_notifications_show(
        title: *const c_char,
        body: *const c_char,
        thread: *const c_char,
    ) -> bool;
}

pub fn register(app: &AppHandle) {
    if APP.set(app.clone()).is_ok() {
        unsafe { rustcode_notifications_register(open) };
    }
}

extern "C" fn open(thread: *const c_char) {
    if let Some(app) = APP.get() {
        let thread = unsafe { CStr::from_ptr(thread) }
            .to_string_lossy()
            .into_owned();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || super::open_thread(&handle, thread));
    }
}

pub(super) fn show(title: &str, body: &str, thread: &str) -> Result<(), String> {
    let c_string = |value: &str| CString::new(value.replace('\0', "�")).unwrap();
    let (title, body, thread) = (c_string(title), c_string(body), c_string(thread));
    if unsafe { rustcode_notifications_show(title.as_ptr(), body.as_ptr(), thread.as_ptr()) } {
        Ok(())
    } else {
        Err("macOS notifications require the RustCode app bundle.".into())
    }
}
