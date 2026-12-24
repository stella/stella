import { expect } from "@playwright/test";

type ExpectRefusedOptions = {
  /** What was asked, for the message. */
  call: string;
  answer: { status: number; body: string };
  /** Without a session, without the right, or as if it did not exist. A
   * failing server or a malformed request refuses nothing. */
  status: 401 | 403 | 404;
  /** What the answer must not give away. */
  hides?: readonly string[];
};

/** The call was refused, for the reason the journey names. */
export const expectRefused = ({
  call,
  answer,
  status,
  hides = [],
}: ExpectRefusedOptions) => {
  expect(answer.status, `${call} answered ${answer.body}`).toBe(status);
  for (const name of hides) {
    expect(answer.body, call).not.toContain(name);
  }
};
