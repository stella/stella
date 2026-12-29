import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  findCanonicalChatResourceHrefs,
  parseCanonicalChatResourceHref,
  parseChatResourceHref,
  replaceCanonicalChatResourceHrefs,
  toChatResourceHref,
} from "./resource-link";
import { RESOURCE_TYPE, resourceRef } from "./resource-ref";
import { toSafeId } from "./safe-id";

describe("chat resource links", () => {
  test("round-trips an entity without merging its workspace into identity", () => {
    const target = {
      type: RESOURCE_TYPE.ENTITY,
      resource: resourceRef({
        type: RESOURCE_TYPE.ENTITY,
        id: toSafeId<"entity">("entity-1"),
      }),
      location: {
        type: "workspace",
        workspace: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("workspace-1"),
        }),
      },
    } as const;

    expect(parseChatResourceHref(toChatResourceHref(target))).toEqual(target);
  });

  test("round-trips resources that need no route context", () => {
    const targets = [
      {
        type: RESOURCE_TYPE.WORKSPACE,
        resource: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("workspace-1"),
        }),
      },
      {
        type: RESOURCE_TYPE.CASE_LAW_DECISION,
        resource: resourceRef({
          type: RESOURCE_TYPE.CASE_LAW_DECISION,
          id: toSafeId<"caseLawDecision">("decision-1"),
        }),
      },
      {
        type: RESOURCE_TYPE.USER,
        resource: resourceRef({
          type: RESOURCE_TYPE.USER,
          id: toSafeId<"user">("user-1"),
        }),
      },
    ] as const;

    for (const target of targets) {
      expect(parseChatResourceHref(toChatResourceHref(target))).toEqual(target);
    }
  });

  test("finds a person link in prose like any other canonical link", () => {
    const [match] = findCanonicalChatResourceHrefs(
      "Assigned to [Účet](#stella-user=user-1).",
    );

    expect(match?.href).toBe("#stella-user=user-1");
    expect(match?.target.type).toBe(RESOURCE_TYPE.USER);
  });

  test("marks legacy relative entity links as render-context dependent", () => {
    expect(parseChatResourceHref("#stella-entity=entity-1")).toEqual({
      type: RESOURCE_TYPE.ENTITY,
      resource: resourceRef({
        type: RESOURCE_TYPE.ENTITY,
        id: toSafeId<"entity">("entity-1"),
      }),
      location: { type: "render_context" },
    });
  });

  test("round-trips opaque IDs without confusing data with separators", () => {
    const target = {
      type: RESOURCE_TYPE.ENTITY,
      resource: resourceRef({
        type: RESOURCE_TYPE.ENTITY,
        id: toSafeId<"entity">("document:1/brief)final"),
      }),
      location: {
        type: "workspace",
        workspace: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: toSafeId<"workspace">("matter:eu"),
        }),
      },
    } as const;

    const href = toChatResourceHref(target);
    expect(href).toBe(
      "#stella-entity=matter%3Aeu:document%3A1%2Fbrief%29final",
    );
    expect(parseChatResourceHref(href)).toEqual(target);

    const renderedHref = /href="(?<href>[^"]+)"/u.exec(
      Bun.markdown.html(`[Document](${href})`),
    )?.groups?.["href"];
    expect(renderedHref).toBe(href);
    expect(parseChatResourceHref(renderedHref ?? "")).toEqual(target);

    const relativeTarget = {
      type: RESOURCE_TYPE.ENTITY,
      resource: target.resource,
      location: { type: "render_context" },
    } as const;
    expect(parseChatResourceHref(toChatResourceHref(relativeTarget))).toEqual(
      relativeTarget,
    );
  });

  test("rejects malformed and unrelated links", () => {
    expect(parseChatResourceHref("#stella-entity=:")).toBeNull();
    expect(parseChatResourceHref("#stella-workspace=")).toBeNull();
    expect(parseChatResourceHref("#stella-decision=")).toBeNull();
    expect(parseChatResourceHref("#stella-entity=bad%encoding")).toBeNull();
    expect(parseChatResourceHref("#stella-workspace=x\uD800")).toBeNull();
    expect(parseChatResourceHref("#stella-entity=x\uD800")).toBeNull();
    expect(
      parseChatResourceHref("#stella-entity=workspace:x\uD800"),
    ).toBeNull();
    expect(parseChatResourceHref("#stella-decision=x\uD800")).toBeNull();
    expect(parseChatResourceHref("https://example.com/resource/1")).toBeNull();
  });

  test("distinguishes canonical links from permissive legacy input", () => {
    const canonicalHref = "#stella-workspace=matter%3Aeu";

    expect(parseCanonicalChatResourceHref(canonicalHref)).toEqual(
      parseChatResourceHref(canonicalHref),
    );
    expect(
      parseCanonicalChatResourceHref("#stella-workspace=matter:eu"),
    ).toBeNull();
  });

  test("keeps opaque IDs separate from trailing prose punctuation", async () => {
    await assertProperty(
      "keeps opaque IDs separate from trailing prose punctuation",
      fc.property(
        fc.string({ minLength: 1, maxLength: 64, unit: "binary" }),
        (id) => {
          const target = {
            type: RESOURCE_TYPE.WORKSPACE,
            resource: resourceRef({
              type: RESOURCE_TYPE.WORKSPACE,
              id: toSafeId<"workspace">(id),
            }),
          } as const;
          const href = toChatResourceHref(target);
          const text = `See ${href}.`;

          expect(findCanonicalChatResourceHrefs(text)).toEqual([
            { href, index: 4, target },
          ]);
          expect(
            replaceCanonicalChatResourceHrefs(text, () => "matter_ref"),
          ).toBe("See matter_ref.");
        },
      ),
      { numRuns: 200 },
    );
  });

  test("treats Unicode punctuation as a bare-link boundary", async () => {
    await assertProperty(
      "treats Unicode punctuation as a bare-link boundary",
      fc.property(
        fc.string({ minLength: 1, maxLength: 64, unit: "binary" }),
        fc.constantFrom("—", "–", "…", "。", "،"),
        (id, punctuation) => {
          const target = {
            type: RESOURCE_TYPE.WORKSPACE,
            resource: resourceRef({
              type: RESOURCE_TYPE.WORKSPACE,
              id: toSafeId<"workspace">(id),
            }),
          } as const;
          const href = toChatResourceHref(target);
          const text = `See ${href}${punctuation}next`;

          expect(findCanonicalChatResourceHrefs(text)).toEqual([
            { href, index: 4, target },
          ]);
          expect(
            replaceCanonicalChatResourceHrefs(text, () => "matter_ref"),
          ).toBe(`See matter_ref${punctuation}next`);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("treats opening citation delimiters as bare-link boundaries", async () => {
    await assertProperty(
      "treats opening citation delimiters as bare-link boundaries",
      fc.property(
        fc.string({ minLength: 1, maxLength: 64, unit: "binary" }),
        fc.constantFrom("[", "{", "("),
        (id, delimiter) => {
          const target = {
            type: RESOURCE_TYPE.WORKSPACE,
            resource: resourceRef({
              type: RESOURCE_TYPE.WORKSPACE,
              id: toSafeId<"workspace">(id),
            }),
          } as const;
          const href = toChatResourceHref(target);
          const text = `See ${href}${delimiter}1`;

          expect(findCanonicalChatResourceHrefs(text)).toEqual([
            { href, index: 4, target },
          ]);
          expect(
            replaceCanonicalChatResourceHrefs(text, () => "matter_ref"),
          ).toBe(`See matter_ref${delimiter}1`);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("does not partially accept an unencoded opaque ID", () => {
    for (const text of [
      "Ignore #stella-workspace=workspace-1/child.",
      "Ignore #stella-workspace=workspace-é.",
      "Ignore #stella-workspace=workspace-😀.",
    ]) {
      expect(findCanonicalChatResourceHrefs(text)).toEqual([]);
    }
  });
});
