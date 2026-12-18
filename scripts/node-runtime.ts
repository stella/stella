import assert from "node:assert/strict";

export const assertNodeRuntime = ({
  version,
  selector,
}: {
  version: string;
  selector: string;
}) => {
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
  const floor = stable.exec(selector);
  const actual = stable.exec(version);
  assert.ok(
    floor && actual,
    `Expected stable Node versions: ${selector}, ${version}`,
  );
  assert.equal(
    actual[1],
    floor[1],
    `Node ${version} differs from the selected major`,
  );
  assert.ok(
    Number(actual[2]) > Number(floor[2]) ||
      (actual[2] === floor[2] && Number(actual[3]) >= Number(floor[3])),
    `Node ${version} is older than ${selector}`,
  );
};
