// The Worker the pool boots. It exports the Durable Object classes so the bindings in
// `wrangler.test.jsonc` resolve to real instances; the fetch handler exists so a test can
// ask the running Worker a question without building the whole SSR bundle.
export { AgentSession } from '@/core/agent-runtime/agent-session';
export { ConversationWorkspace } from '@/core/agent-runtime/workspace';
export { Sandbox } from '@/core/agent-runtime/sandbox';

export default {
  fetch(): Response {
    return new Response('ok');
  },
};
