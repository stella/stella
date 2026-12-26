import { describe, expect, test } from "bun:test";

import { RESOURCE_OPTIONS_HELPER } from "../require-panel-query-activation.ts";
import { lintRuleAcrossFiles, lintSingleRule } from "./lint-single-rule.ts";

const RULE = "require-panel-query-activation";
const imports =
  'import {useQuery, useQueries, useSuspenseQuery} from "@tanstack/react-query"; import {useState} from "react";';
const lint = async (lines: string[]) =>
  await lintSingleRule(RULE, [imports, ...lines].join("\n"), {
    sourcePath: "panel.tsx",
  });

describe(RULE, () => {
  test("names the module that exports the resource options helper", async () => {
    const source = await Bun.file(
      new URL(
        `../../apps/web/src/${RESOURCE_OPTIONS_HELPER.module.slice("@/".length)}.ts`,
        import.meta.url,
      ),
    ).text();
    const { exports } = new Bun.Transpiler({ loader: "ts" }).scan(source);
    expect(exports).toContain(RESOURCE_OPTIONS_HELPER.name);
  });

  test.concurrent(
    "requires activation in all closed overlay roots",
    async () => {
      const tags = [
        "Dialog",
        "Sheet",
        "Drawer",
        "Popover",
        "AlertDialog",
        "Collapsible",
      ];
      expect(
        await lint(
          tags.map(
            (tag) =>
              `function Panel${tag}(){const [open]=useState(false); useQuery(opts); return <${tag} open={open}/>}`,
          ),
        ),
      ).toEqual(tags.map((_, i) => i + 2));
    },
  );

  test.concurrent(
    "only follows stable, closed bindings and exclusively overlay returns",
    async () => {
      expect(
        await lint([
          "const A = () => {const [open]=useState(true); useQuery(opts); return <Dialog open={open}/>}",
          "function B({open}) {useQuery(opts); return <Dialog open={open}/>}",
          "function C(){const [open]=useState(false); useQuery(opts); if (inline) return <Page/>; return <Dialog open={open}/>}",
          "function D(){const [open]=useState(false); let other=open; useQuery(opts); return <Dialog open={other}/>}",
          "function E(){const [open]=useState(false); const visible=open; useSuspenseQuery({enabled:visible}); return <Dialog open={visible}/>}",
          "function F(){const [open]=useState(false); useQuery({enabled:open}); return <Dialog open={open}/>}",
        ]),
      ).toEqual([6]);
    },
  );

  test.concurrent(
    "traces renamed props across a caller unless activation controls mounting",
    async () => {
      expect(
        await lint([
          "function Parent(){const [open]=useState(false);return <>{allowed && <A show={open}/>}{open && <B open={open}/>}{open ? <C open={open}/> : null}<D open={open}/></>}",
          "const A=({show:visible})=>{useQuery(options);return <Dialog open={visible}/>}",
          "function B({open}){useQuery(options);return <Dialog open={open}/>}",
          "function C({open}){useQuery(options);return <Dialog open={open}/>}",
          "function D(props){useQuery({enabled:props.open});return <Sheet open={props.open}/>}",
        ]),
      ).toEqual([3]);
    },
  );

  test.concurrent(
    "requires a positive activation dependency in the last effective enabled option",
    async () => {
      expect(
        await lint([
          "function Panel({active,id}){",
          "useQuery({enabled:true});",
          "useQuery({enabled:!active});",
          "useQuery({enabled:active || other});",
          "useQuery({enabled:!!id});",
          "useQuery({enabled:active,...opts});",
          "useQuery({enabled:false});",
          "useQuery({...opts,enabled:active});",
          "const enabled=active && !!id; useQuery({enabled});",
          "useQuery({enabled:!!id && active});",
          "useSuspenseQuery({enabled:false});",
          "return <div hidden={!active}/>}",
        ]),
      ).toEqual([3, 4, 5, 6, 7, 12]);
    },
  );

  test.concurrent(
    "reads enabled through the options helpers that preserve it",
    async () => {
      expect(
        await lint([
          "import {resourceQueryOptions as resource} from '@/lib/workspaces/resource-query-options';",
          "import {queryOptions} from '@tanstack/react-query';",
          "function Picker(){const [open]=useState(false);",
          "useQuery(resource({...opts, enabled: open}, reads));",
          "useQuery(resource({...opts, enabled: true}, reads));",
          "useQuery(queryOptions({...opts, enabled: open}));",
          "useQuery(other({...opts, enabled: open}));",
          "return <Popover open={open}/>}",
        ]),
      ).toEqual([6, 8]);
    },
  );

  test.concurrent(
    "checks every query entry or an empty inactive list",
    async () => {
      expect(
        await lint([
          "function Panel({active}) {",
          "useQueries({queries:[{enabled:active},opts]});",
          "useQueries({queries:[{enabled:active},{enabled:false}]});",
          "useQueries({queries:active ? ids.map(options) : []});",
          "useQueries({queries:other ? [opts] : []});",
          "useQueries({queries:active ? [opts] : [opts]});",
          "return <div className={cn('flex', !active && 'hidden')}/>}",
        ]),
      ).toEqual([3, 6, 7]);
    },
  );

  test.concurrent(
    "distinguishes persistent visibility from responsive or decorative styling",
    async () => {
      const attrs = [
        "hidden={!active}",
        "className={cn('base',!active && 'hidden')}",
        "className={active ? 'flex' : 'hidden'}",
        "style={{display:active ? 'grid' : 'none'}}",
        "className='hidden md:flex'",
        "className='overflow-hidden'",
        "aria-hidden={!active}",
        "className={cn(!active && 'hidden md:flex')}",
      ];
      expect(
        await lint(
          attrs.map(
            (attr, i) =>
              `function Panel${i}({active}){useQuery(opts); return <div ${attr}/>}`,
          ),
        ),
      ).toEqual([2, 3, 4, 5]);
    },
  );

  test.concurrent(
    "matches TanStack imports by binding, including shadowed names",
    async () => {
      expect(
        await lint([
          "import {useQuery as load} from '@tanstack/react-query'; import * as rq from '@tanstack/react-query'; import {useQuery as unrelated} from 'other';",
          "function Panel({active}) {",
          "load(opts);",
          "rq.useSuspenseQuery(opts);",
          "rq.useQueries({queries:[opts]});",
          "unrelated(opts); {const load=fn; load(opts)}",
          "return <div hidden={!active}/>}",
          "function Other({active, useQuery, rq}) {useQuery(opts); rq.useQuery(opts); return <div hidden={!active}/>}",
        ]),
      ).toEqual([4, 5, 6]);
    },
  );

  test.concurrent(
    "checks direct owners, aliases and forwarded gates but skips conditional mounts",
    async () => {
      expect(
        await lint([
          "function Child({visible}) {useQuery({enabled:visible});return <p/>}",
          "function Panel({active}){",
          "const bar=<Child/>;",
          "return <div hidden={!active}>",
          "{bar}",
          "<Child visible={active}/>",
          "<Child visible={other}/>",
          "{active && <Child/>}",
          "{active ? <Child/> : null}",
          "{allowed && <Child/>}",
          "{!active ? null : <Child/>}",
          "</div>}",
          "function Early({active}){if(!active)return null; useQuery(opts);return <section hidden={!active}><Child/></section>}",
        ]),
      ).toEqual([4, 8, 11]);
    },
  );

  test.concurrent(
    "checks only persistently mounted inactive tab content",
    async () => {
      expect(
        await lint([
          "const Child=()=>{useQuery(opts);return <p/>};",
          "function Page(){return <Tabs defaultValue='one'>",
          "<TabsPanel keepMounted value='one'><Child/></TabsPanel>",
          "<TabsPanel keepMounted value='two'><Child/></TabsPanel>",
          "<TabsContent forceMount value='two'><Child/></TabsContent>",
          "<TabsPanel value='two'><Child/></TabsPanel>",
          "<TabsContent forceMount={false} value='two'><Child/></TabsContent>",
          "</Tabs>}",
        ]),
      ).toEqual([5, 6]);
    },
  );

  test.concurrent(
    "follows a controlled tab selection into a child gate",
    async () => {
      expect(
        await lint([
          "const Bar=({visible})=>{useQuery({enabled:visible});return null};",
          "function Page({tab}){return <Tabs value={tab}>",
          "<TabsPanel keepMounted value='details'><Bar visible={tab === 'details'}/></TabsPanel>",
          "<TabsPanel keepMounted value='details'><Bar visible={tab === 'other'}/></TabsPanel>",
          "</Tabs>}",
          "function Content({active}) {useQuery(opts);return <TabsContent forceMount active={active}/>}",
        ]),
      ).toEqual([5, 7]);
    },
  );

  test.concurrent(
    "supports React namespace and renamed state without mistaking other state factories for React",
    async () => {
      expect(
        await lint([
          "import * as R from 'react'; import {useState as state} from 'react';",
          "function A(){const [open]=R.useState(false);useQuery(opts);return <Dialog open={open}/>}",
          "function B(){const [open]=state(false);useQuery(opts);return <Sheet open={open}/>}",
          "function C(useState){const [open]=useState(false);useQuery(opts);return <Popover open={open}/>}",
          "function D(){const [open]=useState(false);if(!open)return null;useQuery(opts);return <Drawer open={open}/>}",
        ]),
      ).toEqual([3, 4]);
    },
  );

  test.concurrent(
    "reads a named import one hop away and checks the actual prop passed",
    async () => {
      expect(
        await lintRuleAcrossFiles(RULE, {
          "child.tsx": `${imports}\nexport const Bar=({isActive})=>{useQuery({...opts,enabled:isActive}); return null}`,
          "parent.tsx": [
            "import {Bar as Child} from './child';",
            "function Parent({active}){return <div hidden={!active}>",
            "<Child/>",
            "<Child isActive={active}/>",
            "</div>}",
          ].join("\n"),
        }),
      ).toEqual({ "child.tsx": [], "parent.tsx": [3] });
    },
  );

  test.concurrent(
    "handles defaulted state destructuring and optional member gates",
    async () => {
      expect(
        await lint([
          "function DefaultState(){const [open = false]=useState(false);useQuery(opts);return <Dialog open={open}/>}",
          "function OptionalPanel({panel}){const Child=({active})=>{useQuery({...opts,enabled:!!active});return null};return <div hidden={!panel?.active}><Child active={panel?.active}/></div>}",
          "function OptionalDirect({panel}){function Own(){useQuery({...opts,enabled:!!panel?.active});return null}return <div hidden={!panel?.active}><Own/></div>}",
          "function OptionalPropChild(props){useQuery({...opts,enabled:!!props?.active});return null}",
          "function OptionalPropParent({active}){return <div hidden={!active}><OptionalPropChild active={active}/></div>}",
        ]),
      ).toEqual([2]);
    },
  );

  test.concurrent(
    "hoists nested var declarations before resolving references in earlier functions",
    async () => {
      expect(
        await lint([
          "function Panel({active,customHook}){function Child(){useQuery(opts);return null}{var useQuery=customHook;}return <div hidden={!active}><Child/></div>}",
        ]),
      ).toEqual([]);
    },
  );
});
