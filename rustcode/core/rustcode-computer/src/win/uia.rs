//! UI Automation: read one window's tree in a single cached request, and act
//! on its elements through their patterns, behind the user's windows.

use serde_json::Value;
use std::cell::OnceCell;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
};
use windows::Win32::UI::Accessibility::*;
use windows::core::BSTR;

const MAX_TEXT: usize = 160;
const MAX_VISITED: usize = 6000;
const MAX_DEPTH: usize = 48;
/// Containers that only add depth, listed only when they carry a name.
const QUIET: [&str; 3] = ["Pane", "Group", "Custom"];

thread_local! {
    static AUTOMATION: OnceCell<Result<IUIAutomation, String>> = const { OnceCell::new() };
}

/// This thread's UI Automation client, made on first use.
pub fn automation() -> Result<IUIAutomation, String> {
    AUTOMATION.with(|cell| {
        cell.get_or_init(|| {
            // SAFETY: COM is initialised once on this thread, before the
            // client is made; a second initialisation is harmless.
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("UI Automation is unavailable: {e}"))
            }
        })
        .clone()
    })
}

/// One element from a snapshot, kept for later actions.
#[derive(Clone)]
pub struct Element(IUIAutomationElement);

/// Walk one window and list its elements, each with a ref for later actions.
pub fn snapshot(
    hwnd: HWND,
    pid: i32,
    window_id: u32,
    max_elements: usize,
    query: Option<&str>,
) -> Result<(Value, Vec<Element>), String> {
    let automation = automation()?;
    // SAFETY: COM calls on this thread's client; failures come back as errors.
    let root = unsafe {
        let cache = automation.CreateCacheRequest().map_err(uia_error)?;
        for property in [
            UIA_ControlTypePropertyId,
            UIA_NamePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_HasKeyboardFocusPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_ValueValuePropertyId,
        ] {
            cache.AddProperty(property).map_err(uia_error)?;
        }
        cache.AddPattern(UIA_ValuePatternId).map_err(uia_error)?;
        cache.SetTreeScope(TreeScope_Subtree).map_err(uia_error)?;
        cache
            .SetTreeFilter(&automation.ControlViewCondition().map_err(uia_error)?)
            .map_err(uia_error)?;
        automation
            .ElementFromHandle(hwnd)
            .and_then(|element| element.BuildUpdatedCache(&cache))
            .map_err(|e| format!("Could not read that window: {e}"))?
    };
    let mut collector = crate::SnapshotCollector::new(max_elements, MAX_VISITED, query);
    let mut stack = vec![(root, 0usize)];
    while let Some((element, depth)) = stack.pop() {
        if !collector.begin_visit() {
            break;
        }
        // SAFETY: cached reads of an element built with the cache above.
        let (role, label, secure, value, enabled, focused, children) = unsafe {
            let role = element
                .CachedControlType()
                .map(|kind| role_name(kind.0))
                .unwrap_or("Unknown");
            let label = element.CachedName().ok().and_then(nonempty);
            let secure = element.CachedIsPassword().is_ok_and(|flag| flag.as_bool());
            let value = if secure {
                None
            } else {
                element
                    .GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .and_then(|pattern| pattern.CachedValue())
                    .ok()
                    .and_then(nonempty)
            };
            let enabled = element
                .CachedIsEnabled()
                .map_or(true, |flag| flag.as_bool());
            let focused = element
                .CachedHasKeyboardFocus()
                .is_ok_and(|flag| flag.as_bool());
            let children = if depth < MAX_DEPTH {
                cached_children(&element)
            } else {
                Vec::new()
            };
            (role, label, secure, value, enabled, focused, children)
        };
        let quiet = QUIET.contains(&role) && label.is_none() && value.is_none() && !secure;
        let child_depth = if quiet { depth } else { depth + 1 };
        collector.visit(
            crate::SnapshotNode {
                depth,
                role,
                label: label.as_deref(),
                value: value.as_deref(),
                secure,
                enabled,
                focused,
                quiet,
            },
            Element(element),
        );
        for child in children.into_iter().rev() {
            stack.push((child, child_depth));
        }
    }
    Ok(collector.finish(pid, window_id))
}

