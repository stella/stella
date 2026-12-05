// parser-output-unchanged: The classifier's private authority encodes only fetch failures.
/** Package-private authority for the classifier's sealed fetch errors. */
export const OWNER_STOP_KIND: unique symbol = Symbol("owned ingestion failure");

export const liveReadRefusals = new WeakSet<object>();
export const livePublisherStatuses = new WeakMap<object, number>();
export const ownedStatusErrors = new WeakMap<object, number>();
