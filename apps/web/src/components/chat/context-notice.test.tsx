import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type { ChatMessageMetadata } from "@/components/chat/chat-ui-tools";
import {
  AnsweredFromVersionNotice,
  ContextNotice,
  LocalRunNotices,
  VersionChangeNotice,
} from "@/components/chat/context-notice";
import { shownLocalRunNotices } from "@/components/chat/local-run-notices.logic";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";

const render = (metadata: ChatMessageMetadata | undefined) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ContextNotice metadata={metadata} />
    </IntlProvider>,
  );

describe("an answer's context notice", () => {
  test("says that earlier history was left out of the answer's context", () => {
    const markup = render({ contextNotice: { type: "history-trimmed" } });

    expect(markup).toContain('role="status"');
    expect(markup).toContain(messages.chat.historyTrimmed);
  });

  test("says the coding agent started over from the chat's messages", () => {
    const markup = render({ contextNotice: { type: "session-not-resumed" } });

    expect(markup).toContain('role="status"');
    expect(markup).toContain(
      messages.chat.localRun.sessionNotResumed.replace("'", "&#x27;"),
    );
  });

  test("stays hidden on an answer whose context left nothing out", () => {
    expect(render(undefined)).toBe("");
    expect(render({})).toBe("");
  });

  test("stays hidden once the live stream withdraws a replaced attempt's notice", () => {
    expect(render({ contextNotice: null })).toBe("");
  });
});

describe("the earlier version an answer went by", () => {
  const renderVersion = (metadata: ChatMessageMetadata | undefined) =>
    renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AnsweredFromVersionNotice metadata={metadata} />
      </IntlProvider>,
    );

  test("is named under the answer", () => {
    expect(renderVersion({ answeredFromVersion: 3 })).toContain(
      ">Based on version 3<",
    );
  });

  test("stays out of an answer that went by no earlier version", () => {
    expect(renderVersion(undefined)).toBe("");
    expect(renderVersion({})).toBe("");
  });
});

test("the version a chat goes on with is named only where it changes", () => {
  const renderChange = (version: number | undefined) =>
    renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <VersionChangeNotice version={version} />
      </IntlProvider>,
    );

  expect(renderChange(3)).toContain(">Document version 3<");
  expect(renderChange(undefined)).toBe("");
});

const renderNotices = (
  metadata: ChatMessageMetadata | undefined,
  isTurnActive = true,
) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <LocalRunNotices isTurnActive={isTurnActive} metadata={metadata} />
      </FormattingProvider>
    </IntlProvider>,
  );

const { notices } = messages.chat.localRun;

const EMPTY_REGION =
  '<span aria-live="polite" class="sr-only" role="status"></span>';

describe("what an answer's local run said about itself", () => {
  test("reads each notice as one quiet line in one polite live region", () => {
    const markup = renderNotices({
      localRunNotices: [
        { kind: "config_warning" },
        { kind: "capability_unavailable", capability: "browser" },
        { kind: "capability_unavailable", capability: "skills" },
        { kind: "retrying", status: "retrying", attempt: 2, maxAttempts: 5 },
      ],
    });

    expect(markup.match(/role="status"/gu)).toHaveLength(1);
    expect(markup).toContain('aria-live="polite"');
    expect(markup.match(/<p /gu)).toHaveLength(4);
    // Read once, by the live region; the visible lines are not read again.
    expect(markup.split(notices.configWarning)).toHaveLength(3);
    expect(markup).toContain('<div aria-hidden="true">');
    expect(markup).toContain(notices.browserUnavailable);
    expect(markup).toContain(notices.skillsUnavailable);
    expect(markup).toContain("is trying again (attempt 2 of 5).");
  });

  test("a sign-in that ends soon reads the days it can end between, in the member's locale", () => {
    const markup = renderNotices({
      localRunNotices: [
        {
          kind: "sign_in_ending",
          from: "2026-12-10T09:00:00Z",
          until: "2026-12-13T09:00:00Z",
        },
      ],
    });
    expect(markup.match(/<p /gu)).toHaveLength(1);
    expect(markup).toContain(
      "will need you to sign in again between Dec 10, 2026 and Dec 13, 2026.",
    );
    expect(markup).not.toContain("2026-12-13T09:00:00Z");
  });

  test("a problem the agent reported reads as the agent's, not as its settings", () => {
    const markup = renderNotices({
      localRunNotices: [{ kind: "agent_notice" }],
    });
    expect(markup.split(notices.agentNotice)).toHaveLength(3);
    expect(markup).not.toContain(notices.configWarning);
  });

  test("a retry without a count reads without one, and a recovered one says so", () => {
    expect(
      renderNotices({
        localRunNotices: [
          {
            kind: "retrying",
            status: "retrying",
            attempt: null,
            maxAttempts: null,
          },
        ],
      }),
    ).toContain(notices.retrying);
    const recovered = renderNotices({
      localRunNotices: [
        { kind: "retrying", status: "recovered", attempt: 2, maxAttempts: 5 },
      ],
    });
    expect(recovered).toContain(notices.recovered);
    expect(recovered).not.toContain(notices.retrying);
  });

  test("a retry that ended with its turn leaves only the region, which says nothing", () => {
    const markup = renderNotices({
      localRunNotices: [
        { kind: "retrying", status: "ended", attempt: 1, maxAttempts: 5 },
      ],
    });
    expect(markup).toBe(EMPTY_REGION);
  });

  test("a retry still under way when the turn stopped running reads as ended", () => {
    const metadata: ChatMessageMetadata = {
      localRunNotices: [
        { kind: "config_warning" },
        { kind: "retrying", status: "retrying", attempt: 2, maxAttempts: 5 },
      ],
    };
    expect(renderNotices(metadata)).toContain("(attempt 2 of 5)");
    const stopped = renderNotices(metadata, false);
    expect(stopped).not.toContain("trying again");
    expect(stopped).toContain(notices.configWarning);
  });

  test("an answer whose run said nothing holds only the empty region, so its first notice is announced", () => {
    expect(renderNotices(undefined)).toBe(EMPTY_REGION);
    expect(renderNotices({})).toBe(EMPTY_REGION);
    expect(renderNotices({ localRunNotices: [] })).toBe(EMPTY_REGION);
  });
});

describe("an agent that went silent", () => {
  const silent: ChatMessageMetadata = {
    localRunNotices: [{ kind: "config_warning" }],
    localRunSilence: "silent",
  };

  test("says so beside the run's notices, only while the turn runs", () => {
    const markup = renderNotices(silent);
    expect(markup).toContain(notices.silent);
    expect(markup).toContain(notices.configWarning);
    const stopped = renderNotices(silent, false);
    expect(stopped).not.toContain(notices.silent);
    expect(stopped).toContain(notices.configWarning);
    expect(renderNotices({ localRunNotices: [], localRunSilence: null })).toBe(
      EMPTY_REGION,
    );
  });
});

describe("whether an earlier answer draws its run's notices", () => {
  test("goes by the notices it shows, not by the metadata it carries", () => {
    expect(shownLocalRunNotices({ localRunNotices: [] }, false)).toEqual([]);
    expect(
      shownLocalRunNotices(
        {
          localRunNotices: [
            {
              kind: "retrying",
              status: "retrying",
              attempt: 1,
              maxAttempts: 5,
            },
          ],
        },
        false,
      ),
    ).toEqual([]);
    expect(
      shownLocalRunNotices(
        { localRunNotices: [{ kind: "config_warning" }] },
        false,
      ),
    ).toEqual([{ kind: "config_warning" }]);
  });
});
