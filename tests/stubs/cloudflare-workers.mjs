// Stand-in for workerd's `cloudflare:workers` module, for `node --test`.
//
// The Durable Object classes extend `DurableObject` from a module only the Workers runtime
// has, so importing `src/core/agent-runtime/sandbox.ts` under Node fails before a test can
// build one. `tests/stubs/register.mjs` maps the specifier here; the two base classes are
// all the sources need at import time.
//
// This file is also the loader hook. Node calls `resolve` only on a module registered with
// `module.register`, so the export is inert when this file is the import target.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'cloudflare:workers') {
    return {
      url: new URL(import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}

export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
