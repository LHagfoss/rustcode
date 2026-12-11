import { readFlag, writeFlag } from "./storage";

const KEY = "rustcode.richComposer";
const EVENT = "rustcode:rich-composer";

/** The composer draws Markdown as it is typed, until the user turns it off (Settings › Chat). */
export const RICH_COMPOSER_DEFAULT = true;

export function richComposerEnabled(): boolean {
  return readFlag(KEY, RICH_COMPOSER_DEFAULT);
}

export function setRichComposer(on: boolean) {
  writeFlag(KEY, on);
  window.dispatchEvent(new Event(EVENT));
}

export function onRichComposerChange(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
