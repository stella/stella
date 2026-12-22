import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useSkillFileDrafts } = await import("./use-skill-file-drafts");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const PATH = "references/notes.md";

const mount = (answers: { first: Promise<boolean>; later: boolean }) => {
  const sent: string[] = [];
  const { result } = renderHook(() =>
    useSkillFileDrafts(async ({ content }) => {
      sent.push(content);
      return sent.length === 1 ? await answers.first : answers.later;
    }),
  );
  const type = async (content: string) =>
    await act(async () => result.current.edit(PATH, content));
  return { result, sent, type };
};

test("the newest text is written last, whoever asks for the save", async () => {
  const first = Promise.withResolvers<boolean>();
  const { result, sent, type } = mount({ first: first.promise, later: true });
  await type("A");
  const settled = [result.current.settle()];
  await type("B");
  settled.push(result.current.settle());
  await type("C");
  settled.push(result.current.settle());
  expect(sent).toEqual(["A"]);

  first.resolve(true);
  await act(async () => {
    expect(await Promise.all(settled)).toEqual([true, true, true]);
  });
  expect(sent).toEqual(["A", "C"]);
  expect(result.current.drafts.size).toBe(0);
});

test("text that could not be saved stays, and is sent again when asked", async () => {
  const { result, sent, type } = mount({
    first: Promise.resolve(false),
    later: true,
  });
  await type("A");
  await act(async () => {
    expect(await result.current.settle()).toBe(false);
  });
  expect(result.current.drafts.get(PATH)).toBe("A");
  await act(async () => {
    expect(await result.current.settle()).toBe(true);
  });
  expect(sent).toEqual(["A", "A"]);
  expect(result.current.drafts.size).toBe(0);
});
