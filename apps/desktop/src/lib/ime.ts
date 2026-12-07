/**
 * A keydown the user's input method is composing with: Enter and Escape confirm or cancel the
 * composition and a letter is part of it, so it is not a shortcut. WebKit and WebView2 report
 * composition only through the legacy `keyCode` 229 on some keys, so both are read.
 */
export interface ImeEventLike {
  isComposing?: boolean;
  keyCode?: number;
}

export function isImeEvent(event: ImeEventLike): boolean {
  return event.isComposing === true || event.keyCode === 229;
}
