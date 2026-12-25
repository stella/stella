import { panic } from "better-result";
import { expect, test } from "bun:test";

import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";
import {
  LazyKnowledgePublicFrame,
  loadHydratingFrame,
} from "@/routes/-knowledge-public-frame.lazy";

const knowledge = {
  options: { staticData: { appFrame: APP_FRAME_SCOPE.knowledge } },
};
const published = {
  options: { staticData: { appFrame: APP_FRAME_SCOPE.published } },
};

test("only a published page waits for the visitors' shell before it hydrates", async () => {
  const { preload } = LazyKnowledgePublicFrame;
  if (preload === undefined) {
    return panic("The shell must not be loaded with the page's entry.");
  }
  let asked = 0;
  LazyKnowledgePublicFrame.preload = async () => {
    asked += 1;
    await preload();
  };

  await loadHydratingFrame([{ options: {} }, knowledge]);
  expect(asked).toBe(0);

  await loadHydratingFrame([{ options: {} }, knowledge, published]);
  expect(asked).toBe(1);
});
