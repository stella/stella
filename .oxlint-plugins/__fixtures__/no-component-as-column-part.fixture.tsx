// Passive regression fixture for
// `no-component-as-column-part/no-component-as-column-part`.

const ReviewCell = () => <span>Review</span>;
const renderReview = () => <ReviewCell />;

export const _byName = {
  // oxlint-disable-next-line no-component-as-column-part/no-component-as-column-part
  cell: ReviewCell,
};
// expect-clean: no-component-as-column-part/no-component-as-column-part
export const _written = { cell: () => <ReviewCell />, header: renderReview };
