use super::ToolFenceCounter;

#[test]
fn survives_chunk_boundaries() {
    let mut counter = ToolFenceCounter::default();
    assert_eq!(counter.push("some text ``"), 0);
    assert_eq!(counter.push("`to"), 0);
    assert_eq!(counter.push("ol\n{\"name\": \"grep\"}"), 1);
    assert_eq!(counter.push("```tool\n{}\n```\n```tool\n{}"), 3);
    assert_eq!(counter.push(" and then I will check the results"), 3);
}
