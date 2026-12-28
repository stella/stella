import type { CallToolResult } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import type { LoadedChatSkill } from "@/api/lib/agent-skills/skills";
import { toSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { dispatchGatewayToolCall } from "@/api/mcp/gateway/dispatch-call";
import type { ResolvedSkillTool } from "@/api/mcp/gateway/skills";
import { structuredErrorResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// Mock the two dispatch collaborators so this file exercises only
// `dispatchGatewayToolCall`'s own branch selection, audit call, and result
// envelope. The name-classification (`isSkillToolName` /
// `isExternalMcpToolName`) and internal result builders stay real.
const callGatewayExternalMcpToolMock = mock();
const gatewayLoadErrorResultMock = mock();
const readSkillToolMock = mock();
const recordSkillReadAuditMock = mock(async () => undefined);
const resolveSkillToolMock = mock();

const dependencies = {
  callGatewayExternalMcpTool: callGatewayExternalMcpToolMock,
  gatewayLoadErrorResult: gatewayLoadErrorResultMock,
  readSkillTool: readSkillToolMock,
  recordSkillReadAudit: recordSkillReadAuditMock,
  resolveSkillTool: resolveSkillToolMock,
};

const context = asTestRaw<AuthorizedMcpRequestContext>({
  organizationId: toSafeId<"organization">("org_1"),
  userId: toSafeId<"user">("user_1"),
});

const resolvedSkill = asTestRaw<ResolvedSkillTool>({
  availability: { status: "available" },
  id: toSafeId<"agentSkill">("skill_alpha"),
  name: "alpha",
  invocation: "auto",
  exposedName: "skill__alpha",
  source: "installed",
});

const loadedSkill = {
  body: "# Alpha skill body",
  compatibility: "stella>=1",
  contentHash: "0".repeat(64),
  copyVersion: "working-1.0",
  description: "Alpha",
  id: toSafeId<"agentSkill">("skill_alpha"),
  license: "MIT",
  metadata: { key: "value" },
  name: "alpha",
  origin: "authored",
  resources: [],
  source: "installed",
  version: "1.2.3",
} satisfies LoadedChatSkill;

describe("dispatchGatewayToolCall", () => {
  beforeEach(() => {
    callGatewayExternalMcpToolMock.mockReset();
    gatewayLoadErrorResultMock.mockReset();
    gatewayLoadErrorResultMock.mockReturnValue(null);
    recordSkillReadAuditMock.mockReset();
    recordSkillReadAuditMock.mockResolvedValue(undefined);
    resolveSkillToolMock.mockReset();
    readSkillToolMock.mockReset();
  });

  test("never dispatches in anonymized mode", async () => {
    const result = await dispatchGatewayToolCall({
      args: {},
      context,
      mode: "anonymized",
      toolName: "skill__alpha",
      dependencies,
    });

    expect(result).toBeNull();
    expect(resolveSkillToolMock).not.toHaveBeenCalled();
    expect(callGatewayExternalMcpToolMock).not.toHaveBeenCalled();
  });

  test("routes an advanced external connector tool to the external dispatcher", async () => {
    const sentinel: CallToolResult = {
      content: [{ type: "text", text: "external-ok" }],
    };
    callGatewayExternalMcpToolMock.mockResolvedValue(sentinel);
    const args = { query: "hi" };

    const result = await dispatchGatewayToolCall({
      args,
      context,
      mode: "advanced",
      toolName: "mcp__registry__lookup",
      dependencies,
    });

    expect(result).toEqual({ type: "external_mcp", result: sentinel });
    expect(callGatewayExternalMcpToolMock).toHaveBeenCalledWith({
      mode: "advanced",
      args,
      context,
      toolName: "mcp__registry__lookup",
    });
    expect(resolveSkillToolMock).not.toHaveBeenCalled();
  });

  test("refuses an external connector tool on the default surface", async () => {
    const result = await dispatchGatewayToolCall({
      args: { query: "hi" },
      context,
      mode: "default",
      toolName: "mcp__registry__lookup",
      dependencies,
    });

    expect(result).toBeNull();
    expect(callGatewayExternalMcpToolMock).not.toHaveBeenCalled();
  });

  test("returns null for a name that is neither a skill nor an external tool", async () => {
    const result = await dispatchGatewayToolCall({
      args: {},
      context,
      mode: "default",
      toolName: "list_matters",
      dependencies,
    });

    expect(result).toBeNull();
    expect(resolveSkillToolMock).not.toHaveBeenCalled();
    expect(callGatewayExternalMcpToolMock).not.toHaveBeenCalled();
  });

  test("refuses a skill on the default surface before loading or dispatching", async () => {
    resolveSkillToolMock.mockResolvedValue(resolvedSkill);
    const result = await dispatchGatewayToolCall({
      args: {},
      context,
      mode: "default",
      toolName: "skill__alpha",
      dependencies,
    });
    expect(result).toBeNull();
    expect(resolveSkillToolMock).not.toHaveBeenCalled();
    expect(readSkillToolMock).not.toHaveBeenCalled();
    expect(recordSkillReadAuditMock).not.toHaveBeenCalled();
  });

  test("refuses a skill the session lacks tools for, naming the scope to grant", async () => {
    resolveSkillToolMock.mockResolvedValue({
      ...resolvedSkill,
      availability: { status: "unavailable", missingTools: ["save_playbook"] },
    });

    const result = await dispatchGatewayToolCall({
      args: {},
      context: asTestRaw<AuthorizedMcpRequestContext>({
        ...context,
        grantedScopes: ["stella:skills"],
      }),
      mode: "advanced",
      toolName: "skill__alpha",
      dependencies,
    });

    expect(result?.type).toBe("internal");
    if (result?.type !== "internal" || result.result.status !== "error") {
      throw new Error("expected an internal gateway error");
    }
    expect(result.result.error).toMatchObject({
      code: "missing_scope",
      message: expect.stringContaining("save_playbook"),
      hint: expect.stringContaining("stella:knowledge_write"),
    });
    expect(resolveSkillToolMock).toHaveBeenCalledWith({
      context: expect.objectContaining({ grantedScopes: ["stella:skills"] }),
      mode: "advanced",
      toolName: "skill__alpha",
    });
    expect(readSkillToolMock).not.toHaveBeenCalled();
    expect(recordSkillReadAuditMock).not.toHaveBeenCalled();
  });

  test("returns the structured unknown_tool envelope for an unresolved skill", async () => {
    resolveSkillToolMock.mockResolvedValue(null);

    const result = await dispatchGatewayToolCall({
      args: {},
      context,
      mode: "advanced",
      toolName: "skill__missing",
      dependencies,
    });

    expect(result?.type).toBe("internal");
    if (result?.type !== "internal") {
      throw new Error("expected an internal gateway result");
    }
    expect(result.result).toEqual({
      status: "error",
      error: {
        type: "structured",
        code: "unknown_tool",
        message: "Unknown tool: skill__missing",
        hint: "Call tools/list for the tools available to this session.",
      },
    });
    expect(recordSkillReadAuditMock).not.toHaveBeenCalled();
  });

  test("dispatches a resolved skill body and records a success audit event", async () => {
    resolveSkillToolMock.mockResolvedValue(resolvedSkill);
    readSkillToolMock.mockResolvedValue({ type: "skill", skill: loadedSkill });

    const result = await dispatchGatewayToolCall({
      args: {},
      context,
      mode: "advanced",
      toolName: "skill__alpha",
      dependencies,
    });

    expect(result?.type).toBe("internal");
    if (result?.type !== "internal") {
      throw new Error("expected an internal gateway result");
    }
    expect(result.result).toEqual({
      status: "success",
      data: {
        type: "skill",
        body: "# Alpha skill body",
        compatibility: "stella>=1",
        id: loadedSkill.id,
        license: "MIT",
        metadata: { key: "value" },
        name: "alpha",
        origin: "authored",
        resources: [],
        version: "1.2.3",
      },
    });

    expect(recordSkillReadAuditMock).toHaveBeenCalledTimes(1);
    expect(recordSkillReadAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        reads: [
          {
            outcome: "success",
            path: null,
            skill: resolvedSkill,
            slug: "alpha",
            surface: "mcp",
          },
        ],
      }),
    );
  });

  test("answers a retryable envelope instead of throwing when resolving the skill faults", async () => {
    // A load fault means we cannot tell whether the skill exists: the retryable
    // envelope must win over a definitive `unknown_tool`, never surface as an
    // unhandled rejection.
    const loadFault = new Error("db unavailable");
    resolveSkillToolMock.mockRejectedValue(loadFault);
    const sentinel = structuredErrorResult({
      code: "internal_error",
      message: "retryable",
      retryable: true,
    });
    gatewayLoadErrorResultMock.mockReturnValue(sentinel);

    const result = await dispatchGatewayToolCall({
      args: {},
      context,
      mode: "advanced",
      toolName: "skill__alpha",
      dependencies,
    });

    expect(gatewayLoadErrorResultMock).toHaveBeenCalledWith(loadFault);
    expect(result).toEqual({ type: "internal", result: sentinel });
    expect(recordSkillReadAuditMock).not.toHaveBeenCalled();
  });

  test("rethrows a resolve fault that gatewayLoadErrorResult does not recognize as a load fault", async () => {
    const otherFault = new Error("not a load fault");
    resolveSkillToolMock.mockRejectedValue(otherFault);
    gatewayLoadErrorResultMock.mockReturnValue(null);

    // bun-types declares `.rejects.toBe` as void, so awaiting it trips
    // type-aware lint; capture the rejection explicitly instead (mirrors
    // external-tools.test.ts's load-fault assertion).
    const rejection: unknown = await dispatchGatewayToolCall({
      args: {},
      context,
      mode: "advanced",
      toolName: "skill__alpha",
      dependencies,
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toBe(otherFault);
  });

  describe("resource windows", () => {
    const WINDOW = LIMITS.agentSkillResourceModelContextMaxChars;
    const path = "references/commentary.md";

    const readResource = async (content: string, args: object) => {
      resolveSkillToolMock.mockResolvedValue(resolvedSkill);
      readSkillToolMock.mockResolvedValue({
        type: "resource",
        content,
        path,
        skill: resolvedSkill,
      });
      const result = await dispatchGatewayToolCall({
        args: { resource: path, ...args },
        context,
        mode: "advanced",
        toolName: "skill__alpha",
        dependencies,
      });
      if (result?.type !== "internal") {
        throw new Error("expected an internal gateway result");
      }
      return result.result;
    };

    const windowOf = (result: Awaited<ReturnType<typeof readResource>>) => {
      if (result.status !== "success" || result.data.type !== "resource") {
        throw new Error("expected a resource window");
      }
      return result.data;
    };

    test("serves a long file one window at a time until nextCursor is null", async () => {
      const content = `${"a".repeat(WINDOW - 1)}😀${"b".repeat(5)}`;

      const first = windowOf(await readResource(content, {}));
      expect(first).toEqual({
        type: "resource",
        charCount: content.length,
        content: "a".repeat(WINDOW - 1),
        id: toSafeId<"agentSkill">("skill_alpha"),
        name: "alpha",
        nextCursor: expect.any(String),
        path,
      });

      const last = windowOf(
        await readResource(content, { cursor: first.nextCursor }),
      );
      expect(last.content).toBe(`😀${"b".repeat(5)}`);
      expect(last.nextCursor).toBeNull();
      expect(`${first.content}${last.content}`).toBe(content);
    });

    test("refuses a cursor once the file changed, and audits the read as failed", async () => {
      const content = "x".repeat(WINDOW + 1);
      const { nextCursor } = windowOf(await readResource(content, {}));
      recordSkillReadAuditMock.mockClear();

      const result = await readResource(`${content}y`, { cursor: nextCursor });

      expect(result).toMatchObject({
        status: "error",
        error: { code: "validation_error", message: "Invalid cursor" },
      });
      expect(recordSkillReadAuditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          reads: [expect.objectContaining({ outcome: "error", path })],
        }),
      );
    });

    test("refuses a cursor without the resource it continues", async () => {
      const content = "x".repeat(WINDOW + 1);
      const { nextCursor } = windowOf(await readResource(content, {}));
      readSkillToolMock.mockClear();

      const result = await dispatchGatewayToolCall({
        args: { cursor: nextCursor },
        context,
        mode: "advanced",
        toolName: "skill__alpha",
        dependencies,
      });

      expect(result).toMatchObject({
        type: "internal",
        result: { status: "error", error: { code: "validation_error" } },
      });
      expect(readSkillToolMock).not.toHaveBeenCalled();
    });
  });
});
