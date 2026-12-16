import { expect, test } from "bun:test";

import { runSingleRule } from "./lint-single-rule.ts";

const options = { plugin: "ui-accessibility", sourcePath: "row.tsx" };

test("hover actions need a keyboard reveal in the same class branch", async () => {
  const hidden = await runSingleRule(
    "reveal-on-focus",
    `<>
    <Button className={cn("opacity-0", active ? "group-hover:opacity-100" : "focus-visible:opacity-100")} />
    <MenuTrigger className="opacity-0! group-hover/row:opacity-100! focus-visible:opacity-100" />
    <div className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"><button /></div>
  </>`,
    options,
  );
  expect(hidden.lines).toEqual([2, 3, 4]);
  const visible = await runSingleRule(
    "reveal-on-focus",
    `<>
    <Button className={cn("focus-visible:opacity-100", active ? "opacity-0 group-hover:opacity-100" : "")} />
    <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100"><button /></div>
    <span className="opacity-0 group-hover:opacity-100">Hint</span>
  </>`,
    options,
  );
  expect(visible.lines).toEqual([]);
});

test("an outline replacement can belong to the field or its container", async () => {
  const hidden = await runSingleRule(
    "visible-focus",
    `<>
    <input className={active ? "outline-none" : "focus-visible:ring-2"} />
    <textarea className="outline-none focus-visible:ring-ring" />
  </>`,
    options,
  );
  expect(hidden.lines).toEqual([2, 3]);
  const visible = await runSingleRule(
    "visible-focus",
    `<>
    <input className={cn("focus-visible:ring-2", active ? "outline-none" : "outline-hidden")} />
    <div className="focus-within:ring-2"><input className="outline-none" /></div>
  </>`,
    options,
  );
  expect(visible.lines).toEqual([]);
});

test("generic and presentational containers cannot carry accessible names", async () => {
  for (const role of ["none", "presentation", "generic"]) {
    const unnamed = await runSingleRule(
      "aria-label-needs-role",
      `<>
      <span role="${role}" aria-label="Count" />
      <div role={"${role}"} aria-labelledby="heading" />
      <span aria-label="Count" />
    </>`,
      options,
    );
    expect(unnamed.lines).toEqual([2, 3, 4]);
  }
  const named = await runSingleRule(
    "aria-label-needs-role",
    `<>
    <div role="group" aria-labelledby="heading" />
    <span role={"img"} aria-label="Shared" />
    <button aria-label="Edit" />
  </>`,
    options,
  );
  expect(named.lines).toEqual([]);
});
