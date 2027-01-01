import { expect, test } from "bun:test";

import { lintSingleRule, runSingleRule } from "./lint-single-rule.ts";

const IMPORTS =
  'import { useId } from "react"; import { Input } from "@stll/ui/input";\nimport { Label } from "@stll/ui/label";\n';

const RULE = "form-control-name";
const SOURCE = { sourcePath: "source.tsx" };

const fixed = async (markup: string) => {
  const { source } = await runSingleRule(
    RULE,
    `${IMPORTS}const id = useId();\nconst form = <div>${markup}</div>;\n`,
    { ...SOURCE, fix: true },
  );
  return {
    left: (await lintSingleRule(RULE, source, SOURCE)).length,
    markup: source.split("<div>").at(1)?.split("</div>").at(0),
  };
};

test("a label is tied to the control right after it", async () => {
  expect(await fixed("<Label>{name}</Label><Input id={id} />")).toEqual({
    left: 0,
    markup: "<Label htmlFor={id}>{name}</Label><Input id={id} />",
  });
  expect(await fixed("<Label htmlFor={id}>{name}</Label><Input />")).toEqual({
    left: 0,
    markup: "<Label htmlFor={id}>{name}</Label><Input id={id} />",
  });
});

test("no name is made up from a placeholder or a distant label", async () => {
  for (const markup of [
    '<Input placeholder="0.00" />',
    "<Label>{name}</Label><Input />",
    "<Label>{name}</Label><p>{hint}</p><Input id={id} />",
  ]) {
    const result = await fixed(markup);
    expect(result.markup).toBe(markup);
    expect(result.left).toBeGreaterThan(0);
  }
});

test("an id is tied to nothing only where it is made", async () => {
  const left = async (code: string) =>
    (await lintSingleRule(RULE, `${IMPORTS}${code}`, SOURCE)).length;
  const made = (body: string) =>
    `const Made = () => { const id = useId(); return ${body}; };\n`;
  const named = made(
    "<><Label htmlFor={other}>{name}</Label><Input aria-label={name} id={id} /></>",
  );
  for (const parameter of [
    "{ id }: Props",
    "{ own: id }: Props",
    "id: string",
  ]) {
    expect(
      await left(
        `${named}const Given = (${parameter}) => <Input id={id} />;\n`,
      ),
    ).toBe(0);
  }
  expect(await left(made("<Input id={id} />"))).toBe(1);
  expect(await left(made("rows.map((row) => <Input id={id} />)"))).toBe(1);
  // The word a caller uses is not the name the id has here.
  expect(await left(made("rows.map(({ id: row }) => <Input id={id} />)"))).toBe(
    1,
  );
});

test("a label that draws another element ties nothing", async () => {
  for (const markup of [
    "<Label render={<span />}>{name}</Label><Input id={id} />",
    "<Label htmlFor={id} render={<span />}>{name}</Label><Input />",
  ]) {
    expect(await fixed(markup)).toEqual({ left: 2, markup });
  }
  expect(
    await fixed("<Label render={<label />}>{name}</Label><Input id={id} />"),
  ).toEqual({
    left: 0,
    markup:
      "<Label htmlFor={id} render={<label />}>{name}</Label><Input id={id} />",
  });
});

test("only copies repeatable ids between siblings", async () => {
  const markup = [
    "<Label htmlFor={nextId()}>Name</Label><Input />",
    "<Label>Name</Label><Input id={props.controlId} />",
    "<Label htmlFor={++counter}>Name</Label><Input />",
    "<Label htmlFor={/* keep */ id}>Name</Label><Input />",
    '<Label htmlFor="">Name</Label><Input />',
  ].join("\n");
  const source = `${IMPORTS}const id = useId();\nconst form = <div>\n${markup}\n</div>;`;
  expect(await runSingleRule(RULE, source, { ...SOURCE, fix: true })).toEqual({
    source,
    lines: [5, 6, 7, 8, 9],
  });
  expect(await fixed('<Label>Name</Label><Input id="name" />')).toEqual({
    left: 0,
    markup: '<Label htmlFor="name">Name</Label><Input id="name" />',
  });
});

