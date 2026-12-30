type Bars = {
  /** The navigation bar's height, from the top of the screen. */
  readonly headerHeight: number;
  readonly platform: string;
  readonly safeArea: { readonly bottom: number; readonly top: number };
};

/**
 * How much of a tab's page the bars cover. On an iPad the tab bar floats
 * under the navigation bar, and only the safe area counts it; on an iPhone
 * the page lies under the navigation bar alone, which the safe area leaves
 * out. Android's bars are not see-through: the page starts below them.
 */
export const barInsets = ({ headerHeight, platform, safeArea }: Bars) => ({
  bottom: safeArea.bottom,
  top: platform === "ios" ? Math.max(headerHeight, safeArea.top) : 0,
});
