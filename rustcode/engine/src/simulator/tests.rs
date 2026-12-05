use super::*;
use serde_json::json;

const UDID: &str = "3720D4A0-B8C5-4DAC-9425-6A4685BC533E";

fn input(value: serde_json::Value) -> Input {
    serde_json::from_value(value).expect("input parses")
}

#[test]
fn ids_name_their_platform() {
    assert_eq!(platform_of(UDID), Platform::Ios);
    assert_eq!(platform_of("emulator-5554"), Platform::Android);
    assert_eq!(platform_of("avd:Pixel_8"), Platform::Android);
    assert_eq!(platform_of("R58M123ABC"), Platform::Android);
    assert!(!ios::is_udid("3720D4A0-B8C5-4DAC-9425"));
}

#[test]
fn inputs_parse_from_the_panel_and_are_bounded_before_any_process_runs() {
    assert_eq!(
        input(json!({"action": "swipe", "x": 0.5, "y": 0.8, "endX": 0.5, "endY": 0.2})),
        Input::Swipe {
            x: 0.5,
            y: 0.8,
            end_x: 0.5,
            end_y: 0.2,
            duration_ms: None
        }
    );
    assert!(
        input(json!({"action": "long_press", "x": 0.1, "y": 0.1, "durationMs": 500}))
            .check()
            .is_ok()
    );
    assert!(
        input(json!({"action": "tap", "x": 1.5, "y": 0.5}))
            .check()
            .is_err()
    );
    assert!(
        input(json!({"action": "tap", "x": -0.1, "y": 0.5}))
            .check()
            .is_err()
    );
    assert!(
        input(
            json!({"action": "swipe", "x": 0, "y": 0, "endX": 1, "endY": 1, "durationMs": 60000})
        )
        .check()
        .is_err()
    );
    assert!(
        input(json!({"action": "type", "text": ""}))
            .check()
            .is_err()
    );
    let long = "a".repeat(MAX_TEXT_CHARS + 1);
    assert!(
        input(json!({"action": "type", "text": long}))
            .check()
            .is_err()
    );
    assert!(
        input(json!({"action": "key", "key": "f13"}))
            .check()
            .is_err()
    );
    assert!(
        input(json!({"action": "button", "button": "eject"}))
            .check()
            .is_err()
    );
    assert!(
        input(json!({"action": "button", "button": "home"}))
            .check()
            .is_ok()
    );
    assert!(serde_json::from_value::<Input>(json!({"action": "pinch"})).is_err());
}

#[test]
fn simctl_lists_only_available_ios_simulators() {
    let listed = json!({"devices": {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
            {"udid": UDID, "name": "iPhone 16 Pro", "state": "Booted", "isAvailable": true},
            {"udid": "11111111-2222-3333-4444-555555555555", "name": "iPad Air", "state": "Shutdown", "isAvailable": false}
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
            {"udid": "AAAAAAAA-2222-3333-4444-555555555555", "name": "Apple Watch", "state": "Shutdown"}
        ]
    }});
    assert_eq!(
        ios::parse_devices(&listed),
        vec![Device {
            id: UDID.into(),
            name: "iPhone 16 Pro".into(),
            platform: Platform::Ios,
            runtime: "iOS 18.2".into(),
            booted: true,
            physical: false,
        }]
    );
    assert_eq!(
        ios::runtime_label("com.apple.CoreSimulator.SimRuntime.iOS-26-0").as_deref(),
        Some("iOS 26.0")
    );
    assert_eq!(ios::parse_devices(&json!({})), vec![]);
}

#[test]
fn ios_inputs_land_in_points() {
    assert_eq!(ios::scale_for(1206), 3.0);
    assert_eq!(ios::scale_for(750), 2.0);
    assert_eq!(ios::scale_for(1640), 2.0);
    let size = (1206, 2622);
    let tap = ios::axe_args(UDID, size, &Input::Tap { x: 0.5, y: 0.5 }).unwrap();
    assert_eq!(tap, ["tap", "-x", "201", "-y", "437", "--udid", UDID]);
    let typed = ios::axe_args(
        UDID,
        size,
        &Input::Type {
            text: "-v hi".into(),
        },
    )
    .unwrap();
    assert_eq!(typed, ["type", "--udid", UDID, "--", "-v hi"]);
    let key = ios::axe_args(
        UDID,
        size,
        &Input::Key {
            key: "return".into(),
        },
    )
    .unwrap();
    assert_eq!(key, ["key", "40", "--udid", UDID]);
    let edge = ios::axe_args(UDID, size, &Input::Tap { x: 1.0, y: 1.0 }).unwrap();
    assert_eq!(edge[2], "401");
    assert!(
        ios::axe_args(
            UDID,
            size,
            &Input::Button {
                button: "back".into()
            }
        )
        .unwrap_err()
        .contains("Android")
    );
}

#[test]
fn adb_lists_ready_devices_and_avds() {
    let devices = "* daemon started successfully\nList of devices attached\nemulator-5554\tdevice\nR58M123ABC\tunauthorized\nemulator-5556\toffline\n\n";
    assert_eq!(android::parse_adb_devices(devices), vec!["emulator-5554"]);
    let avds = "INFO    | Storing crashdata in: /tmp/x\nPixel_8_API_35\nMedium_Phone\n";
    assert_eq!(
        android::parse_avds(avds),
        vec!["Pixel_8_API_35", "Medium_Phone"]
    );
}

#[test]
fn android_inputs_land_in_pixels_and_text_is_quoted_for_the_device_shell() {
    let size = (1080, 2400);
    assert_eq!(
        android::input_args(size, &Input::Tap { x: 0.5, y: 0.25 }).unwrap(),
        ["tap", "540", "600"]
    );
    assert_eq!(
        android::input_args(
            size,
            &Input::Button {
                button: "back".into()
            }
        )
        .unwrap(),
        ["keyevent", "KEYCODE_BACK"]
    );
    assert_eq!(
        android::input_text("it's a $test").unwrap(),
        "'it'\\''s%sa%s$test'"
    );
    assert!(android::input_text("héllo").is_err());
}

#[test]
fn frames_fit_the_wire_and_keep_the_device_size() {
    assert_eq!(frames::fitted(1206, 2622), (540, 1174));
    assert_eq!(frames::fitted(2622, 1206), (1174, 540));
    assert_eq!(frames::fitted(320, 480), (320, 480));
    let mut png = Vec::new();
    image::RgbImage::from_pixel(1080, 2400, image::Rgb([10, 20, 30]))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let frame = frames::encode(&png).unwrap();
    assert_eq!((frame.pixel_width, frame.pixel_height), (1080, 2400));
    assert_eq!((frame.width, frame.height), (540, 1200));
    assert_eq!(frame.mime_type, "image/jpeg");
    assert!(frames::encode(b"not a png").is_err());
}
