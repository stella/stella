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

test("popover field controls and command lists leave decisions in scope", async () => {
  const step = '<Button size="icon-sm" variant="ghost"/>';
  const command = '<Button className="w-full justify-start" variant="ghost"/>';
  const actions = "<Button/><Button/>";
  expect(
    await lint([
      `<PopoverPopup><div>${step}<span>{year}</span>${step}</div></PopoverPopup>`,
      `<PopoverPopup><div role="group">${step}<Button variant="ghost">{size}</Button><span aria-live="polite"/>${step}</div></PopoverPopup>`,
      `<PopoverPopup><div data-slot="date-picker-popup"><div>${actions}</div></div></PopoverPopup>`,
      `<PopoverPopup><div className="flex flex-col">${command}{group && ${command}}${command}</div></PopoverPopup>`,
      `<PopoverPopup><div>${actions}</div></PopoverPopup>`,
      `<PopoverPopup><div className="flex flex-col">${command}${command}</div></PopoverPopup>`,
      `<PopoverPopup><div>${step}<span>{count}</span><Button/></div></PopoverPopup>`,
      `<div>${step}<span>{year}</span>${step}</div>`,
      '{error.kind==="unavailable" ? href && <Button/> : retry && <Button/>}',
      `<PopoverPopup><div className="flex flex-col">${command}<Separator/>${command}</div></PopoverPopup>`,
      `<PopoverPopup><div className="flex flex-col">${command}<Button/></div></PopoverPopup>`,
    ]),
  ).toEqual([8, 10, 11, 14]);
});

test("a card's answers are a decision; its tools and page turns are not", async () => {
  const quiet = '<Choice variant="ghost"/>';
  const lines = (
    await runSingleRule(
      "decision-bar-owns-choices",
      [
        'import {Button as Choice} from "@stll/ui/button";',
        `const ApprovalAnswers = () => <div>{once && <Choice/>}${quiet}</div>;`,
        `const QuestionCard = () => <form><View><Choice/>${quiet}</View></form>;`,
        `const RunApprovalRow = () => <div><Choice/>${quiet}</div>;`,
        `const PagesCard = () => <div>${quiet}${quiet}</div>;`,
        `const FileRow = () => <div><Choice/>${quiet}</div>;`,
        `const PagedCard = () => <div><Choice variant={open ? "secondary" : "ghost"}/>${quiet}</div>;`,
        `const ToolsCard = () => <div><Choice variant="outline"/>${quiet}</div>;`,
        `const ListCard = () => <ul>{rows.map((row) => <div><Choice variant={row ? "default" : "outline"}/>${quiet}</div>)}</ul>;`,
        `const Saved = () => <PopoverPopup>{rows.map((row) => <div>${quiet}<Choice/></div>)}</PopoverPopup>;`,
        `const DoneCard = () => <DecisionBar main={<Choice/>} cancel={${quiet}}/>;`,
      ].join("\n"),
      { sourcePath: "cards.tsx" },
    )
  ).lines;
  expect(lines).toEqual([2, 3, 4, 9]);
});
