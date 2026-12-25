import { describe, expect, test } from "bun:test";

import { addedEntryOffer } from "./added-entry-offer.logic";
import type {
  AddedEntryOfferOptions,
  ConnectedServices,
} from "./added-entry-offer.logic";

const known = (...slugs: string[]): ConnectedServices => ({
  status: "known",
  slugs: new Set(slugs),
});

const SERVICE = {
  binding: null,
  chatSkillId: null,
  enabled: null,
  installedConnectorSlug: "records-eu",
  kind: "mcp",
  slug: "records",
} as const satisfies AddedEntryOfferOptions["entry"];

const SKILL = {
  binding: null,
  chatSkillId: "skill-1",
  enabled: true,
  installedConnectorSlug: null,
  kind: "skill",
  slug: "find-risks",
} as const satisfies AddedEntryOfferOptions["entry"];

const nativeTool = (slug: string) =>
  ({
    binding: null,
    chatSkillId: null,
    enabled: true,
    installedConnectorSlug: null,
    kind: "native-tool",
    slug,
  }) as const satisfies AddedEntryOfferOptions["entry"];

const offer = (
  entry: AddedEntryOfferOptions["entry"],
  options: Partial<Omit<AddedEntryOfferOptions, "entry">> = {},
) =>
  addedEntryOffer({
    canChat: true,
    canConnect: true,
    chatCanRun: true,
    connectedServices: known(),
    entry,
    ...options,
  });

describe("what an added tool offers", () => {
  test("a service leads to signing in until the viewer connected it", () => {
    expect(offer(SERVICE)).toEqual({ type: "connect" });
    expect(offer(SERVICE, { canConnect: false })).toEqual({
      type: "state",
      state: "notConnected",
    });
    expect(
      offer(SERVICE, { connectedServices: { status: "loading" } }),
    ).toEqual({ type: "pending" });
    expect(offer(SERVICE, { connectedServices: known("records-eu") })).toEqual({
      type: "chat",
    });
  });

  test("a failed read of the connections can be tried again", () => {
    const retry = () => undefined;
    expect(
      offer(SERVICE, { connectedServices: { status: "failed", retry } }),
    ).toEqual({ type: "retry", retry });
  });

  test("a skill kept to a matter or a client is not offered in a chat without one", () => {
    const on = { type: "state", state: "on" } as const;
    expect(offer({ ...SKILL, binding: "matter" })).toEqual(on);
    expect(offer({ ...SKILL, binding: "client" })).toEqual(on);
  });

  test("a skill is offered once the server said a chat can run it", () => {
    expect(offer(SKILL)).toEqual({ type: "chat" });
    expect(offer(SKILL, { chatCanRun: false })).toEqual({
      type: "state",
      state: "on",
    });
    expect(offer({ ...SKILL, chatSkillId: null, enabled: false })).toEqual({
      type: "state",
      state: "off",
    });
  });

  test("a register is asked in a chat; web search and document tools only say they are on", () => {
    expect(offer(nativeTool("ares"))).toEqual({ type: "chat" });
    for (const slug of ["web-search", "anonymize", "create-docx"]) {
      expect(offer(nativeTool(slug))).toEqual({ type: "state", state: "on" });
    }
  });

  test("nobody without chat is offered one", () => {
    const connectedServices = known("records-eu");
    for (const entry of [SERVICE, SKILL, nativeTool("ares")]) {
      expect(offer(entry, { canChat: false, connectedServices })).toEqual({
        type: "state",
        state: "on",
      });
    }
  });
});
