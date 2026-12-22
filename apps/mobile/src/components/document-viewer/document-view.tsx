import { useRef } from "react";
import type { ComponentProps } from "react";

import { useLatestCallback, useMountLayoutEffect } from "@stll/ui/effects";

import DocumentDom from "./document-view.dom";
import { watchFirstPage } from "./first-page";

/** Each keyed WebView owns its own deadline, independent of screen rerenders. */
export const DocumentView = ({
  onFailed,
  onReady,
  readChunk,
  readEngine,
  ...props
}: Omit<ComponentProps<typeof DocumentDom>, "onFailed"> & {
  onFailed: () => void;
}) => {
  const watch = useRef<ReturnType<typeof watchFirstPage> | null>(null);
  const failed = useLatestCallback(onFailed);
  useMountLayoutEffect(() => {
    const current = watchFirstPage(failed);
    watch.current = current;
    return () => {
      current.close();
      watch.current = null;
    };
  });

  const fail = () => watch.current?.failed();
  return (
    <DocumentDom
      {...props}
      dom={{
        ...props.dom,
        // The inner page scroller already includes the safe area in clearance.
        // Automatic insets would leave a second gap outside the document.
        automaticallyAdjustContentInsets: false,
        contentInsetAdjustmentBehavior: "never",
        onContentProcessDidTerminate: fail,
        onRenderProcessGone: fail,
        onError: fail,
      }}
      onFailed={fail}
      onReady={() => {
        if (watch.current?.ready()) {
          onReady();
        }
      }}
      readChunk={async (offset, length) => {
        watch.current?.progress(offset);
        return await readChunk(offset, length);
      }}
      {...(readEngine === undefined
        ? {}
        : {
            readEngine: async (offset: number, length: number) => {
              watch.current?.progress(props.size + offset);
              return await readEngine(offset, length);
            },
          })}
    />
  );
};
