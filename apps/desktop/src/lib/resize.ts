// A ResizeObserver whose callback runs on the next animation frame, once per
// frame. Writing state (and so layout) inside the observer's own callback is
// what raises "ResizeObserver loop completed with undelivered notifications":
// the write resizes observed elements again within the same delivery.

type Listener = (entry?: ResizeObserverEntry) => void;

const listeners = new WeakMap<Element, Set<Listener>>();
const pending = new Map<Element, ResizeObserverEntry>();
let sharedObserver: ResizeObserver | null = null;
let sharedCtor: typeof ResizeObserver | null = null;
let flushFrame = 0;

function flushPending() {
  flushFrame = 0;
  const batch = Array.from(pending.entries());
  pending.clear();
  for (const [el, entry] of batch) {
    const set = listeners.get(el);
    if (!set) continue;
    for (const fn of set) fn(entry);
  }
}

function getSharedObserver(): ResizeObserver {
  if (!sharedObserver || sharedCtor !== ResizeObserver) {
    sharedCtor = ResizeObserver;
    sharedObserver = new ResizeObserver((entries) => {
      for (const entry of entries) pending.set(entry.target, entry);
      if (!flushFrame) flushFrame = requestAnimationFrame(flushPending);
    });
  }
  return sharedObserver;
}

export function observeSize(el: Element, onResize: Listener): () => void {
  const observer = getSharedObserver();
  let set = listeners.get(el);
  if (!set) {
    set = new Set();
    listeners.set(el, set);
    observer.observe(el);
  }
  set.add(onResize);
  return () => {
    const current = listeners.get(el);
    if (!current) return;
    current.delete(onResize);
    if (current.size === 0) {
      listeners.delete(el);
      pending.delete(el);
      observer.unobserve(el);
    }
  };
}
