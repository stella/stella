import type { CSSProperties } from "react";

import { panic } from "better-result";

import { MailIcon } from "../icons";
import { ReviewAuthorAvatar } from "../review/review-author-avatar";
import { DocumentMark } from "./document-mark";
import { MatterIcon } from "./matter-icon";
import {
  SETUP_ARRIVAL_EDGE_CLASS_NAME,
  SETUP_ARRIVAL_FILM,
  SETUP_ARRIVAL_NOTICE_PX,
  SETUP_ARRIVAL_ROW_PX,
  SETUP_ARRIVAL_WAIT_PX,
  type SetupArrivalContract,
  type SetupArrivalKind,
} from "./setup-arrival.shared";
import { SetupDone, SetupScene, SetupSurface } from "./setup-stage";
import { TruncatedText } from "./truncated-text";

/** Someone who joins the team arrives by the name they go by. */
type Arrival = SetupArrivalContract<SetupArrivalKind | "person">;

/**
 * An email, a scan or a colleague drops into the matter and the matter says
 * so. Its film is in `setup-stage.css`; without motion it is the last moment.
 */
export const SetupArrival = ({ done, item, matter }: Arrival) => (
  <SetupScene name="arrival">
    <div
      className="absolute inset-x-6 top-2 bottom-0 flex flex-col items-center justify-center"
      style={{ paddingBottom: SETUP_ARRIVAL_NOTICE_PX }}
    >
      <div className="relative w-full max-w-90">
        <SetupSurface
          className={`overflow-hidden ${SETUP_ARRIVAL_EDGE_CLASS_NAME}`}
        >
          <div className="flex h-12 items-center gap-3 px-4">
            <MatterIcon
              className="size-6 shrink-0"
              matter={{ color: null, id: matter, name: matter }}
            />
            <TruncatedText className="text-sm font-medium" hint={false}>
              {matter}
            </TruncatedText>
          </div>
          <div
            className="border-t bg-(--option-blue)/12"
            data-setup-arrival="land"
            style={timing("land")}
          >
            <Item {...item} />
          </div>
          <div className="flex h-13 items-center gap-3 border-t px-4">
            <span className="flex size-8 shrink-0 items-center justify-center">
              <DocumentMark className="size-6" kind="word" />
            </span>
            <TruncatedText className="text-sm font-medium" hint={false}>
              <bdi>{matter}.docx</bdi>
            </TruncatedText>
          </div>
        </SetupSurface>
        <div
          className="absolute inset-x-0"
          data-setup-arrival="drop"
          style={{ ...timing("drop"), top: -SETUP_ARRIVAL_WAIT_PX }}
        >
          <SetupSurface className={SETUP_ARRIVAL_EDGE_CLASS_NAME}>
            <Item {...item} />
          </SetupSurface>
        </div>
        <div
          className="absolute -end-2"
          data-setup-arrival="notice"
          style={{ ...timing("notice"), bottom: -SETUP_ARRIVAL_NOTICE_PX }}
        >
          <SetupDone className={SETUP_ARRIVAL_EDGE_CLASS_NAME} label={done} />
        </div>
      </div>
    </div>
  </SetupScene>
);

const ItemMark = ({ kind, title }: Pick<Arrival["item"], "kind" | "title">) => {
  switch (kind) {
    case "email":
      return <MailIcon className="text-muted-foreground size-5" />;
    case "scan":
      return <DocumentMark className="size-6" kind="pdf" />;
    case "person":
      return <ReviewAuthorAvatar className="text-3xs size-8" name={title} />;
    default:
      kind satisfies never;
      return panic("Unknown arrival in the setup picture");
  }
};

const Item = ({ detail, kind, title }: Arrival["item"]) => (
  <span className="flex h-14 items-center gap-3 px-4">
    <span className="flex size-8 shrink-0 items-center justify-center">
      <ItemMark kind={kind} title={title} />
    </span>
    <span className="flex min-w-0 flex-col">
      <TruncatedText className="text-sm font-medium" hint={false}>
        {title}
      </TruncatedText>
      <TruncatedText className="text-muted-foreground text-xs" hint={false}>
        {detail}
      </TruncatedText>
    </span>
  </span>
);

const timing = (moment: keyof typeof SETUP_ARRIVAL_FILM): CSSProperties => ({
  animationDelay: `${String(SETUP_ARRIVAL_FILM[moment].delay)}ms`,
  animationDuration: `${String(SETUP_ARRIVAL_FILM[moment].duration)}ms`,
  ...(moment === "drop"
    ? {
        "--setup-arrival-drop": `${String(SETUP_ARRIVAL_WAIT_PX + SETUP_ARRIVAL_ROW_PX)}px`,
      }
    : {}),
});
