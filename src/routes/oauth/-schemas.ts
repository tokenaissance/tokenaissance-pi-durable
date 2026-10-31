/**
 * Shared, client-safe validation for the OAuth consent and device pages.
 *
 * These schemas are the single source of truth for both the search params and
 * the server-function inputs, so the browser and the server validate the same
 * shape. They contain no secrets and no server imports.
 */
import { z } from 'zod';

/**
 * Query string of GET /oauth/authorize (RFC 6749 §4.1.1 + PKCE, RFC 7636).
 *
 * Fields stay optional so a URL that omits one is already canonical: no
 * default is materialized into the address bar (which would cost an extra
 * router redirect on every request). Normalization happens in `authorizeParams`.
 */
export const authorizeSearchSchema = z.object({
  client_id: z.string().max(200).optional().catch(''),
  redirect_uri: z.string().max(2048).optional().catch(''),
  response_type: z.string().max(50).optional().catch(''),
  scope: z.string().max(500).optional().catch(''),
  state: z.string().max(1024).optional().catch(''),
  code_challenge: z.string().max(128).optional().catch(''),
  code_challenge_method: z.string().max(10).optional().catch(''),
});

export type AuthorizeSearch = z.infer<typeof authorizeSearchSchema>;

/** The same fields normalized to strings for every server function call. */
export const authorizeContextSchema = z.object({
  client_id: z.string().max(200).catch(''),
  redirect_uri: z.string().max(2048).catch(''),
  response_type: z.string().max(50).catch(''),
  scope: z.string().max(500).catch(''),
  state: z.string().max(1024).catch(''),
  code_challenge: z.string().max(128).catch(''),
  code_challenge_method: z.string().max(10).catch(''),
});

export type AuthorizeContextInput = z.infer<typeof authorizeContextSchema>;

/** Body of the approve/deny server function. */
export const authorizeDecisionSchema = authorizeContextSchema.extend({
  decision: z.enum(['approve', 'deny']),
});

export type AuthorizeDecisionInput = z.infer<typeof authorizeDecisionSchema>;

/** Query string of GET /oauth/device: the code may be prefilled by the agent. */
export const deviceSearchSchema = z.object({
  user_code: z.string().max(32).optional().catch(''),
});

export type DeviceSearch = z.infer<typeof deviceSearchSchema>;

export const deviceLookupSchema = z.object({
  user_code: z.string().max(32).optional().catch(''),
});

export type DeviceLookupInput = z.infer<typeof deviceLookupSchema>;

/** Body of the device approve/deny server function. */
export const deviceDecisionSchema = z.object({
  user_code: z.string().trim().toUpperCase().max(16).catch(''),
  decision: z.enum(['approve', 'deny']),
});

export type DeviceDecisionInput = z.infer<typeof deviceDecisionSchema>;

/** Human labels for the scopes this authorization server understands. */
export const OAUTH_SCOPE_LABELS: Record<string, string> = {
  'lore:read': 'Read lore repositories',
  'lore:write': 'Write to lore repositories',
};
