// What the event stream throws for an id that names no conversation.
//
// `messages()` names it "Unknown pi session"; the stream path goes through
// pi's own events accessor and words it differently. The route maps by message
// (RPC keeps the message, not the prototype), so this test pins the wording the
// predicate must recognise — a miss turns a bogus id into a 500.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import { isUnknownConversation } from '../../src/server/agent/session-errors';

describe('an unknown conversation on the stream path', () => {
  it('throws something the 404 predicate recognises', async () => {
    const stub = env.SESSION.getByName('unknown-watch-user');
    let caught: unknown;
    try {
      await stub.watch('999999999');
    } catch (error) {
      caught = error;
    }
    expect(caught, 'watch() must refuse an unknown id').toBeInstanceOf(Error);
    const name = (caught as Error).name;
    const message = (caught as Error).message;
    console.log('watch-unknown:', name, JSON.stringify(message));
    expect(isUnknownConversation(caught)).toBe(true);
  });
});
