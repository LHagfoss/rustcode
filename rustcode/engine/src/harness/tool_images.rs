//! Pictures a harness's tool call returned, such as an MCP tool's screenshot.
//! The live update carries them to the app as image blocks. The transcript
//! keeps each one as a stored image (`controller::attachments`) and the tool
//! message names the files, so a replay sends them back by `file://` URI and
//! the app reads them in chunks, on this computer or a paired one.
//!
//! | Where the harness puts it | Shape |
//! | --- | --- |
//! | `content` (Claude Code) | `{type: "content", content: {type: "image", data, mimeType}}` |
//! | `rawOutput.content` (an MCP result, Codex) | `{type: "image", data, mimeType}` |
//! | `rawOutput` items (a dynamic tool, Codex) | `{type: "inputImage", imageUrl: "data:…"}` |

use agent_client_protocol::schema::v1::{ContentBlock, ImageContent, ToolCallContent};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::path::Path;

/// Pictures one call keeps; the app shows at most this many too.
pub(super) const MAX_TOOL_IMAGES: usize = 8;

/// One picture as it arrived: its MIME type and base64 bytes.
#[derive(Debug, PartialEq, Eq)]
struct Picture {
    mime_type: String,
    data: String,
}

fn from_value(item: &Value) -> Option<Picture> {
    let text = |key: &str| item.get(key).and_then(Value::as_str);
    match text("type")? {
        "image" => Some(Picture {
            mime_type: text("mimeType")?.to_owned(),
            data: text("data")?.to_owned(),
        }),
        "inputImage" | "input_image" => {
            let url = text("imageUrl").or_else(|| text("image_url"))?;
            let (mime_type, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
            Some(Picture {
                mime_type: mime_type.to_owned(),
                data: data.to_owned(),
            })
        }
        _ => None,
    }
}

fn pictures(content: Option<&[ToolCallContent]>, raw: Option<&Value>) -> Vec<Picture> {
    let from_content = content.into_iter().flatten().filter_map(|item| match item {
        ToolCallContent::Content(content) => match &content.content {
            ContentBlock::Image(image) if !image.data.is_empty() => Some(Picture {
                mime_type: image.mime_type.clone(),
                data: image.data.clone(),
            }),
            _ => None,
        },
        _ => None,
    });
    let raw_items = raw
        .and_then(|raw| {
            raw.as_array()
                .or_else(|| raw.get("content").and_then(Value::as_array))
        })
        .into_iter()
        .flatten()
        .filter_map(from_value);
    from_content
        .chain(raw_items)
        .filter(|picture| crate::controller::image_extension(&picture.mime_type).is_some())
        .take(MAX_TOOL_IMAGES)
        .collect()
}

/// Keep the pictures a finished call returned, with `save` storing one
/// image's bytes under its extension, and answer the stored files' paths. A
/// picture that does not decode or cannot be stored is left out.
pub(super) fn keep(
    content: Option<&[ToolCallContent]>,
    raw: Option<&Value>,
    save: impl Fn(&[u8], &str) -> std::io::Result<std::path::PathBuf>,
) -> Vec<String> {
    pictures(content, raw)
        .into_iter()
        .filter_map(|picture| {
            let extension = crate::controller::image_extension(&picture.mime_type)?;
            let bytes = STANDARD.decode(picture.data.trim()).ok()?;
            let path = save(&bytes, extension).ok()?;
            Some(path.display().to_string())
        })
        .collect()
}

/// The image blocks a replayed call carries for its kept pictures: no bytes,
/// only the stored file's URI, which the app reads back.
pub(super) fn replay(paths: &[String]) -> Vec<ToolCallContent> {
    paths
        .iter()
        .filter_map(|path| {
            let mime = crate::controller::image_mime(Path::new(path))?;
            let image = ImageContent::new("", mime).uri(format!("file://{path}"));
            Some(ToolCallContent::from(ContentBlock::Image(image)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::schema::v1::TextContent;
    use serde_json::json;
    use std::cell::RefCell;

    const PNG: &str = "iVBORw0KGgo=";

    fn image(mime: &str) -> ToolCallContent {
        ToolCallContent::from(ContentBlock::Image(ImageContent::new(PNG, mime)))
    }

    #[test]
    fn content_and_raw_output_pictures_are_kept_and_text_is_not() {
        let content = vec![
            ToolCallContent::from(ContentBlock::Text(TextContent::new("shot"))),
            image("image/png"),
        ];
        let raw = json!({"content": [
            {"type": "text", "text": "x"},
            {"type": "image", "mimeType": "image/jpeg", "data": PNG},
        ]});
        let saved = RefCell::new(Vec::new());
        let paths = keep(Some(&content), Some(&raw), |bytes, extension| {
            saved
                .borrow_mut()
                .push((bytes.to_vec(), extension.to_owned()));
            Ok(std::path::PathBuf::from(format!(
                "/kept/{}.{extension}",
                saved.borrow().len()
            )))
        });
        assert_eq!(paths, ["/kept/1.png", "/kept/2.jpg"]);
        assert_eq!(saved.borrow()[0].0, STANDARD.decode(PNG).unwrap());
    }

    #[test]
    fn a_dynamic_tool_data_url_is_a_picture() {
        let raw =
            json!([{"type": "inputImage", "imageUrl": format!("data:image/png;base64,{PNG}")}]);
        assert_eq!(
            pictures(None, Some(&raw)),
            [Picture {
                mime_type: "image/png".to_owned(),
                data: PNG.to_owned()
            }]
        );
    }

    #[test]
    fn unsupported_undecodable_and_extra_pictures_are_left_out() {
        let mut content = vec![image("image/svg+xml")];
        content.extend((0..12).map(|_| image("image/png")));
        let paths = keep(Some(&content), None, |_, extension| {
            Ok(std::path::PathBuf::from(format!("/k.{extension}")))
        });
        assert_eq!(paths.len(), MAX_TOOL_IMAGES);
        let broken = vec![ToolCallContent::from(ContentBlock::Image(
            ImageContent::new("%%%", "image/png"),
        ))];
        assert!(keep(Some(&broken), None, |_, _| unreachable!()).is_empty());
    }

    #[test]
    fn a_replay_names_each_kept_file_without_its_bytes() {
        let blocks = replay(&["/kept/a.png".to_owned(), "/kept/notes.txt".to_owned()]);
        assert_eq!(blocks.len(), 1);
        let ToolCallContent::Content(content) = &blocks[0] else {
            panic!("an image block");
        };
        let ContentBlock::Image(image) = &content.content else {
            panic!("an image block");
        };
        assert_eq!(image.data, "");
        assert_eq!(image.mime_type, "image/png");
        assert_eq!(image.uri.as_deref(), Some("file:///kept/a.png"));
    }
}
