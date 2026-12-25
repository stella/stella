// Passive regression fixture for `heading-owner/heading-owner`.

declare const title: string;

// A size or weight on a raw heading must be rejected.
export const _styledHeading = (
  // oxlint-disable-next-line heading-owner/heading-owner
  <h2 className="text-xl font-semibold">{title}</h2>
);

// expect-clean: heading-owner/heading-owner
export const _hiddenHeading = <h1 className="sr-only">{title}</h1>;
