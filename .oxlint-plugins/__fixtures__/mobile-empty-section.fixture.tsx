// Passive regression fixture for
// `mobile-empty-section/mobile-empty-section`: under a heading, nothing to show takes
// one line.

import type { ReactNode } from "react";

type Part = (props: { children?: ReactNode; title?: string }) => ReactNode;

export const Crowded = ({
  EmptyCard,
  ListGroupHeader,
}: {
  EmptyCard: Part;
  ListGroupHeader: Part;
}) => (
  <>
    <ListGroupHeader>Tasks</ListGroupHeader>
    {/* oxlint-disable-next-line mobile-empty-section/mobile-empty-section -- a page's card in a section */}
    <EmptyCard title="No open tasks" />
  </>
);

export const Page = ({ EmptyCard }: { EmptyCard: Part }) => (
  // expect-clean: mobile-empty-section/mobile-empty-section
  <EmptyCard title="No open tasks" />
);
