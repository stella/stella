/**
 * The shared page reader's verdict that a publisher's answer is unusable, as
 * a failed cycle carries it. Only the API's unusable-answer owner makes one
 * (its ownership entry keeps every other module off this module), from the
 * page reader's own classification and nothing else. The cycle's entry
 * exports the verdict's type and its membership check: a value counts only
 * when the mint made it, so a cast, a copy or a value built on the class's
 * prototype does not.
 */
import { panic } from "better-result";

/** The token that makes a verdict; it never leaves this module. */
const MINT: unique symbol = Symbol("UnusableAnswer");

/** Every verdict the mint made, and nothing else. */
const MINTED = new WeakSet<object>();

/**
 * An answer the shared page reader read and classified as unusable, so the
 * same answer is expected next time. An object literal, a spread or a
 * branded value is not one.
 */
export class UnusableAnswer {
  readonly #verdict = "unusable";

  constructor(mint: typeof MINT) {
    if (mint !== MINT) {
      panic("An unusable-answer verdict is made only from the page reader's");
    }
    MINTED.add(this);
    Object.freeze(this);
  }

  /** What the page reader found the answer to be. */
  get verdict(): "unusable" {
    return this.#verdict;
  }
}

Object.freeze(UnusableAnswer.prototype);
Object.freeze(UnusableAnswer);

/** Makes the verdict: for the API's unusable-answer owner only. */
export const unusableAnswerVerdict = (): UnusableAnswer =>
  new UnusableAnswer(MINT);

/** Whether the mint made this value: the only way a verdict is graded. */
export const isUnusableAnswer = (value: unknown): value is UnusableAnswer =>
  typeof value === "object" && value !== null && MINTED.has(value);
