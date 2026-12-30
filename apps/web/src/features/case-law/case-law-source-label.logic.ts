import type { CaseLawSourceHealth } from "@/features/case-law/components/case-law-health-signal";

/** Only regularly checked sources belong in the recent-check denominator. */
const REGULAR_CHECKS = {
  current: true,
  delayed: true,
  disabled: false,
  failing: true,
  "not-run": true,
  "on-request": false,
  snapshot: false,
  stalled: true,
  unknown: true,
} as const satisfies Record<CaseLawSourceHealth["state"], boolean>;

export const isRegularlyCheckedSource = ({
  health,
}: {
  health: CaseLawSourceHealth;
}) => REGULAR_CHECKS[health.state];

type LabelledSource = {
  adapterKey: string;
  /** The publisher as it names itself. */
  name: string;
  publicHomeUrl: string;
};

/**
 * What tells a source apart from the others listed beside it, keyed by
 * adapter key: null for a source whose name is unique among them, otherwise
 * the host of its public home.
 *
 * Sources are named by their publisher, and one publisher can feed several
 * (a court's decision database and its official collection), so a list that
 * only printed names would show the same court twice with two different
 * states and leave the reader to guess which is which.
 */
export const caseLawSourceQualifiers = (
  sources: readonly LabelledSource[],
): ReadonlyMap<string, string | null> => {
  const named = new Map<string, number>();
  for (const { name } of sources) {
    named.set(name, (named.get(name) ?? 0) + 1);
  }
  return new Map(
    sources.map(({ adapterKey, name, publicHomeUrl }) => [
      adapterKey,
      (named.get(name) ?? 0) > 1 ? hostOf(publicHomeUrl) : null,
    ]),
  );
};

/** The address without its scheme and a leading `www.`; the URL itself when unparsable. */
const hostOf = (url: string): string =>
  URL.parse(url)?.host.replace(/^www\./u, "") ?? url;
