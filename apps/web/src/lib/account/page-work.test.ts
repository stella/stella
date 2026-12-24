import { expect, test } from "bun:test";

import {
  duringPageWork,
  isPageStoring,
  pageWorkFailures,
  pageWorkSettled,
  pageWorkUnderWay,
} from "@/lib/account/page-work";

const never = () => new AbortController().signal;

test("work counts until it settles, whichever way", async () => {
  const saved = Promise.withResolvers<string>();
  const saving = duringPageWork("write", async () => await saved.promise);
  const refused = Promise.withResolvers<string>();
  const uploading = duringPageWork("upload", async () => await refused.promise);
  expect(pageWorkUnderWay()).toEqual(new Set(["write", "upload"]));

  saved.resolve("saved");
  expect(await saving).toBe("saved");
  expect(pageWorkUnderWay()).toEqual(new Set(["upload"]));

  refused.reject(new TypeError("refused"));
  expect(await uploading.catch((error: unknown) => error)).toBeInstanceOf(
    TypeError,
  );
  expect(pageWorkUnderWay()).toEqual(new Set());
});

test("a file prepared for the disk stores nothing, and loses nothing", async () => {
  const before = pageWorkFailures();
  const file = Promise.withResolvers<undefined>();
  const preparing = duringPageWork("download", async () => await file.promise);
  expect(pageWorkUnderWay()).toEqual(new Set(["download"]));
  expect(isPageStoring()).toBe(false);
  file.reject(new TypeError("refused"));
  expect(await preparing.catch((error: unknown) => error)).toBeInstanceOf(
    TypeError,
  );
  expect(pageWorkFailures()).toBe(before);

  const answer = Promise.withResolvers<undefined>();
  const saving = duringPageWork("write", async () => await answer.promise);
  expect(isPageStoring()).toBe(true);
  answer.reject(new TypeError("refused"));
  expect(await saving.catch((error: unknown) => error)).toBeInstanceOf(
    TypeError,
  );
  expect(pageWorkFailures()).toBe(before + 1);
});

test("a step that follows an answer is waited for as well", async () => {
  const steps: string[] = [];
  const first = Promise.withResolvers<undefined>();
  const upload = async () => {
    await duringPageWork("write", async () => await first.promise);
    steps.push("prepared");
    await duringPageWork("upload", async () => {
      await Promise.resolve();
      steps.push("sent");
    });
  };
  const running = upload();
  const settled = pageWorkSettled(never()).then(() => steps.push("settled"));
  first.resolve(undefined);
  await Promise.all([running, settled]);
  expect(steps).toEqual(["prepared", "sent", "settled"]);
});

test("whoever stops waiting leaves the work under way", async () => {
  const answer = Promise.withResolvers<undefined>();
  const work = duringPageWork("write", async () => await answer.promise);
  const waiting = new AbortController();
  const settled = pageWorkSettled(waiting.signal);
  waiting.abort();
  await settled;
  expect(pageWorkUnderWay()).toEqual(new Set(["write"]));
  answer.resolve(undefined);
  await work;
});
