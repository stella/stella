import { describe, expect, test } from "bun:test";

import {
  dictationNoticeCopy,
  isDictationNoticeSnapshot,
} from "../src/mainview/dictation-notice";

describe("dictation notice", () => {
  test("an unasked microphone is asked for, on every platform", () => {
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(
        dictationNoticeCopy({ fix: "request", kind: "microphone" }, platform),
      ).toEqual({ action: "allow", body: "allowBody", title: "title" });
    }
  });

  test("any other microphone opens the platform's privacy page", () => {
    const openSettings = { fix: "openSettings", kind: "microphone" } as const;
    expect(dictationNoticeCopy(openSettings, "mac")).toEqual({
      action: "openSettingsMac",
      body: "checkBodyMac",
      title: "title",
    });
    expect(dictationNoticeCopy(openSettings, "windows")).toEqual({
      action: "openSettingsPc",
      body: "checkBodyPc",
      title: "title",
    });
  });

  test("sound without speech opens the sound input settings", () => {
    const nothing = { fix: "openSound", kind: "nothingHeard" } as const;
    expect(dictationNoticeCopy(nothing, "mac")).toEqual({
      action: "openSoundMac",
      body: "nothingBody",
      title: "nothingTitle",
    });
    expect(dictationNoticeCopy(nothing, "windows")).toEqual({
      action: "openSoundPc",
      body: "nothingBody",
      title: "nothingTitle",
    });
  });

  test("without a settings page the notice still says what happened", () => {
    expect(
      dictationNoticeCopy({ fix: null, kind: "microphone" }, "other"),
    ).toEqual({ action: null, body: "checkBodyPc", title: "title" });
    expect(
      dictationNoticeCopy({ fix: null, kind: "nothingHeard" }, "other"),
    ).toEqual({ action: null, body: "nothingBody", title: "nothingTitle" });
  });

  test("a silent input offers another microphone on every platform", () => {
    const snapshot = {
      fix: "chooseMicrophone",
      inputDevice: "AirPods Pro 3",
      kind: "microphoneSilent",
      missing: null,
    } as const;
    expect(isDictationNoticeSnapshot(snapshot)).toBe(true);
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(dictationNoticeCopy(snapshot, platform)).toEqual({
        action: "chooseMicrophone",
        body: "silentBody",
        title: "noSound",
      });
    }
  });

  test("a closed lid leads to the microphone choice", () => {
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(
        dictationNoticeCopy(
          { fix: "chooseMicrophone", kind: "lidClosed" },
          platform,
        ),
      ).toEqual({
        action: "chooseMicrophone",
        body: "lidClosedBody",
        title: "lidClosedTitle",
      });
    }
  });

  test("a missing microphone leads to the microphone choice", () => {
    expect(
      dictationNoticeCopy(
        { fix: "chooseMicrophone", kind: "microphoneMissing" },
        "mac",
      ),
    ).toEqual({
      action: "chooseMicrophone",
      body: "missingBody",
      title: "missingTitle",
    });
  });

  test("a withdrawn model leads to the model choice", () => {
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(
        dictationNoticeCopy(
          { fix: "chooseModel", kind: "modelWithdrawn" },
          platform,
        ),
      ).toEqual({
        action: "chooseModel",
        body: "modelBody",
        title: "modelTitle",
      });
    }
  });

  test("a dictation cut at its length limit offers nothing to fix", () => {
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(
        dictationNoticeCopy({ fix: null, kind: "lengthLimit" }, platform),
      ).toEqual({
        action: null,
        body: "limitBody",
        title: "limitTitle",
      });
    }
  });

  test("a cloud-partial dictation offers nothing to fix", () => {
    expect(
      isDictationNoticeSnapshot({
        fix: null,
        inputDevice: null,
        kind: "cloudPartial",
        missing: null,
      }),
    ).toBe(true);
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(
        dictationNoticeCopy({ fix: null, kind: "cloudPartial" }, platform),
      ).toEqual({
        action: null,
        body: "cloudPartialBody",
        title: "cloudPartialTitle",
      });
    }
  });

  test("a spoken instruction left out offers nothing to fix", () => {
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(
        dictationNoticeCopy(
          { fix: null, kind: "instructionNotApplied" },
          platform,
        ),
      ).toEqual({
        action: null,
        body: "instructionBody",
        title: "instructionTitle",
      });
    }
  });

  test("only an unread paste offers the shortcut for that app", () => {
    for (const [platform, kind, shortcut] of [
      ["mac", "pasteUnread", "Command+V"],
      ["windows", "pasteUnread", "Ctrl+V"],
      ["windows", "pasteUnreadInsert", "Shift+Insert"],
      ["windows", "pasteReplaced", null],
    ] as const) {
      const snapshot = { fix: null, inputDevice: null, kind, missing: null };
      expect(isDictationNoticeSnapshot(snapshot)).toBe(true);
      const copy = dictationNoticeCopy(snapshot, platform);
      expect(copy.title).toBe("pasteTitle");
      expect(copy.action).toBeNull();
      expect(copy.body === "pasteUnreadBody" ? copy.shortcut : null).toBe(
        shortcut,
      );
      expect(copy.body).toBe(
        shortcut === null ? "pasteReplacedBody" : "pasteUnreadBody",
      );
    }
  });

  test("only the native side's states are accepted", () => {
    const valid = {
      fix: "request",
      inputDevice: null,
      kind: "microphone",
      missing: null,
    };
    expect(isDictationNoticeSnapshot(valid)).toBe(true);
    expect(
      isDictationNoticeSnapshot({
        fix: "openSound",
        inputDevice: "AirPods Pro 3",
        kind: "nothingHeard",
        missing: null,
      }),
    ).toBe(true);
    expect(
      isDictationNoticeSnapshot({
        fix: "chooseMicrophone",
        inputDevice: null,
        kind: "lidClosed",
        missing: null,
      }),
    ).toBe(true);
    expect(isDictationNoticeSnapshot({ ...valid, fix: null })).toBe(true);
    expect(isDictationNoticeSnapshot({ ...valid, fix: "launch" })).toBe(false);
    expect(isDictationNoticeSnapshot({ ...valid, kind: "other" })).toBe(false);
    expect(isDictationNoticeSnapshot({ ...valid, inputDevice: 3 })).toBe(false);
    expect(isDictationNoticeSnapshot({ ...valid, missing: 1 })).toBe(false);
    expect(isDictationNoticeSnapshot({ fix: null })).toBe(false);
    expect(isDictationNoticeSnapshot(null)).toBe(false);
  });

  test("pasteReplaced offers retype only when fix is retype", () => {
    expect(
      isDictationNoticeSnapshot({
        fix: "retype",
        inputDevice: null,
        kind: "pasteReplaced",
        missing: null,
      }),
    ).toBe(true);
    for (const platform of ["mac", "windows", "other"] as const) {
      expect(
        dictationNoticeCopy({ fix: null, kind: "pasteReplaced" }, platform),
      ).toEqual({
        action: null,
        body: "pasteReplacedBody",
        title: "pasteTitle",
      });
      expect(
        dictationNoticeCopy({ fix: "retype", kind: "pasteReplaced" }, platform),
      ).toEqual({
        action: "retype",
        body: "pasteReplacedBody",
        title: "pasteTitle",
      });
    }
  });
});
