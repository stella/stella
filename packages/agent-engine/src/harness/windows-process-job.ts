import { Result, TaggedError } from "better-result";
import { dlopen, FFIType } from "bun:ffi";

// Windows x64/arm64 ABI: BASIC_LIMIT_INFORMATION (64), IO_COUNTERS (48), then
// four SIZE_Ts. HANDLEs are integers, never FFI virtual-address pointers.
const EXTENDED_LIMIT_INFORMATION_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
/**
 * A program that asks to run outside the job may, as in the holder's own job
 * (`windows_process_job.rs`): without it Windows refuses to start it.
 */
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x08_00;
// BASIC_ACCOUNTING_INFORMATION: four LARGE_INTEGERs, then four DWORDs.
const BASIC_ACCOUNTING_INFORMATION_SIZE = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const PROCESS_SET_QUOTA_AND_TERMINATE = 0x01_01;

export class ProcessJobError extends TaggedError("ProcessJobError")<{
  message: string;
  cause?: unknown;
}> {}

const JOB_SYMBOLS = {
  CreateJobObjectW: {
    args: [FFIType.ptr, FFIType.ptr],
    returns: FFIType.u64,
  },
  OpenProcess: {
    args: [FFIType.u32, FFIType.i32, FFIType.u32],
    returns: FFIType.u64,
  },
  AssignProcessToJobObject: {
    args: [FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
  SetInformationJobObject: {
    args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
    returns: FFIType.i32,
  },
  QueryInformationJobObject: {
    args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
    returns: FFIType.i32,
  },
  TerminateJobObject: {
    args: [FFIType.u64, FFIType.u32],
    returns: FFIType.i32,
  },
  CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  GetLastError: { args: [], returns: FFIType.u32 },
} as const;

const openJobLibrary = () => dlopen("kernel32.dll", JOB_SYMBOLS);
const jobApi = (() => {
  const loaded: { library?: ReturnType<typeof openJobLibrary> } = {};
  return () => (loaded.library ??= openJobLibrary()).symbols;
})();

export type ProcessJob = {
  /** End every process in the job; safe to repeat. */
  terminate: () => void;
  /** Whether a process is left in the job. */
  occupied: () => boolean;
  /** Let go of the job. Ends nothing. */
  close: () => void;
};

/**
 * A job object around the running process `pid`, a child this process has
 * not waited for (so the id is still its). Everything it starts from now on
 * is in the job too. The job is found by its handle alone, never by an id,
 * and ends nothing when the handle closes.
 */
export const createProcessJob = (
  pid: number,
): Result<ProcessJob, ProcessJobError> => {
  const loaded = Result.try(jobApi);
  if (Result.isError(loaded)) {
    return Result.err(
      new ProcessJobError({
        message: "The job functions could not be loaded.",
        cause: loaded.error.cause,
      }),
    );
  }
  const api = loaded.value;
  const failed = (operation: string) =>
    new ProcessJobError({
      message: `${operation} failed (Windows error ${String(api.GetLastError())})`,
    });
  const job = api.CreateJobObjectW(null, null);
  if (job === 0n) {
    return Result.err(failed("CreateJobObject"));
  }
  const refuse = (operation: string) => {
    const error = failed(operation);
    api.CloseHandle(job);
    return Result.err(error);
  };
  const limits = new Uint8Array(EXTENDED_LIMIT_INFORMATION_SIZE);
  new DataView(limits.buffer).setUint32(
    LIMIT_FLAGS_OFFSET,
    JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    true,
  );
  if (
    api.SetInformationJobObject(
      job,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
      limits,
      limits.byteLength,
    ) === 0
  ) {
    return refuse("SetInformationJobObject");
  }
  const process = api.OpenProcess(PROCESS_SET_QUOTA_AND_TERMINATE, 0, pid);
  if (process === 0n) {
    return refuse("OpenProcess");
  }
  const assigned = api.AssignProcessToJobObject(job, process);
  const refused = assigned === 0 ? refuse("AssignProcessToJobObject") : null;
  api.CloseHandle(process);
  if (refused !== null) {
    return refused;
  }
  return Result.ok({
    terminate: () => {
      api.TerminateJobObject(job, 1);
    },
    occupied: () => {
      const accounting = new Uint8Array(BASIC_ACCOUNTING_INFORMATION_SIZE);
      return (
        api.QueryInformationJobObject(
          job,
          JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
          accounting,
          accounting.byteLength,
          null,
        ) !== 0 &&
        new DataView(accounting.buffer).getUint32(
          ACTIVE_PROCESSES_OFFSET,
          true,
        ) > 0
      );
    },
    close: () => {
      api.CloseHandle(job);
    },
  });
};
