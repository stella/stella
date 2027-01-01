// Passive regression fixture for
// `mobile-header-items-owner/mobile-header-items-owner`: a sheet has its buttons
// on both systems.

const close = { label: "Close", type: "button" };

export const iosOnly = {
  // oxlint-disable-next-line mobile-header-items-owner/mobile-header-items-owner -- nothing on Android
  unstable_headerLeftItems: () => [close],
  // oxlint-disable-next-line mobile-header-items-owner/mobile-header-items-owner -- nothing on Android
  unstable_headerRightItems: () => [close],
};

export const both = {
  // expect-clean: mobile-header-items-owner/mobile-header-items-owner
  headerLeft: () => close,
};
