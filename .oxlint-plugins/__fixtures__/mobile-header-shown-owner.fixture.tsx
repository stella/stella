// Passive regression fixture for
// `mobile-header-shown-owner/mobile-header-shown-owner`: a screen never says
// for itself whether it has a header.

const ready = Boolean(globalThis.document);

// oxlint-disable-next-line mobile-header-shown-owner/mobile-header-shown-owner -- constant
export const shown = { headerShown: true };
// oxlint-disable-next-line mobile-header-shown-owner/mobile-header-shown-owner -- by state
export const byState = { headerShown: ready, title: "Task" };
// oxlint-disable-next-line mobile-header-shown-owner/mobile-header-shown-owner -- quoted key
export const quoted = { headerShown: false };
// expect-clean: mobile-header-shown-owner/mobile-header-shown-owner
export const titled = { headerBackVisible: false, title: "Task" };
