/**
 * The shared page reader's verdict that a publisher's answer is unusable, as
 * a failed cycle carries it. Only the API's unusable-answer owner imports
 * this module (its ownership entry keeps every other module off it), so the
 * verdict is made from the page reader's own classification and nothing
 * else; the cycle's types read the class alone. It guards our own code
 * against marking an answer unusable by hand; it does not try to stop code
 * that deliberately forces a value past its type.
 */
import { panic } from "better-result";

/** The token that makes a verdict; it never leaves this module. */
const MINT: unique symbol = Symbol("UnusableAnswer");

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
