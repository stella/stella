import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";

import { WRITE_TOOL_REF_FIELD_MAP } from "./ref-field-map";
import { dehydrateInputRefs, dehydrateRefs } from "./ref-mediation";

const WS_UUID = "0dc54d0c-10d7-501d-897e-e801dbd0998c";
const ENTITY_UUID = "c09ec856-d945-5ecc-82e3-bb5382165f34";
const PROPERTY_UUID = "37286c24-6145-572e-ad27-15a1d4454d59";
const CONTACT_UUID = "6111c8e9-1404-5b6f-8a9a-0e3a93e8179a";

describe("registry input ref dehydration", () => {
  test("a matter ref arg dehydrates to its workspace uuid and records it", () => {
    const registry = createChatRefRegistry();
    const matterRef = registry.toMatterRef(toSafeId<"workspace">(WS_UUID));

    const dehydrated = dehydrateInputRefs({
      args: { matter_id: matterRef },
      refRegistry: registry,
      toolName: "list_tasks",
    }).unwrap();

    expect(dehydrated.args["matter_id"]).toBe(WS_UUID);
    expect(dehydrated.resolvedMatterParams["matter_id"]).toBe(
      toSafeId<"workspace">(WS_UUID),
    );
  });

  test("the refs a list tool takes in ids dehydrate in place", () => {
    const registry = createChatRefRegistry();
    const matterRef = registry.toMatterRef(toSafeId<"workspace">(WS_UUID));
    const entityRef = registry.toEntityRef({
      entityId: toSafeId<"entity">(ENTITY_UUID),
      workspaceId: toSafeId<"workspace">(WS_UUID),
    });

    const matters = dehydrateInputRefs({
      args: { ids: [matterRef], detail: "full" },
      refRegistry: registry,
      toolName: "list_matters",
    }).unwrap();
    const tasks = dehydrateInputRefs({
      args: { ids: [entityRef] },
      refRegistry: registry,
      toolName: "list_tasks",
    }).unwrap();

    expect(matters.args).toEqual({ ids: [WS_UUID], detail: "full" });
    expect(tasks.args).toEqual({ ids: [ENTITY_UUID] });
    expect(tasks.dehydratedEntityRefs.get(ENTITY_UUID)).toBe(entityRef);
  });

  test("a ref in a list tool's earlier id input dehydrates where the model wrote it", () => {
    const registry = createChatRefRegistry();
    const matterRef = registry.toMatterRef(toSafeId<"workspace">(WS_UUID));
    const entityRef = registry.toEntityRef({
      entityId: toSafeId<"entity">(ENTITY_UUID),
      workspaceId: toSafeId<"workspace">(WS_UUID),
    });

    const matters = dehydrateInputRefs({
      args: { matter_id: matterRef },
      refRegistry: registry,
      toolName: "list_matters",
    }).unwrap();
    const tasks = dehydrateInputRefs({
      args: { task_id: entityRef },
      refRegistry: registry,
      toolName: "list_tasks",
    }).unwrap();

    expect(matters.args).toEqual({ matter_id: WS_UUID });
    expect(tasks.args).toEqual({ task_id: ENTITY_UUID });
    expect(tasks.dehydratedEntityRefs.get(ENTITY_UUID)).toBe(entityRef);
  });

  test("an entity ref arg dehydrates, recording its workspace and reuse ref", () => {
    const registry = createChatRefRegistry();
    const entityRef = registry.toEntityRef({
      entityId: toSafeId<"entity">(ENTITY_UUID),
      workspaceId: toSafeId<"workspace">(WS_UUID),
    });

    const dehydrated = dehydrateInputRefs({
      args: { document_id: entityRef },
      refRegistry: registry,
      toolName: "read_content_across_matters",
    }).unwrap();

    expect(dehydrated.args["document_id"]).toBe(ENTITY_UUID);
    // The resolved workspace backs `inputEntityWorkspace` output sources...
    expect(dehydrated.resolvedEntityParams["document_id"]).toBe(
      toSafeId<"workspace">(WS_UUID),
    );
    // ...and the reuse map lets an output echo of the same entity reuse the
    // ref that was just dehydrated instead of a fresh workspace lookup.
    expect(dehydrated.dehydratedEntityRefs.get(ENTITY_UUID)).toBe(entityRef);
  });

  test("a contact ref arg dehydrates to its contact uuid", () => {
    const registry = createChatRefRegistry();
    const contactRef = registry.toContactRef(toSafeId<"contact">(CONTACT_UUID));

    const dehydrated = dehydrateInputRefs({
      args: { contact_id: contactRef },
      refRegistry: registry,
      toolName: "read_contact",
    }).unwrap();

    expect(dehydrated.args["contact_id"]).toBe(CONTACT_UUID);
  });

  test("run_playbook resolves the offered matter and preserves the library handle", () => {
    const registry = createChatRefRegistry();
    const ref = registry.toMatterRef(toSafeId<"workspace">(WS_UUID));
    const inputRefs = WRITE_TOOL_REF_FIELD_MAP.run_playbook.inputRefs;
    const run = (matterId: string) =>
      dehydrateRefs({
        inputRefs,
        refRegistry: registry,
        args: {
          matter_id: matterId,
          playbook_id: "aa23edbb-08c4-420f-b252-5345873ab7b4",
        },
      });
    expect(run(ref).unwrap().args).toEqual({
      matter_id: WS_UUID,
      playbook_id: "aa23edbb-08c4-420f-b252-5345873ab7b4",
    });
    const invented = run(WS_UUID);
    expect(invented.isErr() && invented.error.message).toContain("mat_N");
  });

  test("a property ref arg dehydrates via the shared write core", () => {
    const registry = createChatRefRegistry();
    const propertyRef = registry.toPropertyRef(
      toSafeId<"property">(PROPERTY_UUID),
    );

    const dehydrated = dehydrateRefs({
      args: { property_id: propertyRef },
      inputRefs: WRITE_TOOL_REF_FIELD_MAP.set_field_value.inputRefs,
      refRegistry: registry,
    }).unwrap();

    expect(dehydrated.args["property_id"]).toBe(PROPERTY_UUID);
  });

  test("an absent optional ref param and plain args pass through untouched", () => {
    const dehydrated = dehydrateInputRefs({
      args: { query: "indemnity" },
      refRegistry: createChatRefRegistry(),
      toolName: "list_matters",
    }).unwrap();

    expect(dehydrated.args).toEqual({ query: "indemnity" });
    expect(dehydrated.resolvedMatterParams).toEqual({});
  });

  test("an unknown ref surfaces the registry's ChatToolError", () => {
    const result = dehydrateInputRefs({
      args: { ids: ["mat_999"] },
      refRegistry: createChatRefRegistry(),
      toolName: "list_matters",
    });
    expect(Result.isError(result)).toBe(true);
  });

  test("refs in a nested array path dehydrate in place, each recorded for output reuse", () => {
    const registry = createChatRefRegistry();
    const entityRef = registry.toEntityRef({
      entityId: toSafeId<"entity">(ENTITY_UUID),
      workspaceId: toSafeId<"workspace">(WS_UUID),
    });

    const sourceRefs = Object.freeze([entityRef]);
    const args = Object.freeze({
      name: entityRef,
      positions: Object.freeze([
        Object.freeze({ issue: entityRef }),
        Object.freeze({ issue: "Term", sources: sourceRefs }),
      ]),
    });
    const dehydrated = dehydrateRefs({
      args,
      inputRefs: WRITE_TOOL_REF_FIELD_MAP.save_playbook.inputRefs,
      refRegistry: registry,
    }).unwrap();

    // Only the declared path is a ref position: the same token elsewhere in
    // the input is text.
    expect(dehydrated.args).toEqual({
      name: entityRef,
      positions: [
        { issue: entityRef },
        { issue: "Term", sources: [ENTITY_UUID] },
      ],
    });
    expect(sourceRefs).toEqual([entityRef]);
    expect(dehydrated.dehydratedEntityRefs.get(ENTITY_UUID)).toBe(entityRef);
  });

  test("an unknown ref inside a nested array fails the call like a top-level one", () => {
    const registry = createChatRefRegistry();
    const entityRef = registry.toEntityRef({
      entityId: toSafeId<"entity">(ENTITY_UUID),
      workspaceId: toSafeId<"workspace">(WS_UUID),
    });
    const topLevel = dehydrateInputRefs({
      args: { document_id: "ent_999" },
      refRegistry: registry,
      toolName: "read_content_across_matters",
    });
    const nested = dehydrateRefs({
      args: { positions: [{ sources: [entityRef, "ent_999"] }] },
      inputRefs: WRITE_TOOL_REF_FIELD_MAP.save_playbook.inputRefs,
      refRegistry: registry,
    });

    if (!Result.isError(topLevel) || !Result.isError(nested)) {
      throw new TypeError("expected both calls to fail");
    }
    expect(nested.error._tag).toBe(topLevel.error._tag);
    expect(nested.error.message).toBe(topLevel.error.message);
    expect(nested.error.message).toContain("ent_N");
  });
});
