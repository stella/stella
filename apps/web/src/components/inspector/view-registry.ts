import { createElement } from "react";
import type { ReactElement, ReactNode } from "react";

import { panic } from "better-result";

import type { InspectorEntityTabInactiveIcon } from "@stll/ui/inspector";

import type {
  GenericTab,
  InspectorOwnerRouteId,
  InspectorTab,
} from "@/components/inspector/inspector-store-types";

/**
 * Module-global registry of inspector view kinds. Each route (or
 * shared module) registers the renderer + rail icon for the
 * inspector tab types it owns; the inspector panel dispatches
 * through the registry instead of switching on a closed union.
 *
 * Registrations are idempotent by `type` — re-registering the same
 * kind replaces the previous entry. This keeps HMR sane and lets
 * a route's lazy chunk re-import its registration without leaking
 * stale renderers.
 */
export type InspectorViewKind = string;

/**
 * Compile-time bound enforcing payloads that survive HTML's
 * structured-clone algorithm — the wire format BroadcastChannel,
 * `postMessage`, IndexedDB, and any future cross-context sync use.
 *
 * Hits as a type error at the `openView` call site when a payload
 * smuggles a function, class instance, symbol, or other unclonable
 * value. Catching it at the boundary keeps the runtime guard in
 * `postTabs` as a defense in depth, not the only line.
 *
 * Allowed: primitives, plain object/array trees, Date / RegExp /
 * Blob / File / ArrayBuffer / DataView / URL, Map / Set of the
 * same. Disallowed: `Function`, `symbol`, `bigint` is allowed
 * because structured clone supports it.
 *
 * Behaviour: each disallowed leaf collapses to a descriptive error
 * string in the type position. Distributed conditional types fan
 * the check across union members so a union containing a function
 * fails the same way.
 */
type StructuredCloneLeaf =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined
  | Date
  | RegExp
  | Blob
  | File
  | ArrayBuffer
  | DataView
  | URL;

export type StructuredCloneable<T> = [T] extends [StructuredCloneLeaf]
  ? T
  : T extends symbol
    ? "Error: symbols are not structured-cloneable"
    : T extends (...args: never[]) => unknown
      ? "Error: functions are not structured-cloneable; pass identifiers and re-derive actions inside the view, or keep handler state in a module-level store"
      : T extends Map<infer K, infer V>
        ? Map<StructuredCloneable<K>, StructuredCloneable<V>>
        : T extends Set<infer V>
          ? Set<StructuredCloneable<V>>
          : T extends readonly (infer U)[]
            ? readonly StructuredCloneable<U>[]
            : T extends object
              ? { [K in keyof T]: StructuredCloneable<T[K]> }
              : T;

/**
 * Shape of a tab as it flows into a registered view's render and
 * rail-icon functions. Mirrors `InspectorTab` but typed against the
 * registration's payload so callers don't have to re-narrow.
 */
type InspectorViewTab<P> = {
  id: string;
  label: string;
  payload: P;
  ownerRouteId?: InspectorOwnerRouteId | undefined;
};

export type InspectorViewRenderProps<P> = {
  tab: InspectorViewTab<P>;
  onClose: () => void;
  /** The view's content moved to the main view: the tab goes and the pane
   *  minimizes, since what would remain in front is not what was asked for. */
  onMoveToMain: () => void;
};

export type InspectorRailIconProps<P> = {
  tab: InspectorViewTab<P>;
  active: boolean;
};

export type InspectorRailLabelProps<P> = {
  tab: InspectorViewTab<P>;
  renderLabel: (label: string) => ReactElement;
};

/**
 * Whom a kind of tab may be drawn for. `public` kinds show published material
 * and nothing of an account; `member` kinds are never drawn without a session,
 * whatever the store still holds.
 */
export const INSPECTOR_VIEW_AUDIENCE = {
  member: "member",
  public: "public",
} as const;

type InspectorViewAudience =
  (typeof INSPECTOR_VIEW_AUDIENCE)[keyof typeof INSPECTOR_VIEW_AUDIENCE];

export type InspectorViewRegistration<P = unknown> = {
  type: InspectorViewKind;
  audience: InspectorViewAudience;
  render: (props: InspectorViewRenderProps<P>) => ReactNode;
  railIcon: (props: InspectorRailIconProps<P>) => ReactNode;
  railLabel?: ((props: InspectorRailLabelProps<P>) => ReactNode) | undefined;
  /**
   * How the rail cell draws `railIcon` on an inactive tab. The registration
   * is the only place that knows whether its icon is a picture or small type,
   * so it states it here rather than the rail listing the kinds it must not
   * fade. Defaults to the shared dim.
   */
  railIconInactive?: InspectorEntityTabInactiveIcon | undefined;
  /**
   * Runtime payload validator. Required for kinds whose payloads
   * cross the BroadcastChannel sync (otherwise re-hydrated tabs
   * with the new kind would be dropped by the receiver). Optional
   * for view kinds whose tabs are never broadcast.
   */
  validate: (payload: unknown) => payload is P;
  beforeLeave?:
    | ((args: {
        tabId: string;
        payload: P;
        nextPayload: unknown;
        proceed: () => void;
      }) => void)
    | undefined;
  onClose?: ((tabId: string) => void) | undefined;
  canRename?: boolean | undefined;
  ariaLabel?: ((tab: InspectorViewTab<P>) => string) | undefined;
  /**
   * Cap on simultaneously-mounted instances. Used by view kinds
   * that hold heavy DOM/WebGL state (PDF viewer) to bound memory.
   * The active tab is always mounted; the most recently viewed
   * remaining tabs fill the rest of the slots up to the cap.
   */
  maxMounted?: number | undefined;
};

