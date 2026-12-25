/** Loads the page on screen again as a new document. */
export const reloadDocument = (): void => {
  window.location.reload();
};

/** Loads `href` as a new document in place of this one. */
export const startDocument = (href: string): void => {
  const target = new URL(href, window.location.href);
  const current = new URL(window.location.href);
  if (target.hash === "" && target.href !== current.href) {
    window.location.replace(target);
    return;
  }
  // An address that differs only by its fragment scrolls instead of loading.
  window.history.replaceState(null, "", target);
  reloadDocument();
};

/** {@link startDocument} for whoever has nothing left to do in this one. */
export const openDocument = async (href: string): Promise<never> => {
  startDocument(href);
  return await new Promise<never>(() => {
    // The next document replaces the page first.
  });
};