/// # Safety
/// `element` must have been built with a cache request whose scope covers
/// its children.
unsafe fn cached_children(element: &IUIAutomationElement) -> Vec<IUIAutomationElement> {
    // SAFETY: the caller's contract; a missing array means no children.
    unsafe {
        let Ok(array) = element.GetCachedChildren() else {
            return Vec::new();
        };
        let length = array.Length().unwrap_or(0);
        (0..length)
            .filter_map(|index| array.GetElement(index).ok())
            .collect()
    }
}

impl Element {
    /// Whether the element is still there, so a stale ref fails clearly.
    pub fn check(&self) -> Result<(), String> {
        // SAFETY: a live read on a COM element; a gone element fails.
        unsafe { self.0.CurrentProcessId() }
            .map(|_| ())
            .map_err(|_| "That element is gone; take a new computer_snapshot".to_owned())
    }

    /// Its rectangle on screen, in physical pixels.
    pub fn rect(&self) -> Option<RECT> {
        // SAFETY: a live read on a COM element.
        let rect = unsafe { self.0.CurrentBoundingRectangle() }.ok()?;
        (rect.right > rect.left && rect.bottom > rect.top).then_some(rect)
    }

    pub fn is_secure(&self) -> bool {
        // SAFETY: a live read on a COM element.
        unsafe { self.0.CurrentIsPassword() }.is_ok_and(|flag| flag.as_bool())
    }

    /// Press it the way a click would, through the first pattern it offers.
    /// `false` when it offers none.
    pub fn press(&self) -> Result<bool, String> {
        // SAFETY: COM calls on a live element; each pattern is used only
        // when the element hands it out.
        unsafe {
            if let Ok(pattern) = self
                .0
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            {
                return pattern.Invoke().map(|()| true).map_err(uia_error);
            }
            if let Ok(pattern) = self
                .0
                .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            {
                return pattern.Toggle().map(|()| true).map_err(uia_error);
            }
            if let Ok(pattern) = self
                .0
                .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )
            {
                return pattern.Select().map(|()| true).map_err(uia_error);
            }
            if let Ok(pattern) = self
                .0
                .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )
            {
                let expanded = pattern
                    .CurrentExpandCollapseState()
                    .is_ok_and(|state| state == ExpandCollapseState_Expanded);
                let done = if expanded {
                    pattern.Collapse()
                } else {
                    pattern.Expand()
                };
                return done.map(|()| true).map_err(uia_error);
            }
        }
        Ok(false)
    }

    /// Add `text` to an editable value, as typing at its end would. `false`
    /// when the element has no writable value.
    pub fn append_value(&self, text: &str) -> Result<bool, String> {
        // SAFETY: COM calls on a live element and its value pattern.
        unsafe {
            let Ok(pattern) = self
                .0
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            else {
                return Ok(false);
            };
            if pattern.CurrentIsReadOnly().is_ok_and(|flag| flag.as_bool()) {
                return Ok(false);
            }
            let current = pattern
                .CurrentValue()
                .map(|value| value.to_string())
                .unwrap_or_default();
            pattern
                .SetValue(&BSTR::from(format!("{current}{text}")))
                .map(|()| true)
                .map_err(uia_error)
        }
    }

    /// The element's own window, for controls that have one.
    pub fn native_window(&self) -> Option<HWND> {
        // SAFETY: a live read on a COM element.
        let hwnd = unsafe { self.0.CurrentNativeWindowHandle() }.ok()?;
        (!hwnd.is_invalid()).then_some(hwnd)
    }

    /// Scroll it through its scroll pattern; `false` when it has none.
    pub fn scroll(&self, dx: i32, dy: i32) -> Result<bool, String> {
        // SAFETY: COM calls on a live element and its scroll pattern.
        unsafe {
            let Ok(pattern) = self
                .0
                .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            else {
                return Ok(false);
            };
            for _ in 0..dy.unsigned_abs().min(50) {
                let amount = if dy > 0 {
                    ScrollAmount_SmallIncrement
                } else {
                    ScrollAmount_SmallDecrement
                };
                pattern
                    .Scroll(ScrollAmount_NoAmount, amount)
                    .map_err(uia_error)?;
            }
            for _ in 0..dx.unsigned_abs().min(50) {
                let amount = if dx > 0 {
                    ScrollAmount_SmallIncrement
                } else {
                    ScrollAmount_SmallDecrement
                };
                pattern
                    .Scroll(amount, ScrollAmount_NoAmount)
                    .map_err(uia_error)?;
            }
        }
        Ok(true)
    }
}

