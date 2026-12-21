use super::Op;
use base64::Engine as _;
use serde_json::{Value, json};

pub const READ_ONLY: &str = "Input and app launching are not supported on GNOME or KDE Wayland yet. Desktop access is read-only.";

pub fn check(op: &Op) -> Result<(), String> {
    match op {
        Op::Status
        | Op::RequestPermissions
        | Op::Windows
        | Op::App { .. }
        | Op::Snapshot { .. }
        | Op::Screenshot { .. }
        | Op::ScreenshotRegion { .. } => Ok(()),
        _ => Err(READ_ONLY.into()),
    }
}

pub fn capture(max_side: u32, region: Option<[u32; 4]>) -> Result<Value, String> {
    let output = rustcode_command::hidden_command("/usr/bin/python3")
        .args(["-I", "-c", include_str!("portal.py")])
        .arg(std::process::id().to_string())
        .output()
        .map_err(|e| format!("Wayland capture requires system Python 3 and PyGObject: {e}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(if detail.trim().is_empty() {
            "Window sharing timed out or stopped. Choose one window in the system picker.".into()
        } else {
            detail.trim().chars().take(500).collect()
        });
    }
    encode(&output.stdout, max_side, region)
}

fn encode(bytes: &[u8], max_side: u32, region: Option<[u32; 4]>) -> Result<Value, String> {
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|e| format!("Invalid PipeWire frame: {e}"))?
        .into_rgba8();
    let bounds = super::Rect {
        x: 0,
        y: 0,
        width: image.width() as i32,
        height: image.height() as i32,
    };
    let mut shot = super::x11::finish_shot(image, bounds, max_side)?;
    crate::region::crop(&mut shot.png, &mut shot.width, &mut shot.height, region)?;
    let mut result = json!({
        "source":"user_selected_window",
        "note":"The system picker supplied this window. Its identity cannot be verified against the requested app.",
        "width":shot.width,"height":shot.height,
        "data":base64::engine::general_purpose::STANDARD.encode(&shot.png)
    });
    if let Some(region) = region {
        result["region"] = json!(region);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_reads_are_allowed() {
        assert!(check(&Op::Windows).is_ok());
        assert!(
            check(&Op::Screenshot {
                pid: 1,
                window_id: 2,
                max_side: None
            })
            .is_ok()
        );
        for op in [
            Op::Key {
                pid: 1,
                window_id: None,
                key: "Enter".into(),
                foreground: true,
            },
            Op::Open(Default::default()),
            Op::DragEnd { drop: false },
        ] {
            assert_eq!(check(&op).unwrap_err(), READ_ONLY);
        }
    }

    #[test]
    fn picker_output_does_not_claim_a_pid_or_window_id() {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::RgbaImage::new(40, 20)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let value = encode(bytes.get_ref(), 40, Some([0, 0, 50, 100])).unwrap();
        assert_eq!(value["width"], 20);
        assert!(value.get("pid").is_none() && value.get("window_id").is_none());
        assert!(encode(b"invalid", 40, None).is_err());
    }
}
