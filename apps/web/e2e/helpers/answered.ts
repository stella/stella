import { expect, type Page } from "@playwright/test";

type AnsweredOptions = {
  method: string;
  path: string;
  timeout: number;
};

/**
 * Takes the step that sends a request and waits until the server has answered
 * it. A page can show a change before it is stored, so what it shows does not
 * prove that the next read finds the change.
 */
export const answered = async (
  page: Page,
  { method, path, timeout }: AnsweredOptions,
  step: () => Promise<unknown>,
) => {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === method &&
        new URL(candidate.url()).pathname.replace(/\/$/u, "") === path,
      { timeout },
    ),
    step(),
  ]);
  expect(response.ok(), `${method} ${path}`).toBe(true);
  return response;
};
