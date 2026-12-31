import { type ReactNode, useRef } from "react";

import { panic } from "better-result";

import { useLayoutSyncEffect } from "@stll/ui/effects";
import { ScrollArea } from "@stll/ui/scroll-area";

import type { ContentPreview } from "@/lib/pdf/page-editor/content-edit";

type CanvasProps = {
  preview: ContentPreview;
  zoom: number;
  children: ReactNode;
};
export const PDFContentCanvas = ({ preview, zoom, children }: CanvasProps) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { width, height, columns, rows, pixels } = preview;
  useLayoutSyncEffect(() => {
    const context =
      canvas.current?.getContext("2d") ?? panic("Cannot draw PDF preview");
    context.putImageData(
      new ImageData(new Uint8ClampedArray(pixels), columns, rows),
      0,
      0,
    );
  }, [pixels, columns, rows]);
  return (
    <div className="document-preview-surface h-full">
      <ScrollArea className="h-full">
        <div className="mx-auto w-fit py-4">
          <div
            className="bg-background relative overflow-hidden shadow-md"
            style={{ width: width * zoom, height: height * zoom }}
          >
            <canvas
              aria-hidden="true"
              className="absolute inset-0 size-full"
              ref={canvas}
              width={columns}
              height={rows}
            />
            <div
              className="absolute top-0"
              style={{
                left: 0,
                width,
                height,
                transform: `scale(${zoom})`,
                transformOrigin: "top left",
              }}
            >
              {children}
            </div>
          </div>
        </div>
      </ScrollArea>
    </div>
  );
};
