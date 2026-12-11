use std::future::Future;
use std::sync::LazyLock;

static SHARED_RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("rustcode-shared-rt")
        .enable_all()
        .build()
        .expect("failed to build shared tokio runtime")
});

/// Run an async future to completion from synchronous code without building a
/// new Tokio runtime on every call.
///
/// Inside a multi-threaded Tokio runtime, uses `tokio::task::block_in_place` on
/// the current handle. Outside any Tokio runtime, runs directly on the shared
/// multi-threaded runtime. Inside a `current_thread` Tokio runtime (such as a
/// default `#[tokio::test]`), hops onto a scoped thread backed by the shared
/// runtime so nested `block_on` never panics.
pub fn block_on_shared<F>(fut: F) -> F::Output
where
    F: Future + Send,
    F::Output: Send,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(|| handle.block_on(fut))
        }
        Ok(_) => std::thread::scope(|scope| {
            scope
                .spawn(|| SHARED_RUNTIME.block_on(fut))
                .join()
                .unwrap_or_else(|payload| std::panic::resume_unwind(payload))
        }),
        Err(_) => SHARED_RUNTIME.block_on(fut),
    }
}

#[cfg(test)]
mod tests {
    use super::block_on_shared;

    #[test]
    fn runs_outside_tokio_runtime() {
        let label = String::from("outside");
        let output = block_on_shared(async {
            let value = tokio::spawn(async { 42 }).await.unwrap();
            format!("{label}-{value}")
        });
        assert_eq!(output, "outside-42");
    }

    #[tokio::test]
    async fn runs_inside_current_thread_runtime() {
        let label = String::from("current-thread");
        let output = block_on_shared(async {
            let value = tokio::spawn(async { 7 }).await.unwrap();
            format!("{label}-{value}")
        });
        assert_eq!(output, "current-thread-7");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn runs_inside_multi_thread_runtime() {
        let label = String::from("multi-thread");
        let output = block_on_shared(async {
            let value = tokio::spawn(async { 99 }).await.unwrap();
            format!("{label}-{value}")
        });
        assert_eq!(output, "multi-thread-99");
    }
}