// Registry stores registrations keyed by `type`. The payload-typed
// generic `P` flows through the public API; internally the map
// erases payload typing — every registration's `render`/`railIcon`
// already capture their payload via closure when registered, so the
// retrieved value just needs to be callable with the matching tab.
// SAFETY: a registry like `Map<string, InspectorViewRegistration<unknown>>`
// is the right runtime shape; `unknown` here is wider than each
// stored entry's actual `P`, but every call site re-narrows by
// looking up by `type` and (if relevant) running `validate` on the
// payload before invoking `render`. This is the standard
// "heterogeneous registry" pattern; the structural variance is sound.
type StoredRegistration = InspectorViewRegistration;

type InspectorPersistenceReference = {
  validate: (payload: unknown) => boolean;
  project: (payload: unknown) => unknown;
};

class InspectorViewRegistry {
  private readonly registrations = new Map<
    InspectorViewKind,
    StoredRegistration
  >();
  private readonly persistenceReferences = new Map<
    InspectorViewKind,
    InspectorPersistenceReference
  >();

  register(type: InspectorViewKind, registration: StoredRegistration) {
    this.registrations.set(type, registration);
  }

  get(type: InspectorViewKind) {
    return this.registrations.get(type);
  }

  values() {
    return [...this.registrations.values()];
  }

  registerPersistence(
    type: InspectorViewKind,
    persistence: InspectorPersistenceReference,
  ) {
    this.persistenceReferences.set(type, persistence);
  }

  getPersistence(type: InspectorViewKind) {
    return this.persistenceReferences.get(type);
  }
}

const registry = new InspectorViewRegistry();

export const registerInspectorPersistenceReference = <P>(args: {
  type: string;
  validate: (payload: unknown) => payload is P;
  project: (payload: P) => P;
}): void => {
  registry.registerPersistence(args.type, {
    validate: args.validate,
    project: (payload) =>
      args.validate(payload)
        ? args.project(payload)
        : panic("Invalid inspector persistence reference payload"),
  });
};

export const getInspectorPersistenceReference = (type: string) =>
  registry.getPersistence(type);

export const registerInspectorView = <P>(
  registration: InspectorViewRegistration<P>,
): void => {
  const Render = registration.render;
  const RailIcon = registration.railIcon;
  const RailLabel = registration.railLabel;
  const stored: StoredRegistration = {
    ...registration,
    render: ({ tab, onClose, onMoveToMain }) => {
      if (!registration.validate(tab.payload)) {
        return null;
      }
      return createElement(Render, {
        tab: { ...tab, payload: tab.payload },
        onClose,
        onMoveToMain,
      });
    },
    railIcon: ({ tab, active }) => {
      if (!registration.validate(tab.payload)) {
        return null;
      }
      return createElement(RailIcon, {
        tab: { ...tab, payload: tab.payload },
        active,
      });
    },
    railLabel: RailLabel
      ? ({ tab, renderLabel }) => {
          if (!registration.validate(tab.payload)) {
            return renderLabel(tab.label);
          }
          return createElement(RailLabel, {
            tab: { ...tab, payload: tab.payload },
            renderLabel,
          });
        }
      : undefined,
    // Set unconditionally (function or undefined) so it replaces the
    // `InspectorViewTab<P>`-typed ariaLabel carried in by `...registration`;
    // a conditional spread would leave that narrower signature in the type and
    // clash with StoredRegistration's `InspectorViewTab<unknown>` erasure.
    ariaLabel: registration.ariaLabel
      ? (tab: InspectorViewTab<unknown>) =>
          registration.validate(tab.payload)
            ? (registration.ariaLabel?.({ ...tab, payload: tab.payload }) ?? "")
            : ""
      : undefined,
    beforeLeave: registration.beforeLeave
      ? ({ tabId, payload, nextPayload, proceed }) => {
          if (!registration.validate(payload)) {
            proceed();
            return;
          }
          registration.beforeLeave?.({
            tabId,
            payload,
            nextPayload,
            proceed,
          });
        }
      : undefined,
    validate: (payload): payload is unknown => registration.validate(payload),
  };
  registry.register(registration.type, stored);
};

export const getInspectorView = (
  type: InspectorViewKind,
): StoredRegistration | undefined => registry.get(type);

/** The view of a kind an account is not needed for; undefined for any other. */
export const getPublicInspectorView = (
  type: InspectorViewKind,
): StoredRegistration | undefined => {
  const registration = registry.get(type);
  return registration?.audience === INSPECTOR_VIEW_AUDIENCE.public
    ? registration
    : undefined;
};

/** Whether a dock shown to a visitor may draw the tab. */
export const isPublicInspectorTab = (tab: InspectorTab): tab is GenericTab =>
  tab.type === "view" && getPublicInspectorView(tab.viewType) !== undefined;

export const getInspectorViews = () => registry.values();
