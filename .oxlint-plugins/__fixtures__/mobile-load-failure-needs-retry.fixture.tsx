// Passive regression fixture for
// `mobile-load-failure-needs-retry/mobile-load-failure-needs-retry`: a failed
// load is never the end of the road.

import type { ReactNode } from "react";

type Part = (props: {
  children?: ReactNode;
  onPress?: () => void;
  onRetry?: () => void;
  title?: string;
}) => ReactNode;

export const Failures = ({
  Card,
  Line,
  reload,
  retryButton,
  t,
}: {
  Card: Part;
  Line: Part;
  reload: () => void;
  retryButton: () => ReactNode;
  t: (key: string) => string;
}) => {
  const alone = (
    // oxlint-disable-next-line mobile-load-failure-needs-retry/mobile-load-failure-needs-retry -- nothing to press
    <Line>{t("loadFailed")}</Line>
  );
  const inGroup = (
    <>
      <Line>1</Line>
      {/* oxlint-disable-next-line mobile-load-failure-needs-retry/mobile-load-failure-needs-retry -- nothing to press beside it */}
      <Line>{t("tasks.loadOneFailed")}</Line>
    </>
  );
  // expect-clean: mobile-load-failure-needs-retry/mobile-load-failure-needs-retry
  const card = <Card onRetry={reload} title={t("loadFailed")} />;
  const beside = (
    <Line>
      {t("loadMoreFailed")}
      {retryButton()}
    </Line>
  );
  return [alone, inGroup, card, beside];
};