test("visible fields need nonblank accessible names", async () => {
  const source = [
    `${IMPORTS}import { NumberInput } from "@stll/ui/number-input";`,
    "<div>",
    "  <Input hidden={false} />",
    '  <Input aria-label="" />',
    '  <Input aria-labelledby={"  "} />',
    "  <Input aria-label={null} />",
    "  <Input aria-label={undefined} />",
    '  <NumberInput inputProps={{ "aria-label": "" }} />',
    '  <NumberInput inputProps={{ "aria-labelledby": label }} />',
    "  <Input hidden />",
    "  <Input hidden={true} />",
    "  <Input type={'hidden'} />",
    "  <Input aria-label={label} />",
    "</div>",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, SOURCE)).toEqual([
    5, 6, 7, 8, 9, 10,
  ]);
});

test("renaming a local id and reordering components preserve associations", async () => {
  const cases = [
    ["useId", "id"],
    ["makeId", "číslo"],
    ["React.useId", "编号"],
    ["R.useId", "معرف"],
  ] as const;
  const imports = [
    IMPORTS,
    'import React, { useId as makeId } from "react";',
    'import * as R from "react";',
  ].join("\n");
  const lint = async (rows: string[]) =>
    await lintSingleRule(RULE, [imports, ...rows].join("\n"), SOURCE);
  await Promise.all(
    cases.map(async ([hook, id]) => {
      const named = `function Named(){const ${id}=${hook}(); return <><Label htmlFor={${id}}>A</Label><Input id={${id}}/></>}`;
      const missing = `function Missing(){const ${id}=${hook}(); return <Input id={${id}}/>}`;
      const results = await Promise.all([
        lint([missing]),
        lint([named, missing]),
        lint([missing, named]),
      ]);
      expect(results).toEqual([[6], [7], [6]]);
    }),
  );
});

test("id aliases, templates and accessible captions follow the same binding", async () => {
  const code = `${IMPORTS}
import { useId as makeId } from "react";
const local = makeId;
function A(){const id=local(); const alias=id; const key=\`row-\${alias}\`;
return <><Label htmlFor={key}>A</Label>{items.map(()=><Input id={\`row-\${id}\`}/>)}
<Label id={\`\${id}-caption\`} render={<span/>}>Caption</Label>
<div aria-labelledby={\`before \${alias}-caption after\`}/></>}
function B(){const id=makeId(); const alias=id;
return <><Input id={\`row-\${alias}\`}/>
<Label id={\`\${id}-caption\`} render={<span/>}>Caption</Label></>}
function C({id}){return <Input id={id}/>}
function D(useId){const id=useId(); return <Input id={id}/>}
function E(){const id=makeId(); return rows.map(({id})=><Input id={id}/>)}
function F(){const id=makeId(); const alias=id; return <Input id={alias}/>}`;
  expect(await lintSingleRule(RULE, code, SOURCE)).toEqual([11, 12, 16]);
});

test("one label only names the first duplicate sibling, including aliased ids", async () => {
  const code = [
    IMPORTS,
    "const id = useId(); const alias = id;",
    "const form = <><Label htmlFor={id}>Name</Label>",
    "<Input id={alias}/>",
    "<Input id={id}/>",
    '<Input id={alias} aria-label="Separate"/>',
    '<Label htmlFor="choice">Choice</Label>',
    '{flag ? <Input id="choice"/> : <Input id="choice"/>}</>;',
  ].join("\n");
  expect(await lintSingleRule(RULE, code, SOURCE)).toEqual([7]);
});

test("an ambiguous association never inserts a duplicate id or points at a different control", async () => {
  const markupCases = [
    '<Input aria-label="First" id="n"/><Label htmlFor="n">Second</Label><Input/>',
    '<Input aria-label="First" id="n"/><Label>Second</Label><Input id="n"/>',
    '<Label htmlFor="n">First</Label><Input/><Label htmlFor="n">Second</Label><Input/>',
    "<span id={id}/><Label htmlFor={id}>Second</Label><Input/>",
    '<Label htmlFor="n">Name</Label><Input id="n"/><Input id="n"/>',
    '<Label htmlFor="n" {...props}>Name</Label><Input/>',
    '<Label>Name</Label><Input id="n" {...props}/>',
  ];
  await Promise.all(
    markupCases.map(async (markup) => {
      const result = await fixed(markup);
      expect(result.markup).toBe(markup);
      expect(result.left).toBeGreaterThan(0);
    }),
  );
});

