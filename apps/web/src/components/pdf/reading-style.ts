import { useState } from "react";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { usePdfSignPlacementStore } from "@/components/inspector/pdf-sign-placement-store";
import { PDF_READING_STYLE_STORAGE_KEY } from "@/lib/account/storage-keys";
import { useUserStorageState } from "@/lib/account/use-user-storage-state";

export const readingThemes = [
  { id: "system", label: "appearance.system" },
  { id: "light", label: "appearance.light" },
  { id: "sepia", label: "workspaces.pdf.reader.sepia" },
  { id: "dark", label: "appearance.dark" },
] as const;
export const readingFaces = [
  { id: "serif", label: "workspaces.pdf.reader.serif" },
  { id: "sansSerif", label: "workspaces.pdf.reader.sansSerif" },
] as const;
export const smallestStep = -3;
export const largestStep = 8;

export type ReadingStyle = {
  face: (typeof readingFaces)[number]["id"];
  theme: (typeof readingThemes)[number]["id"];
  step: number;
};

export const decodeReadingStyle = (raw: string | null): ReadingStyle => {
  const [face, theme, size] = (raw ?? "").split("/");

  return {
    face: readingFaces.find((item) => item.id === face)?.id ?? "serif",
    theme: readingThemes.find((item) => item.id === theme)?.id ?? "system",
    step: parseIntegerToken(size ?? "", {
      min: smallestStep,
      max: largestStep,
    }).unwrapOr(0),
  };
};

export const readingSize = (step: number) => Math.round(17 * 1.1 ** step);

const useReadingStyle = () =>
  useUserStorageState({
    baseKey: PDF_READING_STYLE_STORAGE_KEY,
    area: "local",
    decode: decodeReadingStyle,
    encode: ({ face, theme, step }) => [face, theme, step].join("/"),
  });

type PdfReadingOptions = {
  fieldId: string;
  isPdf: boolean;
  organizing: boolean;
};

export const usePdfReading = ({
  fieldId,
  isPdf,
  organizing,
}: PdfReadingOptions) => {
  const [readingField, setReadingField] = useState<string | null>(null);
  const style = useReadingStyle();
  const placingStamp = usePdfSignPlacementStore(
    (s) => s.session?.fieldId === fieldId,
  );
  const ready = isPdf && !placingStamp && !organizing;
  const reading = ready && readingField === fieldId;
  return {
    settings: reading ? style : undefined,
    toggle: ready ? () => setReadingField(reading ? null : fieldId) : undefined,
    view: reading
      ? { style: style.value, close: () => setReadingField(null) }
      : undefined,
  };
};
