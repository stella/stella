import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("schema submissions own mutation completion through aliases and local handlers", async () => {
  const cases = [
    'import { schemaFormOptions as options } from "@/lib/schema";',
    'import * as schema from "@/lib/schema";',
    'import { schemaFormOptions as foreign } from "another-package";',
    'import { useMutation as useWrite } from "@tanstack/react-query";',
    "const write = useWrite();",
    "const save = useSettingsMutation();",
    "async function submit({value}) { if (valid) write.mutate(value); }",
    "const onSubmit = async () => save.mutate();",
    "options({onSubmit: async () => { write.mutate(); }});",
    "schema.schemaFormOptions({onSubmit: submit});",
    "options({onSubmit});",
    'options({async onSubmit() { await save["mutate"](); }});',
    "options({onSubmit: async () => { await write.mutateAsync(); }});",
    "options({onSubmit: () => new Promise(resolve => write.mutate(value, {onSettled: resolve}))});",
    "const localHelper = options => options({onSubmit: submit});",
    "const localSubmit = submit => options({onSubmit: submit});",
    "const localWrite = write => options({onSubmit: async () => write.mutate()});",
    "foreign({onSubmit: submit});",
    "options({onSubmit: async () => { const later = () => write.mutate(); }});",
    "options({onSubmit: async () => { await cache.mutate(); }});",
    'import { useMutation as useGraph } from "another-package";',
    "const client = useGraph();",
    "options({onSubmit: async () => { await client.mutate(); }});",
    "options({onSubmit: async () => { await write.mutateAsync(); }, onChange: submit});",
  ];
  const lines = await lintSingleRule("no-stale-form-reset", cases.join("\n"), {
    sourcePath: "editor.ts",
  });
  expect(lines.toSorted((a, b) => a - b)).toEqual([9, 10, 11, 12]);
});

const cases = [
  'import { Form as Editor } from "@stll/ui/form";',
  'import { BlockingForm } from "@/components/blocking-form";',
  'const [name, setName] = useState("");',
  'const save = useSettingsMutation({onSuccess: () => setName("")});',
  "const submit = () => save.mutate(name);",
  'const reset = async () => { await submitIntent.run(name); setName(""); };',
  'const keep = useMutation({onSuccess: (_, sent) => setName(current => current === sent ? "" : current)});',
  "const conditional = () => saveLater.mutate(name, { onSuccess: () => { if (isLatest()) onClose(); } });",
  "const first = <Editor onSubmit={() => save.mutate(name)}><Input onChange={e => setName(e.target.value)} /><Button disabled={save.isPending}/></Editor>;",
  "const second = <Editor onSubmit={() => submit()}><Textarea onChange={e => setName(e.target.value)} disabled={false} /></Editor>;",
  "const third = <Editor action={() => m.mutate(name,{onSettled:()=>onOpenChange(false)})}><SecretInput onChange={edit}/></Editor>;",
  "const fourth = <Editor onSubmit={()=>detached(reset())}><input onChange={e=>setName(e.target.value)}/></Editor>;",
  "const locked = <Editor onSubmit={submit}><Input disabled={save.isPending} onChange={e=>setName(e.target.value)}/></Editor>;",
  "const protectedDraft = <Editor onSubmit={()=>keep.mutate(name)}><Input onChange={e=>setName(e.target.value)}/></Editor>;",
  "const guarded = <Editor onSubmit={conditional}><Input onChange={edit}/></Editor>;",
  "const owned = <BlockingForm onSubmit={submit}><Input onChange={e=>setName(e.target.value)}/></BlockingForm>;",
  "const unrelated = <Editor onSubmit={submit}><Input onChange={e=>setQuery(e.target.value)}/></Editor>;",
  "const shadow = Editor => <Editor onSubmit={submit}><Input onChange={e=>setName(e.target.value)}/></Editor>;",
  "const search = <Editor onSubmit={lookup}><Input onChange={setQuery}/></Editor>;",
  "const scoped = setName => <Editor onSubmit={submit}><Input onChange={e=>setName(e.target.value)}/></Editor>;",
];

