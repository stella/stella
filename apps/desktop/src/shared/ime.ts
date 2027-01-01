/**
 * Whether a keyboard event belongs to an active IME composition (including
 * WebKit's legacy keyCode 229 fallback during composition).
 */
export const isImeComposing = (event: KeyboardEvent): boolean =>
  event.isComposing || Reflect.get(event, "keyCode") === 229;
