use std::sync::LazyLock;

static SHARED_HTTP_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(reqwest::Client::new);

/// Shared HTTP client reused across engine requests so TLS root certificates,
/// DNS resolution, and keep-alive connection pools are initialized once.
pub fn shared_http_client() -> &'static reqwest::Client {
    &SHARED_HTTP_CLIENT
}

#[cfg(test)]
mod tests {
    use super::shared_http_client;

    #[test]
    fn returns_the_same_client_instance() {
        assert!(std::ptr::eq(shared_http_client(), shared_http_client()));
    }
}
