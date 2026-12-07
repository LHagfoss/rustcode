// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    rustcode_desktop_lib::prepare_process();
    rustcode_desktop_lib::run()
}
