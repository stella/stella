import { isIPv6 } from "node:net";

const IPV6_GROUPS = 8;
/** A budget counts an IPv6 /64 as one caller. */
const IPV6_NETWORK_GROUPS = 4;

/** Groups in lower case and without leading zeros. */
const groupsIn = (part: string): string[] =>
  part === ""
    ? []
    : part
        .toLowerCase()
        .split(":")
        .map((group) => group.replace(/^0+(?=.)/u, ""));

/**
 * Who a budget counts an address as: an IPv6 address by its /64, an IPv4
 * address written as IPv6 as that IPv4 address, anything else as it is.
 */
export const normalizeRateLimitClientAddress = (identity: string): string => {
  if (!isIPv6(identity)) {
    return identity;
  }
  const zoneStart = identity.indexOf("%");
  const address = zoneStart === -1 ? identity : identity.slice(0, zoneStart);
  // A valid spelling may end in a dotted IPv4 address, which stands for the
  // last two groups. Their value only matters where it is the whole answer.
  const lastGroupStart = address.lastIndexOf(":") + 1;
  const lastGroup = address.slice(lastGroupStart);
  const dotted = lastGroup.includes(".") ? lastGroup : null;
  const [head = "", tail = ""] = (
    dotted === null ? address : `${address.slice(0, lastGroupStart)}0:0`
  ).split("::");
  const first = groupsIn(head);
  const last = groupsIn(tail);
  const groups = [
    ...first,
    ...Array.from(
      { length: IPV6_GROUPS - first.length - last.length },
      () => "0",
    ),
    ...last,
  ];
  if (
    groups.slice(0, 5).every((group) => group === "0") &&
    groups.at(5) === "ffff"
  ) {
    const ipv4 = groups.slice(6).map((group) => group.padStart(4, "0"));
    return dotted ?? [...Buffer.from(ipv4.join(""), "hex")].join(".");
  }
  const network = groups.slice(0, IPV6_NETWORK_GROUPS);
  // The rest supplies four trailing zero groups, so the trailing run is
  // always the longest; no earlier run can contain more than three zeros.
  while (network.at(-1) === "0") {
    network.pop();
  }
  return `${network.join(":")}::`;
};
