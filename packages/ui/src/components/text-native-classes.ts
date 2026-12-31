/** `text-` utilities that set a size, alignment or wrapping, not a colour. */
const NOT_A_COLOUR =
  /^text-(?:\d*xs|desc|sm|base|lg|\d*xl|\[|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)/u;

/**
 * `classes` with the foreground colour first, unless they name a colour of
 * their own. Both would be one utility, and the stylesheet orders utilities
 * by name, so `text-foreground` would otherwise win over `text-destructive`
 * whatever order they were written in.
 */
export const withNativeTextForeground = (classes: string): string =>
  classes
    .split(/\s+/u)
    .some((name) => name.startsWith("text-") && !NOT_A_COLOUR.test(name))
    ? classes
    : `text-foreground ${classes}`;
