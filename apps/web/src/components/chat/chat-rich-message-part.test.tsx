import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { IntlProvider } from "use-intl";

import { GENERATED_VISUAL_MIME_TYPE } from "@stll/api-contract/generated-visual";
import { STELLA_MCP_APP_MIME_TYPE } from "@stll/api-contract/stella-mcp-app";
import { assertProperty } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import type { RichChatPart } from "@/components/chat/chat-rich-message-part";
import messages from "@/i18n/langs/en.json";

const testState = createTestState({ file: import.meta.path, config: {} });

testState.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");

const unsafeScriptUrl = ["java", "script:alert(1)"].join("");

const {
  ChatRichMessagePart,
  applyMcpAppFrameTitle,
  normalizeUiResourcePart,
  toRenderableMediaSource,
  withMcpAppFrameTitle,
} = await import("@/components/chat/chat-rich-message-part");
const { toSafeId } = await import("@/lib/safe-id");
const { ChatRenderErrorBoundary } =
  await import("@/components/chat/chat-render-error-boundary");

const renderMediaPart = (part: RichChatPart) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatRichMessagePart part={part} />
      </IntlProvider>
    </QueryClientProvider>,
  );

describe("rich chat message parts", () => {
  test("names the outer MCP App frame", () => {
    const frame = { title: "" };

    applyMcpAppFrameTitle(frame, "Interaktivní obsah");

    expect(frame.title).toBe("Interaktivní obsah");
  });

  test("passes an accessible frame title without mutating the sandbox URL", () => {
    const sandboxUrl = new URL("https://api.example.test/mcp-app-sandbox");
    const titledUrl = withMcpAppFrameTitle(sandboxUrl, "Interaktivní obsah");

    expect(sandboxUrl.hash).toBe("");
    expect(
      new URLSearchParams(titledUrl.hash.slice(1)).get("frame-title"),
    ).toBe("Interaktivní obsah");
  });

  test("renders the local fallback after a rich-part failure", () => {
    const boundary = new ChatRenderErrorBoundary({
      surface: "chat-rich-content",
      children: createElement("div", null, "interactive resource"),
      fallback: createElement("div", null, "rich content unavailable"),
    });

    expect(renderToStaticMarkup(boundary.render())).toContain(
      "interactive resource",
    );

    // React merges derived state into the current state.
    boundary.state = {
      ...boundary.state,
      ...ChatRenderErrorBoundary.getDerivedStateFromError(),
    };

    expect(renderToStaticMarkup(boundary.render())).toContain(
      "rich content unavailable",
    );
  });

  test("creates playable sources only for matching safe media", () => {
    const inline = toRenderableMediaSource({
      type: "audio",
      source: { type: "data", value: "Zm9v", mimeType: "audio/mpeg" },
    });
    expect(inline?.type === "url" ? inline.url.href : inline).toBe(
      "data:audio/mpeg;base64,Zm9v",
    );
    // A stored file loads through its owner, not as a bare API URL.
    expect(
      toRenderableMediaSource({
        type: "audio",
        source: {
          type: "url",
          value: "stella://file::file_hearing",
          mimeType: "audio/mpeg",
        },
      }),
    ).toEqual({
      type: "api_file",
      file: { type: "user_file", fileId: "file_hearing", rendition: "content" },
    });
    expect(
      toRenderableMediaSource({
        type: "video",
        source: {
          type: "url",
          value: unsafeScriptUrl,
          mimeType: "video/mp4",
        },
      }),
    ).toBeNull();
    expect(
      toRenderableMediaSource({
        type: "audio",
        source: {
          type: "url",
          value: "https://example.test/audio.mp3",
          mimeType: "video/mp4",
        },
      }),
    ).toBeNull();
  });

  test("does not advertise a caption track when no captions were provided", () => {
    const audio = renderMediaPart({
      type: "audio",
      source: {
        type: "url",
        value: "https://example.test/audio.mp3",
        mimeType: "audio/mpeg",
      },
    });
    const video = renderMediaPart({
      type: "video",
      source: {
        type: "url",
        value: "https://example.test/video.mp4",
        mimeType: "video/mp4",
      },
    });

    expect(audio).toContain("<audio");
    expect(video).toContain("<video");
    expect(audio).not.toContain("<track");
    expect(video).not.toContain("<track");
  });

  test("keeps generated resources outside the MCP renderer", () => {
    const visual = {
      type: "ui-resource",
      resource: {
        uri: "ui://stella/visual/abcdefghijklmnopqrstu",
        mimeType: GENERATED_VISUAL_MIME_TYPE,
        text: "Court overview",
      },
      toolCallId: "visual-call-one",
      toolName: "show_visual",
    } as const satisfies RichChatPart;
    expect(normalizeUiResourcePart(visual)).toBeNull();
    const rendered = renderMediaPart(visual);
    expect(rendered).toContain(messages.chat.richContentUnavailable);
    expect(rendered).not.toContain("<iframe");
    const unknown = {
      ...visual,
      resource: { ...visual.resource, mimeType: "application/json" },
    };
    expect(renderMediaPart(unknown)).toContain(
      messages.chat.richContentUnavailable,
    );
  });

  test("keeps a stella app out of the inline MCP renderer and off the server render", () => {
    const app = {
      type: "ui-resource",
      resource: {
        uri: "ui://stella/case-law-results",
        mimeType: STELLA_MCP_APP_MIME_TYPE,
        text: JSON.stringify({
          input: { query: "unfair dismissal" },
          result: { structuredContent: { results: [] } },
        }),
      },
      toolCallId: "app-call-one",
      toolName: "search_case_law",
    } as const satisfies RichChatPart;
    expect(normalizeUiResourcePart(app)).toBeNull();
    const broken = {
      ...app,
      resource: { ...app.resource, text: "<script></script>" },
    };
    for (const [part, status] of [
      [app, messages.chat.richContentLoading],
      [broken, messages.chat.richContentUnavailable],
    ] as const) {
      const rendered = renderToStaticMarkup(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ChatRichMessagePart
            part={part}
            threadRef={{
              scope: "global",
              threadId: toSafeId<"chatThread">(
                "019df73f-4d68-7002-956c-4e11ad647dab",
              ),
            }}
          />
        </IntlProvider>,
      );
      expect(rendered).toContain(status);
      expect(rendered).not.toContain("<iframe");
    }
  });

  test("normalizes base64 MCP App HTML without weakening its contract", () => {
    const part = normalizeUiResourcePart({
      type: "ui-resource",
      resource: {
        uri: "ui://widget",
        mimeType: "text/html;profile=mcp-app",
        blob: "PHA+V2lkZ2V0PC9wPg==",
      },
      toolCallId: "call-1",
      toolName: "widget",
    });

    expect(part?.resource).toEqual({
      uri: "ui://widget",
      mimeType: "text/html;profile=mcp-app",
      text: "<p>Widget</p>",
    });
    expect(
      normalizeUiResourcePart({
        type: "ui-resource",
        resource: {
          uri: "https://example.test/widget",
          mimeType: "text/html;profile=mcp-app",
          text: "<p>Widget</p>",
        },
        toolCallId: "call-1",
        toolName: "widget",
      }),
    ).toBeNull();
    expect(
      normalizeUiResourcePart({
        type: "ui-resource",
        resource: {
          uri: "ui://widget",
          mimeType: "text/html;profile=mcp-app",
          blob: "A=",
        },
        toolCallId: "call-1",
        toolName: "widget",
      }),
    ).toBeNull();
  });

  test("handles every resource blob without throwing", () => {
    assertProperty(
      "handles every resource blob without throwing",
      fc.property(fc.string(), (blob) => {
        expect(() =>
          normalizeUiResourcePart({
            type: "ui-resource",
            resource: {
              uri: "ui://widget",
              mimeType: "text/html;profile=mcp-app",
              blob,
            },
            toolCallId: "call-1",
            toolName: "widget",
          }),
        ).not.toThrow();
      }),
      {},
    );
  });
});
