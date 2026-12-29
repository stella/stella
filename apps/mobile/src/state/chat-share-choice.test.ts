import { expect, test } from "bun:test";

import {
  audienceChanged,
  chooseRole,
  confirmationMessage,
  confirmShare,
  multipleMatters,
  sameName,
} from "./chat-share-choice";

const person = { userId: "a", name: "Alex Reed", email: "alex@example.test" };
test("choosing a matter role always waits for confirmation, including a change on an already shared chat", () => {
  for (const role of ["view", "cowork"] as const) {
    for (const before of [null, "view", "cowork"] as const) {
      expect(chooseRole({ type: "matter", role: before }, role)).toEqual(
        before === role ? { close: true } : { next: { type: "confirm", role } },
      );
    }
    expect(confirmShare({ type: "confirm", role })).toEqual({
      type: "shareWithMatter",
      role,
    });
  }
});
test("a new person's role stays local until Share, an existing role changes for that person alone", () => {
  expect(
    chooseRole(
      { type: "add", person, showEmail: true, role: "view" },
      "cowork",
    ),
  ).toEqual({
    next: { type: "add", person, showEmail: true, role: "cowork" },
  });
  expect(confirmShare({ type: "add", person, role: "cowork" })).toEqual({
    type: "addMember",
    userId: "a",
    role: "cowork",
  });
  expect(
    chooseRole({ type: "person", person, role: "view" }, "cowork"),
  ).toEqual({
    change: { type: "changeMemberRole", userId: "a", role: "cowork" },
  });
});
test("count hidden matters and report changes to the audience after a grant", () => {
  const a = { id: "a", name: "Lease", color: null };
  const b = { id: "b", name: "Appeal", color: null };
  const before = { visible: [a, b], unavailableCount: 0 };
  expect(confirmationMessage("cowork", undefined)).toBe(
    "confirmAllMattersCowork",
  );
  expect(
    confirmationMessage("cowork", { visible: [a], unavailableCount: 0 }),
  ).toBe("confirmMatterCowork");
  expect(confirmationMessage("cowork", before)).toBe("confirmMattersCowork");
  expect(confirmationMessage("view", undefined)).toBe("confirmAllMatters");
  expect(
    confirmationMessage("view", { visible: [], unavailableCount: 1 }),
  ).toBe("confirmAllMatters");
  expect(
    confirmationMessage("view", { visible: [a], unavailableCount: 0 }),
  ).toBe("confirmMatter");
  expect(
    confirmationMessage("view", { visible: [a], unavailableCount: 1 }),
  ).toBe("confirmMatters");
  expect(multipleMatters({ visible: [a], unavailableCount: 1 })).toBe(true);
  expect(multipleMatters({ visible: [a], unavailableCount: 0 })).toBe(false);
  expect(
    audienceChanged(before, { visible: [b, a], unavailableCount: 0 }),
  ).toBe(false);
  expect(audienceChanged(before, { visible: [a], unavailableCount: 1 })).toBe(
    true,
  );
  expect(
    audienceChanged(before, { visible: [a, b], unavailableCount: 1 }),
  ).toBe(true);
  expect(audienceChanged(before, undefined)).toBe(false);
});
test("only other people with the same name call for an email", () => {
  expect(sameName([person], person)).toBe(false);
  expect(
    sameName([person, { ...person, userId: "b", name: " alex reed " }], person),
  ).toBe(true);
});