test("matches the submitted mutation and the draft it clears across scoped aliases and local helpers", async () => {
  const lines = await lintSingleRule("no-stale-form-reset", cases.join("\n"), {
    sourcePath: "editor.tsx",
  });
  expect(lines.toSorted((a, b) => a - b)).toEqual([9, 10, 11, 12]);
});

test("only an unconditional lock or the submitted write's pending state protects a draft", async () => {
  const setup = [
    'import { Form } from "@stll/ui/form";',
    "const save = useMutation({onSuccess: () => onClose()});",
    "const other = useMutation();",
    "const submit = () => save.mutate();",
    "const run = async () => { await save.run(); onClose(); };",
    "const send = async () => { await save.mutateAsync(); onClose(); };",
  ];
  const unsafe = [
    "disabled={!canEdit}",
    "readOnly={external}",
    "disabled={other.isPending}",
    "readOnly={other.pending}",
    "disabled={!save.isPending}",
    "disabled={save.isPending && canEdit}",
    "disabled={save.isError || other.isPending}",
    "disabled={false} readOnly={false}",
  ];
  const safe = [
    "disabled",
    "readOnly={true}",
    "disabled={save.isPending}",
    "readOnly={save.pending}",
    "disabled={!canEdit || save.isPending}",
    "readOnly={save.pending || other.pending}",
  ];
  const source = [...setup];
  const expected: number[] = [];
  for (const handler of ["submit", "run", "send"]) {
    for (const lock of [...unsafe, ...safe]) {
      source.push(
        `const form${source.length} = <Form onSubmit={${handler}}><Input onChange={edit} ${lock}/></Form>;`,
      );
      if (unsafe.includes(lock)) {
        expected.push(source.length);
      }
    }
  }
  source.push(
    "const shadow = save => <Form onSubmit={submit}><Input onChange={edit} disabled={save.isPending}/></Form>;",
  );
  expected.push(source.length);
  const lines = await lintSingleRule("no-stale-form-reset", source.join("\n"), {
    sourcePath: "editor.tsx",
  });
  expect(lines.toSorted((a, b) => a - b)).toEqual(expected);
});

test("local state must bracket the awaited write and a flight must own the helper call", async () => {
  const source = [
    'import { Form } from "@stll/ui/form";',
    "const [saving, setSaving] = React.useState(false);",
    "const [other, setOther] = useState(false);",
    "const flight = useSingleFlight();",
    "const submit = async () => { setSaving(true); await save.run(); setSaving(false); onClose(); };",
    "const early = async () => { setSaving(true); setSaving(false); await save.run(); onClose(); };",
    "const safe = <Form onSubmit={submit}><Input disabled={saving} onChange={edit}/></Form>;",
    "const wrong = <Form onSubmit={submit}><Input disabled={other} onChange={edit}/></Form>;",
    "const released = <Form onSubmit={early}><Input disabled={saving} onChange={edit}/></Form>;",
    "const wrapped = <Form onSubmit={() => flight.run(async () => await submit())}><Input disabled={flight.pending} onChange={edit}/></Form>;",
    "const outside = <Form onSubmit={() => { flight.run(otherAction); submit(); }}><Input disabled={flight.pending} onChange={edit}/></Form>;",
  ];
  const lines = await lintSingleRule("no-stale-form-reset", source.join("\n"), {
    sourcePath: "editor.tsx",
  });
  expect(lines.toSorted((a, b) => a - b)).toEqual([8, 9, 11]);
});

test("the pending mutation can lock its own input without a report", async () => {
  const lines = await lintSingleRule(
    "no-stale-form-reset",
    [
      'import { Form } from "@stll/ui/form";',
      'const [name, setName] = useState("");',
      'const save = useMutation({onSuccess: () => setName("")});',
      "const editor = <Form onSubmit={() => save.mutate(name)}><Input value={name} onChange={event => setName(event.target.value)} disabled={save.isPending} /></Form>;",
    ].join("\n"),
    { sourcePath: "editor.tsx" },
  );
  expect(lines).toEqual([]);
});
