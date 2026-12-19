import type { RenderTask } from "@/lib/pdf/viewer-loader";

type FakeRenderTaskOptions = {
  readonly promise: Promise<void>;
  readonly cancel?: () => void;
};

export const fakeRenderTask = ({
  promise,
  cancel = () => undefined,
}: FakeRenderTaskOptions) =>
  ({
    promise,
    cancel,
  }) satisfies RenderTask;
