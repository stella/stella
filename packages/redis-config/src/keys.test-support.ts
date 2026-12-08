import { panic } from "better-result";

import { type CoordinationKey, keyAclGrants } from "./keys";
import { matchesValkeyGlob } from "./valkey-glob.test-support";

const GRANTED_KEY_PATTERNS = keyAclGrants().map(({ pattern }) => pattern);

/** Whether a name is one the key registry grants, so a built key. */
const isGrantedKey = (name: string): name is CoordinationKey =>
  GRANTED_KEY_PATTERNS.some((pattern) => matchesValkeyGlob(pattern, name));

/**
 * A key the code under test built and handed to Valkey inside a script's
 * arguments, read back so a test can inspect it. Only a name the registry
 * grants passes, so a test cannot mint a key outside it.
 */
export const observedCoordinationKey = (name: string): CoordinationKey =>
  isGrantedKey(name)
    ? name
    : panic(`${name} is not a key the Valkey registry grants`);
