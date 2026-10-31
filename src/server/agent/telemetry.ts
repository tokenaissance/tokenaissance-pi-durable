/**
 * One-line structured logs for the agent routes.
 *
 * Layer: Interface Adapters. Workers Logs indexes the JSON fields, so filtering
 * `scope = "agent"` gives every agent request and its outcome; the alternative —
 * free-form strings — cannot be queried.
 *
 * What is deliberately absent: message text, tool arguments, tokens. Those are
 * user content; logs carry only identifiers and outcomes.
 */
export interface AgentLogFields {
  [key: string]: string | number | boolean | undefined;
}

export function logAgent(event: string, fields: AgentLogFields = {}): void {
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      scope: 'agent',
      event,
      ...fields,
    })
  );
}

/**
 * Same shape, at warning level, for a configuration that is wrong but survived:
 * a bad price falls back instead of failing the request, and the operator still
 * sees that the configuration needs attention.
 */
export function logAgentWarn(event: string, fields: AgentLogFields = {}): void {
  console.warn(
    JSON.stringify({
      at: new Date().toISOString(),
      scope: 'agent',
      level: 'warn',
      event,
      ...fields,
    })
  );
}

/** Same shape, at error level, for failures worth an alert. */
export function logAgentError(
  event: string,
  error: unknown,
  fields: AgentLogFields = {}
): void {
  console.error(
    JSON.stringify({
      at: new Date().toISOString(),
      scope: 'agent',
      event,
      error: error instanceof Error ? error.message : String(error),
      ...fields,
    })
  );
}
