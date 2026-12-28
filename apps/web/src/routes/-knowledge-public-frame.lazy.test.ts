import { panic } from "better-result";
import { afterEach, expect, test } from "bun:test";

import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";
import {
  LazyKnowledgePublicFrame,
  loadHydratingFrame,
} from "@/routes/-knowledge-public-frame.lazy";

const shellPreload =
  LazyKnowledgePublicFrame.preload ??
  panic("The shell must not be loaded with the page's entry.");
afterEach(() => {
  LazyKnowledgePublicFrame.preload = shellPreload;
});

const knowledge = {
  options: { staticData: { appFrame: APP_FRAME_SCOPE.knowledge } },
};
const published = {
  options: { staticData: { appFrame: APP_FRAME_SCOPE.published } },
};

test("only a published page waits for the visitors' shell before it hydrates", async () => {
  let asked = 0;
  LazyKnowledgePublicFrame.preload = async () => {
    asked += 1;
    await shellPreload();
  };

  await loadHydratingFrame([{ options: {} }, knowledge]);
  expect(asked).toBe(0);

  await loadHydratingFrame([{ options: {} }, knowledge, published]);
  expect(asked).toBe(1);
});
