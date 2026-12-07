export type InstallOffer = "installed" | "prompt" | "ios-hint" | "none";

export interface InstallFacts {
  standalone: boolean;
  ios: boolean;
  promptReady: boolean;
}

/** What the phone can do about installing this page, given what the browser offers. */
export function installOffer(facts: InstallFacts): InstallOffer {
  if (facts.standalone) return "installed";
  if (facts.promptReady) return "prompt";
  return facts.ios ? "ios-hint" : "none";
}

interface PromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice?: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let captured: PromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Catch the browser's install offer so Settings can show a button instead of a hint. */
export function captureInstallPrompt(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    captured = event as PromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    captured = null;
    installed = true;
    notify();
  });
}

export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const display = window.matchMedia?.("(display-mode: standalone)").matches ?? false;
  const ios = (window.navigator as { standalone?: boolean }).standalone === true;
  return display || ios || installed;
}

export function isIosBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

export function currentInstallOffer(): InstallOffer {
  return installOffer({ standalone: isStandalone(), ios: isIosBrowser(), promptReady: captured !== null });
}

export function subscribeInstallOffer(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Show the browser's install sheet; true when the person accepted it. */
export async function promptInstall(): Promise<boolean> {
  const event = captured;
  if (!event) return false;
  captured = null;
  notify();
  await event.prompt();
  const choice = await event.userChoice;
  return choice?.outcome === "accepted";
}