test("empty, blank and occupied ids remain unsafe through aliases", async () => {
  const source = `${IMPORTS}const empty=""; const blank = " "; const occupied="n"; const alias=occupied;
const form = <>
  <Input id="n" aria-label="First"/>
  <Label htmlFor={alias}>Second</Label><Input/>
  <Label htmlFor={empty}>Empty</Label><Input/>
  <Label htmlFor={blank}>Blank</Label><Input/>
  <Label>Blank</Label><Input id={blank}/>
</>;`;
  expect(await runSingleRule(RULE, source, { ...SOURCE, fix: true })).toEqual({
    source,
    lines: [6, 7, 8, 9, 9],
  });
});

test("template interpolation preserves primitive values and keeps ID collisions distinct", async () => {
  const code = `${IMPORTS}const index = 1;
const form = <>
  <Label htmlFor="field-">Empty</Label><Input id={\`field-\${index}\`}/>
  <Label htmlFor="count-1">One</Label><Input id={\`count-\${1}\`}/>
  <Label htmlFor="flag-false">False</Label><Input id={\`flag-\${false}\`}/>
  <Label htmlFor="missing-null">Null</Label><Input id={\`missing-\${null}\`}/>
  <Label htmlFor="unset-undefined">Unset</Label><Input id={\`unset-\${undefined}\`}/>
  <Label htmlFor="field-1">Existing</Label><Input/>
  <Label htmlFor="other-">Empty</Label><Input id={\`other-\${1}\`}/>
</>;`;
  expect(await runSingleRule(RULE, code, { ...SOURCE, fix: true })).toEqual({
    source: code,
    lines: [10, 11],
  });
});

test("local useId concatenation matches equivalent templates without flattening arithmetic", async () => {
  const code = `${IMPORTS}const id=useId(); const alias=id+'-alias';
const form = <>
  <Input id={id+'-field'}/>
  <Label htmlFor={\`\${id}-alias\`}>Alias</Label><Input id={alias}/>
  <Label htmlFor={'prefix-'+id}>Prefix</Label><Input id={\`prefix-\${id}\`}/>
  <Label htmlFor={id+'-count'+1}>Count</Label><Input id={\`\${id}-count1\`}/>
  <Label htmlFor="field-12">Twelve</Label><Input id={'field-'+(1+2)}/>
</>;`;
  expect(await lintSingleRule(RULE, code, SOURCE)).toEqual([5, 9]);
});

test("an alias captures the id before a dependency is reassigned", async () => {
  const code = `${IMPORTS}const id=useId();
let suffix='old';
const alias=id+suffix;
suffix='new';
const form=<>
  <Label htmlFor={alias}>Previous</Label><Input id={\`\${id}\${suffix}\`}/>
  <Input id={alias}/>
  <Label htmlFor={id+'-'+suffix}>Current</Label><Input id={\`\${id}-\${suffix}\`}/>
</>;`;
  expect(await lintSingleRule(RULE, code, SOURCE)).toEqual([8]);
});

test("identical calls and updates can produce different ids, but a captured value can be reused", async () => {
  const code = `${IMPORTS}const captured=nextId()+'-captured';
function Form(props) {
  return <>
    <Label htmlFor={nextId()+'-field'}>Name</Label><Input id={\`\${nextId()}-field\`}/>
    <Label htmlFor={++index+'-n'}>Index</Label><Input id={\`\${++index}-n\`}/>
    <Label htmlFor={read().id+'-nested'}>Nested</Label><Input id={\`\${read().id}-nested\`}/>
    <Label htmlFor={captured}>Captured</Label><Input id={captured}/>
    <Label htmlFor={props.id+'-prop'}>Prop</Label><Input id={\`\${props.id}-prop\`}/>
  </>;
}`;
  expect(await lintSingleRule(RULE, code, SOURCE)).toEqual([6, 7, 8]);
});
