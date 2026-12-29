import { expect, test } from "bun:test";

import { runSingleRule } from "./lint-single-rule.ts";

const lint = async (cases: readonly string[]) =>
  (
    await runSingleRule(
      "decision-bar-owns-choices",
      [
        'import {Button as Choice} from "@stll/ui/button";',
        'import {DialogFooter as End} from "@stll/ui/dialog";',
        "const Local = Choice;",
        ...cases.map((body) => `<End>${body}</End>;`),
      ].join("\n"),
      { sourcePath: "choices.tsx" },
    )
  ).lines;

test("one finding per choice, through aliases, fragments and branches", async () => {
  expect(
    await lint([
      "<Choice/><Choice/>",
      '{state && <Choice/>}{state === "ready" && <Choice/>}',
      "<Local/><Local/>",
      "<div><><Button/><Button/></>{other && <Choice/>}</div>",
      "{ok?<Choice/>:<Button/>}<Choice/>",
      "{ok&&<><Choice/><Choice/></>}",
      "<PopoverPopup><View><Choice/><Choice/></View></PopoverPopup>",
    ]),
  ).toEqual([4, 5, 6, 7, 8, 9, 10]);
});
test("independent controls and mutually exclusive states are not decisions", async () => {
  expect(
    await lint([
      "<Choice/>",
      '{!state&&<Choice/>}{"ready"===state&&<Choice/>}',
      '<End role={"toolbar"}><Choice/><Choice/></End>',
      '{!state&&<Choice/>}{state==="ready"&&<Choice/>}',
      '<End role="toolbar"><Choice/><Choice/></End>',
      "{ok?<Choice/>:<Button/>}",
      "{ok&&<Choice/>}{!ok&&<Button/>}",
      '{state==="one"&&<Choice/>}{state==="two"&&<Choice/>}',
      "<Menu><Choice/><Choice/></Menu>",
      "<Toolbar><Choice/><Choice/></Toolbar>",
      '<div role="toolbar"><Choice/><Choice/></div>',
      "<SettingsRow><Choice/><Choice/></SettingsRow>",
      "<ListItem><Choice/><Choice/></ListItem>",
      "<DecisionBar main={<Choice/>} others={[<Choice/>]}/>",
    ]),
  ).toEqual([]);
});
