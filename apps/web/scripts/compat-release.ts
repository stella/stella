import bcd from "@mdn/browser-compat-data" with { type: "json" };
import type {
  CompatStatement,
  Identifier as CompatIdentifier,
  SimpleSupportStatement,
  SupportStatement,
} from "@mdn/browser-compat-data";

import type {
  WebBrowser,
  WebBrowserMinimum,
} from "../src/lib/browser-support/browser-floor";

// The one reader of MDN compat data (a dependency of @stll/web): first
// releases for the browser floor (browser-range.ts), the built-API check
// (scripts/web-browser-api-check.ts) and the built-ins the boot gate's error
// classifier knows (newer-builtins.gen.json).

/** The compat data itself, for the built-API check's catalog. */
export const compatData = bcd;
export type { CompatIdentifier };

const supportStatements = (
  support: SupportStatement,
): SimpleSupportStatement[] =>
  Array.isArray(support) ? [...support] : [support];

const RELEASE = /^(?:≤)?(\d+(?:\.\d+)*)$/u;

/**
 * The first release with the API complete, unflagged and unprefixed, `false`
 * when none has it, `undefined` when the data does not say. A partial
 * implementation counts as none: the floor never rests on one.
 */
export const firstRelease = (
  support: SupportStatement | undefined,
): string | false | undefined => {
  if (support === undefined) {
    return undefined;
  }
  let first: string | undefined;
  let unknown = false;
  for (const statement of supportStatements(support)) {
    if (
      statement.flags !== undefined ||
      statement.prefix !== undefined ||
      statement.alternative_name !== undefined ||
      statement.version_removed !== undefined ||
      statement.partial_implementation === true
    ) {
      continue;
    }
    const added = statement.version_added;
    if (added === false || added === "preview") {
      continue;
    }
    const release = RELEASE.exec(added)?.[1];
    if (release === undefined) {
      unknown = true;
      continue;
    }
    if (first === undefined || compareVersions(release, first) < 0) {
      first = release;
    }
  }
  return first ?? (unknown ? undefined : false);
};

export const compareVersions = (left: string, right: string): number => {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

/** The compat entry at a dotted path (`api.URL.parse_static`), if any. */
const compatEntry = (path: string): CompatIdentifier | undefined => {
  const [root, group = "", ...keys] = path.split(".");
  let entry: CompatIdentifier | undefined;
  if (root === "api") {
    entry = bcd.api[group];
  } else if (root === "javascript") {
    entry = bcd.javascript[group];
  }
  for (const key of keys) {
    entry = entry?.[key];
  }
  return entry;
};

/** The first release of `browser` with the compat feature at `path`. */
export const compatRelease = (
  path: string,
  browser: WebBrowser,
): string | false | undefined =>
  firstRelease(compatEntry(path)?.__compat?.support[browser]);

const MEMBER = /^[A-Za-z][A-Za-z\d]*$/u;

/** The current release of `browser`, as the compat data records it. */
export const currentRelease = (browser: WebBrowser): string | undefined =>
  Object.entries(bcd.browsers[browser].releases)
    .filter(([, release]) => release.status === "current")
    .map(([version]) => version)
    .toSorted(compareVersions)
    .at(-1);

/**
 * A standard built-in some browser of `floor` lacks that the current release
 * of every supported browser ships: updating the browser brings it.
 * Engine-specific extras (Error.lineNumber) and anything a current browser
 * still lacks (or ships only in part) are no reason to update.
 */
const updateBrings = (
  compat: CompatStatement | undefined,
  floor: readonly WebBrowserMinimum[],
) => {
  if (
    compat?.status === undefined ||
    !compat.status.standard_track ||
    compat.status.deprecated
  ) {
    return false;
  }
  const first = (browser: WebBrowser) => firstRelease(compat.support[browser]);
  const newer = floor.some(({ browser, version }) => {
    const release = first(browser);
    return typeof release !== "string" || compareVersions(release, version) > 0;
  });
  const shippedEverywhere = floor.every(({ browser }) => {
    const release = first(browser);
    const current = currentRelease(browser);
    return (
      typeof release === "string" &&
      current !== undefined &&
      compareVersions(release, current) <= 0
    );
  });
  return newer && shippedEverywhere;
};

/**
 * The language built-ins newer than `floor` that the current release of
 * every supported browser ships, as `Owner` or a static `Owner.member`. The
 * boot gate's classifier reads an error naming one of them as missing, in a
 * browser that lacks it, as a browser too old for the app, so updating must
 * fix it. Prototype members are left out: an engine names a missing one
 * without its owner ("x.toHex is not a function"), which an object of any
 * library can produce.
 */
export const newerBuiltins = (
  floor: readonly WebBrowserMinimum[],
): string[] => {
  const builtins: CompatIdentifier = bcd.javascript["builtins"] ?? {};
  const found: string[] = [];
  for (const owner of Object.keys(builtins)) {
    const entry = builtins[owner];
    if (entry === undefined || !MEMBER.test(owner)) {
      continue;
    }
    if (updateBrings(entry.__compat, floor)) {
      found.push(owner);
      continue;
    }
    for (const member of Object.keys(entry)) {
      const compat = entry[member]?.__compat;
      if (member === owner || !MEMBER.test(member)) {
        continue;
      }
      // The specification anchors a prototype member at
      // `#sec-owner.prototype.member`.
      const onPrototype = (compat?.spec_url ?? "")
        .toString()
        .toLowerCase()
        .includes(`${owner.toLowerCase()}.prototype.`);
      if (!onPrototype && updateBrings(compat, floor)) {
        found.push(`${owner}.${member}`);
      }
    }
  }
  return found.toSorted();
};
