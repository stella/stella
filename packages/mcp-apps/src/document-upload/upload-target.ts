export type UploadTarget = { documentId: string; matterId: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseTarget = (value: unknown): UploadTarget | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { documentId, matterId } = value;
  if (typeof documentId !== "string" || typeof matterId !== "string") {
    return undefined;
  }
  return { documentId, matterId };
};

type UploadTargetControllerOptions = {
  formatLabel: (documentId: string) => string;
  setLabel: (label: string) => void;
  setTarget: (target: UploadTarget | null) => void;
};

export const createUploadTargetController = ({
  formatLabel,
  setLabel,
  setTarget,
}: UploadTargetControllerOptions) => {
  let activeDocumentId: string | undefined;
  let target: UploadTarget | undefined;
  return {
    handleToolInput(documentId: unknown): void {
      target = undefined;
      activeDocumentId =
        typeof documentId === "string" ? documentId : undefined;
      setTarget(null);
      if (activeDocumentId !== undefined) {
        setLabel(formatLabel(activeDocumentId));
      }
    },
    handleToolResult(value: unknown): void {
      const next = parseTarget(value);
      if (next === undefined || next.documentId !== activeDocumentId) {
        return;
      }
      target = next;
      setLabel(formatLabel(next.documentId));
      setTarget(next);
    },
    snapshot(): UploadTarget | undefined {
      return target === undefined ? undefined : { ...target };
    },
  };
};
