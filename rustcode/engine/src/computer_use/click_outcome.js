async function clickOutcome(needle) {
  const end = performance.now() + 10000;
  while (!document.body?.innerText.includes(needle)) {
    if (performance.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return true;
}
