import type {
  SHAREPOINT_WRITE_RUN_STATUS,
  SharepointWriteRunOutcome,
} from "@stll/api-contract/sharepoint";

const RUN_ID = "019a0000-0000-7000-8000-0000000000aa";

type EndedWrite =
  | {
      status: typeof SHAREPOINT_WRITE_RUN_STATUS.completed;
      outcome: SharepointWriteRunOutcome;
      link: unknown;
    }
  | {
      status: typeof SHAREPOINT_WRITE_RUN_STATUS.refused;
      error: { status: number; code: string };
    }
  | { status: typeof SHAREPOINT_WRITE_RUN_STATUS.unknown }
  | { status: typeof SHAREPOINT_WRITE_RUN_STATUS.running };

/** The API's side of background writes: each start answers with a run id. */
export const sharepointWriteRunServer = () => {
  let ended: EndedWrite | null = null;
  return {
    /** Starts a write that has ended by the time it is first read. */
    start: (write: EndedWrite) => {
      ended = write;
      return Response.json({ run: { id: RUN_ID, status: "queued" } });
    },
    /** The answer to a read of the run; null for any other request. */
    read: (pathname: string) => {
      if (
        ended === null ||
        !pathname.includes("/sharepoint/write-runs/") ||
        !pathname.endsWith(RUN_ID)
      ) {
        return null;
      }
      return Response.json({
        run: {
          id: RUN_ID,
          status: ended.status,
          outcome: ended.status === "completed" ? ended.outcome : null,
          error:
            ended.status === "refused"
              ? { ...ended.error, message: "Refused", hint: null }
              : null,
        },
        link: ended.status === "completed" ? ended.link : null,
      });
    },
  };
};
