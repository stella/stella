import {
  apiDownloadFileField,
  apiGet,
  apiUploadDocx,
  apiWrite,
} from "../helpers/api";
import { expectSavedTextTurns } from "../helpers/chat-history";
import { plainDocumentText, readDocumentXml } from "../helpers/docx";
import { loseFirstReply } from "../helpers/lost-reply";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import { apiAnswer } from "../helpers/people";
import { expectRefused } from "../helpers/refusal";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import {
  connectToneMicrophone,
  spokenTones,
  toneRecording,
} from "../helpers/tones";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const RECORDING_NAME = "Client interview.wav";
const TRANSCRIPT_NAME = "Client interview transcript.docx";
const THREAD_ROUTE = /\/chat\/workspaces\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/u;

test(
  "a recording becomes one written transcript, and dictated words reach the chat",
  { tag: CORE_WORKFLOW.recording },
  async ({ ownOrganization, page, request }) => {
    const microphone = await connectToneMicrophone(page, [
      { hertz: 900, seconds: 2 },
      { hertz: 0, seconds: 1 },
      { hertz: 300, seconds: 2 },
    ]);
    const intern = await ownOrganization.addMember("intern", "intern");
    const { user: internUser } = await readOrganizationSession(intern);
    const matter = await createTestWorkspace(request, "client-interview", {
      memberUserIds: [internUser.id],
    });
    // Long enough to be transcribed in three pieces, one for each tone.
    const recording = toneRecording([
      { hertz: 300, seconds: 16 },
      { hertz: 0, seconds: 1 },
      { hertz: 600, seconds: 16 },
      { hertz: 0, seconds: 1 },
      { hertz: 900, seconds: 4 },
    ]);
    const source = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: RECORDING_NAME, mimeType: "audio/wav", buffer: recording },
    );
    const files = async () => {
      const { items } = await apiWrite(request, {
        method: "post",
        path: "v1/entities/:workspaceId/filesystem-tree",
        params: { workspaceId: matter.id },
        body: {},
      });
      return items.flatMap(({ entityId, fields }) =>
        fields.flatMap(({ content, id: fieldId }) =>
          content.type === "file"
            ? [{ entityId, fieldId, name: content.fileName }]
            : [],
        ),
      );
    };

    // The recording is opened from the matter's files. The start reaches the
    // server, its answer is lost, and the person tries again.
    const runs = `/workspaces/${matter.id}/recording-transcriptions/runs`;
    const startKeys = await loseFirstReply(page, {
      method: "POST",
      path: `/v1${runs}`,
    });
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files", ready);
    const row = (name: string) =>
      page
        .locator('[data-slot="workspace-shell-content"]')
        .getByTitle(name, { exact: true });
    // One click selects a file, two open it.
    await row(RECORDING_NAME).dblclick(ready);
    await page
      .getByRole("button", { exact: true, name: "Transcribe" })
      .click(ready);
    const retry = page.getByRole("button", { exact: true, name: "Retry" });
    await expect(retry).toBeVisible(ready);
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/v1${runs}`,
      ready,
    );
    await retry.click(ready);
    const response = await answered;
    expect(startKeys).toHaveLength(2);
    expect(startKeys.at(0), "a start carries its request key").toBeTruthy();
    expect(startKeys.at(1), "the retry repeats the same start").toBe(
      startKeys.at(0),
    );
    expect(response.ok(), "the second start is accepted").toBe(true);
    const {
      runId,
    }: ApiOk<
      "v1/workspaces/:workspaceId/recording-transcriptions/runs",
      "post"
    > = await response.json();

    await expect(
      page.getByText(`Transcript saved as ${TRANSCRIPT_NAME}`, { exact: true }),
    ).toBeVisible(ready);
    await page.getByRole("button", { exact: true, name: "Open" }).click(ready);
    await expect(
      page.locator(".layout-run-text", { hasText: spokenTones(900) }),
      "the transcript opens and shows the end of the recording",
    ).toBeVisible(ready);

    const { run } = await apiGet<
      ApiOk<
        "v1/workspaces/:workspaceId/recording-transcriptions/runs/:runId",
        "get"
      >
    >(request, `${runs}/${runId}`);
    expect(run).toMatchObject({
      status: "completed",
      entityId: source.entityId,
      outputFileName: TRANSCRIPT_NAME,
    });
    const stored = await files();
    expect(
      stored.map(({ name }) => name).toSorted(),
      "two starts give one transcript",
    ).toEqual([TRANSCRIPT_NAME, RECORDING_NAME].toSorted());
    for (const { entityId, fieldId } of stored) {
      const bytes = await apiDownloadFileField(request, matter.id, fieldId);
      if (entityId === source.entityId) {
        expect(bytes.equals(recording), "the recording is unchanged").toBe(
          true,
        );
      } else {
        expect(entityId).toBe(run.outputEntityId);
        expect(
          plainDocumentText(await readDocumentXml(bytes)),
          "every piece is written once, in order, at its time",
        ).toBe(
          [
            "Client interview transcript",
            `0:00 ${spokenTones(300)}`,
            `0:16 ${spokenTones(600)}`,
            `0:33 ${spokenTones(900)}`,
          ].join(""),
        );
      }
    }

    // An intern reads the matter, but starts no second transcript of it.
    const recorded = stored.find(
      ({ entityId }) => entityId === source.entityId,
    );
    expect(
      (await apiAnswer(intern, { method: "GET", path: `${runs}/${runId}` }))
        .status,
    ).toBe(200);
    expectRefused({
      call: "the transcript an intern starts",
      answer: await apiAnswer(intern, {
        method: "POST",
        path: runs,
        data: { entityId: source.entityId, fieldId: recorded?.fieldId },
      }),
      status: 403,
    });
    expect(await files(), "the matter keeps the files it had").toEqual(stored);

    // The same matter's chat, by voice.
    await page.goto(`/chat/workspaces/${matter.id}/new`, {
      waitUntil: "domcontentloaded",
    });
    // The open transcript keeps its own message field beside the matter's.
    const message = page.getByRole("textbox", {
      name: /^Type your question here/u,
    });
    const composer = page
      .locator('[data-slot="composer-frame"]')
      .filter({ has: message });
    await composer
      .getByRole("button", { exact: true, name: "Dictate" })
      .click(ready);
    await expect.poll(microphone.heardAll, ready).toBe(true);
    await composer
      .getByRole("button", { exact: true, name: "Done dictating" })
      .click(ready);
    const dictated = spokenTones(900, 300);
    await expect(message, "everything said is in the message").toHaveText(
      dictated,
      ready,
    );
    await composer.getByRole("button", { name: "Send message" }).click(ready);
    await expect(page).toHaveURL(THREAD_ROUTE, ready);
    const thread = new URL(page.url()).pathname;
    // The page moves to the chat before the server has stored it. The finished
    // answer carries Retry; from then on the chat can be read.
    await expect(
      page.getByRole("log").getByRole("button", { exact: true, name: "Retry" }),
    ).toBeVisible(ready);
    await expectSavedTextTurns(request, thread, [dictated]);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("log").getByText(dictated, { exact: true }),
    ).toBeVisible(ready);
    await expectSavedTextTurns(request, thread, [dictated]);
  },
);
