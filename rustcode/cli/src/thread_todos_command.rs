pub(super) fn run(id: &str, set: Option<&str>) -> Result<(), String> {
    let todos = set.map(parse_set).transpose()?;
    let result = rustcode::local_thread_todos(id, todos)?;
    let entries = result["todos"].as_array().ok_or("Missing to-do list")?;
    if entries.is_empty() {
        println!("No to-dos.");
    }
    for entry in entries {
        let content = entry["content"].as_str().unwrap_or_default();
        let status = match entry["status"].as_str() {
            Some("completed") => "[x]",
            Some("in_progress") => "[~]",
            Some("blocked") => "[!]",
            _ => "[ ]",
        };
        println!("{status} {content}");
    }
    Ok(())
}

fn parse_set(input: &str) -> Result<serde_json::Value, String> {
    if input.trim_start().starts_with('[') {
        return serde_json::from_str(input).map_err(|error| error.to_string());
    }
    let file = std::fs::File::open(input).map_err(|error| format!("{input}: {error}"))?;
    serde_json::from_reader(file).map_err(|error| format!("{input}: {error}"))
}
