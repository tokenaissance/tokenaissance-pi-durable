/**
 * Identifiers shared by the workspace Durable Object and the tool adapter.
 *
 * Layer: Interface Adapters (a constant, no imports).
 *
 * The backend id lives here rather than in `workspace.ts` because that module
 * constructs the Cloudflare Computer backend, whose entry point imports
 * `cloudflare:workers`; a Node test that only needs the id must not pull the
 * runtime in.
 */

/** The backend id the `exec` tool names; stable, so a journal survives a deploy. */
export const EXEC_BACKEND_ID = 'worker-javascript';
