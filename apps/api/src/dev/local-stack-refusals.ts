import { panic } from "better-result";

import type { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";

// What the two preloads that keep the local test stack on this computer share:
// which addresses count as this computer, and the one owner of the refusals.

const LOOPBACK_IPV4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u;

/** URL parsing has already spelled every IPv4 form as four decimals. */
export const isLoopback = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "[::1]" ||
  hostname === "::1" ||
  LOOPBACK_IPV4.test(hostname);

/** Names a refused host to the stand-in and returns the caller's error. */
type Refuse = (host: string) => Promise<SafeOutboundFetchError>;

const FETCH_PRELOAD = "tests/local-stack-fetch.ts";
let owner: Refuse | undefined;

/** Takes the owner of the refusals; the fetch preload has to follow it. */
export const ownRefusals = (refuse: Refuse): void => {
  if (!process.execArgv.some((argument) => argument.endsWith(FETCH_PRELOAD))) {
    panic(`The local test stack also needs --preload ./src/${FETCH_PRELOAD}`);
  }
  owner = refuse;
};

export const refusalOwner = (): Refuse =>
  owner ??
  panic("The local test stack loads the stand-in before the fetch preload");
