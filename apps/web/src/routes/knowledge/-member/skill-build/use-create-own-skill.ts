import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import {
  invokeAppOnlyWrite,
  invokeCapability,
} from "@/lib/capabilities/capability-request";
import { type ChatThreadId, toChatThreadId } from "@/lib/chat-thread-ref";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  type CreatedOwnSkill,
  type OwnFilesCheck,
  type OwnFilesForm,
  type OwnFilesPrefill,
  shownFields,
} from "@/routes/knowledge/-member/skill-build/own-files.logic";

/** Names listed in the notice; the skill's files hold the rest. */
const NAMES_SHOWN = 5;

type RecordBuildArgs = { skillId: string; thread: ChatThreadId | null };

type UseCreateOwnSkillOptions = {
  /** A chat of its own for the checks that were turned on. */
  createCheckThread: () => ChatThreadId;
  form: OwnFilesForm;
  /** The skill is stored; `checks` run in `thread`, null when none is on. */
  onCreated: (
    skill: CreatedOwnSkill,
    run: { checks: readonly OwnFilesCheck[]; thread: ChatThreadId } | null,
  ) => void;
  /** The pack is stored, its build record not yet. */
  onStored: (stored: NonNullable<OwnFilesForm["stored"]>) => void;
  /** What fields nobody touched hold. */
  prefill: OwnFilesPrefill;
};

/** Stores the chosen files as a skill, then the record of how it was made. */
export const useCreateOwnSkill = ({
  createCheckThread,
  form,
  onCreated,
  onStored,
  prefill,
}: UseCreateOwnSkillOptions) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const format = useFormatter();
  const queryClient = useQueryClient();
  const { checks, stored } = form;
  const { country, language } = shownFields(form, prefill);

  // Two writes with a refresh each: a pack stored before its record failed is
  // in the skills list already.
  const storePack = resourceMutation({
    mutation: "uploadSkillPack",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      body,
      replay,
    }: {
      body: { file: File; scope: "private" };
      replay: IdempotentRequest;
    }) =>
      await invokeCapability("skills.upload", async (request) => {
        const { id, name, skippedFiles } = unwrapApiResponse(
          await api.skills.upload.post(body, {
            ...request,
            headers: {
              "Idempotency-Key": replay.headers["Idempotency-Key"],
              ...request.headers,
            },
          }),
        );
        return { skill: { id, name }, skippedFiles };
      }),
  });
  const recordBuild = resourceMutation({
    mutation: "createSkillBuild",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ skillId, thread }: RecordBuildArgs) =>
      await invokeAppOnlyWrite("skill-builds.create", async () =>
        unwrapApiResponse(
          await api["skill-builds"].post({
            mode: "own_files",
            skillId: toSafeId<"agentSkill">(skillId),
            threadId: thread === null ? null : toSafeId<"chatThread">(thread),
            country,
            language,
          }),
        ),
      ),
  });

  const submit = useIdempotentSubmit();
  const creating = useSingleFlight();
  const storeSkill = async (pack: File) => {
    const saved =
      stored ??
      (await submit.run({
        operation: "skills.upload",
        body: { file: pack, scope: "private" as const },
        send: async (body, replay) => await storePack({ body, replay }),
      }));
    onStored(saved);
    const { skill, skippedFiles } = saved;
    const thread = checks.length === 0 ? null : createCheckThread();
    const { build, names } = await recordBuild({ skillId: skill.id, thread });
    return {
      names,
      run:
        thread === null
          ? null
          : {
              checks,
              // The first attempt's chat, when its answer never arrived.
              thread:
                build.threadId === null
                  ? thread
                  : toChatThreadId(build.threadId),
            },
      skill,
      skippedFiles,
    };
  };
  const createSkill = async (pack: File) => {
    const created = await Result.tryPromise({
      try: async () => await storeSkill(pack),
      catch: (cause: unknown): unknown => cause,
    });
    if (Result.isError(created)) {
      notifyUserError(created.error, t("common.unexpectedError"));
      return;
    }
    const { names, run, skill, skippedFiles } = created.value;
    if (skippedFiles.length > 0) {
      stellaToast.add({
        title: t("knowledge.agentSkills.skippedFiles", {
          count: skippedFiles.length,
        }),
        description: format.list(
          skippedFiles.slice(0, NAMES_SHOWN).map(({ path }) => path),
        ),
        type: "warning",
      });
    }
    if (names.status === "not_scanned") {
      stellaToast.add({ title: tNew("namesNotScanned"), type: "warning" });
    } else if (names.names.length > 0) {
      stellaToast.add({
        title: tNew("namesFound"),
        description: format.list(
          names.names.slice(0, NAMES_SHOWN).map(({ value }) => value),
        ),
        type: "warning",
      });
    }
    onCreated(skill, run);
  };

  return {
    create: async (pack: File) =>
      await creating.run(async () => await createSkill(pack)),
    pending: creating.pending,
  };
};
