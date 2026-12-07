/**
 * Host half of the task-queue bundle.
 *
 * The queue is orchestrated in the browser half against the Session Remote API;
 * this Host half exists so the bundle has a Loader row and its client module can
 * be composed. It registers no Host capability of its own.
 */
export function apply() {}
