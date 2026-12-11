//! Whether a query holds one statement only.

/// True when `sql` holds one statement: semicolons inside quotes and comments
/// do not count, and anything but whitespace or a comment after the
/// terminating `;` is a second statement.
pub(super) fn single_statement(sql: &str) -> bool {
    let mut chars = sql.chars().peekable();
    let mut ended = false;
    while let Some(ch) = chars.next() {
        if ended {
            if ch.is_whitespace() || ch == ';' {
                continue;
            }
            return false;
        }
        match ch {
            '\'' | '"' => {
                let quote = ch;
                loop {
                    match chars.next() {
                        None => return false,
                        Some(inner) if inner == quote => {
                            if chars.peek() == Some(&quote) {
                                chars.next();
                                continue;
                            }
                            break;
                        }
                        Some(_) => {}
                    }
                }
            }
            '-' if chars.peek() == Some(&'-') => {
                for inner in chars.by_ref() {
                    if inner == '\n' {
                        break;
                    }
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut closed = false;
                while let Some(inner) = chars.next() {
                    if inner == '*' && chars.peek() == Some(&'/') {
                        chars.next();
                        closed = true;
                        break;
                    }
                }
                if !closed {
                    return false;
                }
            }
            ';' => ended = true,
            _ => {}
        }
    }
    !sql.trim().is_empty()
}