/// Whether a window is itself a password field, as a classic edit control can be.
pub fn window_is_password(hwnd: HWND) -> bool {
    let Ok(automation) = automation() else {
        return false;
    };
    // SAFETY: COM calls on this thread's client.
    unsafe {
        automation
            .ElementFromHandle(hwnd)
            .and_then(|element| element.CurrentIsPassword())
            .is_ok_and(|flag| flag.as_bool())
    }
}

/// Whether the element with keyboard focus, after the app came to the
/// front, is a password field.
pub fn focused_is_password() -> bool {
    let Ok(automation) = automation() else {
        return false;
    };
    // SAFETY: COM calls on this thread's client.
    unsafe {
        automation
            .GetFocusedElement()
            .and_then(|element| element.CurrentIsPassword())
            .is_ok_and(|flag| flag.as_bool())
    }
}

fn nonempty(value: BSTR) -> Option<String> {
    let value = value.to_string();
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if value.chars().count() <= MAX_TEXT {
        return Some(value.to_owned());
    }
    let mut cut: String = value.chars().take(MAX_TEXT).collect();
    cut.push('…');
    Some(cut)
}

fn uia_error(error: windows::core::Error) -> String {
    format!("UI Automation failed: {}", error.message())
}

/// The control type's name, as UI Automation's documentation spells it.
pub fn role_name(id: i32) -> &'static str {
    const NAMES: [&str; 41] = [
        "Button",
        "Calendar",
        "CheckBox",
        "ComboBox",
        "Edit",
        "Hyperlink",
        "Image",
        "ListItem",
        "List",
        "Menu",
        "MenuBar",
        "MenuItem",
        "ProgressBar",
        "RadioButton",
        "ScrollBar",
        "Slider",
        "Spinner",
        "StatusBar",
        "Tab",
        "TabItem",
        "Text",
        "ToolBar",
        "ToolTip",
        "Tree",
        "TreeItem",
        "Custom",
        "Group",
        "Thumb",
        "DataGrid",
        "DataItem",
        "Document",
        "SplitButton",
        "Window",
        "Pane",
        "Header",
        "HeaderItem",
        "Table",
        "TitleBar",
        "Separator",
        "SemanticZoom",
        "AppBar",
    ];
    usize::try_from(id - 50000)
        .ok()
        .and_then(|index| NAMES.get(index).copied())
        .unwrap_or("Unknown")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_types_are_named() {
        assert_eq!(role_name(UIA_ButtonControlTypeId.0), "Button");
        assert_eq!(role_name(UIA_EditControlTypeId.0), "Edit");
        assert_eq!(role_name(UIA_AppBarControlTypeId.0), "AppBar");
        assert_eq!(role_name(1), "Unknown");
    }

    #[test]
    fn uia_quiet_containers_do_not_hide_styled_items_or_mask_empty_trees() {
        let pane = role_name(UIA_PaneControlTypeId.0);
        let item = role_name(UIA_ListItemControlTypeId.0);
        assert!(QUIET.contains(&pane));
        assert!(!QUIET.contains(&item));

        let mut collector = crate::SnapshotCollector::new(12, MAX_VISITED, Some("Test"));
        assert!(collector.begin_visit());
        collector.visit(
            crate::SnapshotNode {
                depth: 0,
                role: role_name(UIA_WindowControlTypeId.0),
                label: Some("Fixture"),
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: false,
            },
            "win",
        );
        assert!(collector.begin_visit());
        collector.visit(
            crate::SnapshotNode {
                depth: 1,
                role: pane,
                label: None,
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: QUIET.contains(&pane),
            },
            "pane",
        );
        assert!(collector.begin_visit());
        collector.visit(
            crate::SnapshotNode {
                depth: 1,
                role: item,
                label: Some("𝑻𝒆𝒔𝒕"),
                value: None,
                secure: false,
                enabled: true,
                focused: false,
                quiet: false,
            },
            "styled",
        );
        let (answer, refs) = collector.finish(7, 9);
        assert_eq!(answer["count"], 1);
        assert_eq!(answer["tree_state"], "populated");
        assert_eq!(answer["elements"], "  [e1] ListItem \"𝑻𝒆𝒔𝒕\"");
        assert_eq!(refs, vec!["styled"]);
    }
}
