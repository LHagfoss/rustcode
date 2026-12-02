fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/notify/macos.m");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        cc::Build::new()
            .file("src/notify/macos.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("rustcode_macos_notifications");
    }
    tauri_build::build()
}
