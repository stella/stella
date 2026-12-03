/**
 * The value a profile's check passed, bound to that profile. Only the
 * reader's core and the path codec import this module (its ownership entry
 * keeps every other module off it), and no package entry exports it: the
 * entries export the type alone. It guards our own code against handing a
 * renderer a path no check passed; it does not try to stop code that
 * deliberately redefines what it is given.
 */
import { panic } from "better-result";

import type { ReadableProfile } from "./provision-citation-profile";

/** The token that makes a checked value; it never leaves this module. */
const MINT: unique symbol = Symbol("ProfileChecked");

// The readers the renderers use, set once by the class: they read the
// private fields directly, so no public member is in their path.
let valueOfChecked!: <T extends object>(
  checked: ProfileChecked<T>,
) => Readonly<T>;
let profileOfChecked!: (checked: ProfileChecked<object>) => ReadableProfile;
let madeByCheck!: (value: unknown) => value is ProfileChecked<object>;

/**
 * A value a profile's check passed: a frozen object holding a frozen copy
 * of the value and the profile that checked it. A spread, an object
 * literal, a branded value or a selection read from storage is not one.
 */
export class ProfileChecked<T extends object> {
  readonly #value: Readonly<T>;
  readonly #profile: ReadableProfile;

  static {
    valueOfChecked = (checked) => checked.#value;
    profileOfChecked = (checked) => checked.#profile;
    madeByCheck = (value): value is ProfileChecked<object> =>
      typeof value === "object" && value !== null && #value in value;
  }

  constructor(mint: typeof MINT, value: T, profile: ReadableProfile) {
    if (mint !== MINT) {
      panic("A profile-checked value is made only by its profile's check");
    }
    this.#value = Object.freeze(structuredClone(value));
    this.#profile = profile;
    Object.freeze(this);
  }

  /** The checked value: a frozen copy, so changing it changes nothing here. */
  get value(): Readonly<T> {
    return this.#value;
  }

  /** Whether `profile` is the one that checked it. */
  checkedBy(profile: ReadableProfile): boolean {
    return this.#profile === profile;
  }
}

Object.freeze(ProfileChecked.prototype);
Object.freeze(ProfileChecked);

/** Makes a checked value: for the reader's core and the path codec only. */
export const profileChecked = <T extends object>(
  profile: ReadableProfile,
  value: T,
): ProfileChecked<T> => new ProfileChecked(MINT, value, profile);

/**
 * Why a renderer refuses a path: another profile checked it, or no check
 * made it at all (a value forced past its type).
 */
export type NotCheckedByProfile = {
  reason: "checked-by-another-profile" | "not-checked";
};

/**
 * The checked value, where `profile`'s check made it, read from the private
 * fields: what a renderer renders, whatever was done to the object's public
 * members.
 */
export const checkedValueFor = <T extends object>(
  profile: ReadableProfile,
  checked: ProfileChecked<T>,
):
  | { ok: true; value: Readonly<T> }
  | { ok: false; refusal: NotCheckedByProfile } => {
  if (!madeByCheck(checked)) {
    return { ok: false, refusal: { reason: "not-checked" } };
  }
  return profileOfChecked(checked) === profile
    ? { ok: true, value: valueOfChecked(checked) }
    : { ok: false, refusal: { reason: "checked-by-another-profile" } };
};
