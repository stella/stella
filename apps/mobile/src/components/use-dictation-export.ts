import { useRef, useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { useNavigation, useRouter } from "expo-router";
import { useFormatter, useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";

import { shareOut } from "@/components/share-out";
import { epochMilliseconds } from "@/connection/clock";
import { UPLOAD_ORIGIN } from "@/state/document-upload";
import { readLocalFile } from "@/state/local-file";
import { dictationDocument } from "@/state/quick-dictation";
import type { DictationFormat } from "@/state/quick-dictation";

type DictationFileOptions = {
  /** What the file is called wherever it goes. */
  name: string;
  contents: string | Uint8Array;
  consume: (file: File) => Promise<"retain" | "discard">;
};

/** Marks a date or time may carry that a file's name cannot. */
const NOT_IN_FILE_NAMES = /[/\\:]/gu;

/**
 * Each file has a folder of its own, so it can carry its plain name. Only the
 * matter picker needs it to outlive the export action.
 */
const withDictationFile = async ({
  name,
  contents,
  consume,
}: DictationFileOptions) => {
  const folder = new Directory(Paths.cache, `dictation-${randomUUID()}`);
  folder.create();
  const file = new File(folder, name);
  file.create();
  let lifetime: "retain" | "discard" = "discard";
  try {
    await file.write(contents);
    lifetime = await consume(file);
  } finally {
    if (lifetime === "discard" && folder.exists) {
      folder.delete();
    }
  }
};

/**
 * A dictated text as a file: into a matter, where the next sheet asks which
 * one, or to another app through the share sheet.
 */
export const useDictationExport = ({
  keptId,
  onShared,
  plain,
  text,
}: {
  /** The kept dictation the text came from, which goes once a matter has it. */
  keptId: string | undefined;
  /** Another app took the whole text as a file. */
  onShared: () => void;
  /** The text without its formatting marks, for a plain text file. */
  plain: string;
  text: string;
}) => {
  const t = useTranslations("quickDictation");
  const format = useFormatter();
  const navigation = useNavigation();
  const router = useRouter();
  const [preparing, startPreparing] = useTransition();
  const [failed, setFailed] = useState(false);
  const [spokenAt] = useState(epochMilliseconds);
  const prepared = useRef<Directory | null>(null);

  useMountEffect(() => () => {
    const folder = prepared.current;
    prepared.current = null;
    if (folder?.exists === true) {
      folder.delete();
    }
  });

  const exportFile = (destination: "matter" | DictationFormat) => {
    setFailed(false);

    startPreparing(async () => {
      const extension = destination === "matter" ? "docx" : destination;
      const title = t("documentName", {
        when: format.dateTime(spokenAt, {
          dateStyle: "medium",
          timeStyle: "short",
        }),
      });
      const outcome = await Result.tryPromise(async () => {
        const built = await dictationDocument(
          extension === "txt" ? plain : text,
          extension,
        );
        if (built.isErr()) {
          setFailed(true);
          return;
        }
        const document = built.value;
        await withDictationFile({
          name: `${title.replaceAll(NOT_IN_FILE_NAMES, ".")}.${extension}`,
          contents: document.contents,
          consume: async (file) => {
            if (!navigation.isFocused()) {
              return "discard";
            }
            if (destination !== "matter") {
              if (await shareOut({ url: file.uri })) {
                onShared();
              }
              return "discard";
            }
            const facts = await readLocalFile(fetch, file.uri);
            if (facts.isErr()) {
              setFailed(true);
              return "discard";
            }
            if (!navigation.isFocused()) {
              return "discard";
            }
            router.push({
              pathname: "/scan/save",
              params: {
                ...(keptId === undefined ? {} : { keptId }),
                mimeType: document.mimeType,
                name: `${title}.${extension}`,
                origin: UPLOAD_ORIGIN.dictation,
                sha256Hex: facts.value.sha256Hex,
                size: String(facts.value.size),
                uri: file.uri,
              },
            });
            const previous = prepared.current;
            if (previous?.exists === true) {
              previous.delete();
            }
            prepared.current = file.parentDirectory;
            return "retain";
          },
        });
      });
      if (outcome.isErr()) {
        setFailed(true);
      }
    });
  };

  return { exportFile, failed, preparing };
};
