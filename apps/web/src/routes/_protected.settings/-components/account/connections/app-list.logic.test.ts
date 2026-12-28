import { expect, test } from "bun:test";

import { appList } from "./app-list.logic";

const grant = {
  id: "a",
  clientName: "Claude",
  clientId: "client",
  clientIcon: null,
  clientUri: null,
  scopes: ["openid"],
  createdAt: "2026-01-01T00:00:00.000Z",
  referenceId: null,
  organizationName: null,
};

test("a registered name alone neither earns the product mark nor replaces its guide", () => {
  const unverified = { ...grant, id: "b", brand: null };
  const list = appList([grant, unverified], "Claude");
  expect(list.connected.map(([, group]) => group.brand)).toEqual([null, null]);
  expect(list.standard).toEqual(["claude"]);
});

test("only verified grants for one product share a row, with each grant kept separate", () => {
  const verified = { ...grant, id: "verified", brand: "claude" } as const;
  const second = { ...verified, id: "second", organizationName: "Oak" };
  const list = appList([grant, verified, second], "");
  expect(
    list.connected.map(([, group]) => [
      group.brand,
      group.grants.map((item) => item.id),
    ]),
  ).toEqual([
    [null, ["a"]],
    ["claude", ["verified", "second"]],
  ]);
  expect(list.standard).toEqual(["chatgpt"]);
  expect(appList([verified, second], "Oak").connected).toHaveLength(1);
});

test("developer products are searchable and an existing grant moves to the main list", () => {
  expect(appList([], "Claude Code").developer).toEqual(["claude_code"]);
  expect(appList([], "codex").developer).toEqual(["codex"]);
  const product = { ...grant, brand: "codex" } as const;
  const linked = appList([product], "Codex");
  expect(linked.connected.map(([, group]) => group.name)).toEqual(["Codex"]);
  expect(linked.developer).toEqual([]);
});
