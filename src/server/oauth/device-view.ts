import { splitScopes } from './domain';
import type { OAuthDeps } from './ports';

export const USER_CODE_RE = /^[A-Z2-9]{4,16}$/;

export type DeviceRequestView =
  | { status: 'empty' }
  | { status: 'invalid' }
  | {
      status: 'pending';
      userCode: string;
      clientName: string;
      scopes: string[];
    }
  | { status: 'expired' }
  | { status: 'used' }
  | { status: 'approved' }
  | { status: 'denied' };

/**
 * Pure device-code lookup used by the consent page. It deliberately has no
 * TanStack or request-context dependency; the server-function wrapper checks
 * the session, then calls this with repositories.
 */
export async function loadDeviceRequest(
  deps: OAuthDeps,
  rawUserCode: string | undefined
): Promise<DeviceRequestView> {
  const code = (rawUserCode ?? '').trim().toUpperCase();
  if (!code) return { status: 'empty' };
  if (!USER_CODE_RE.test(code)) return { status: 'invalid' };

  const record = await deps.repos.devices.findByUserCode(code);
  if (!record) return { status: 'invalid' };
  if (record.expiresAt <= deps.clock.now()) return { status: 'expired' };
  if (record.status === 'consumed') return { status: 'used' };
  if (record.status === 'approved') return { status: 'approved' };
  if (record.status === 'denied') return { status: 'denied' };

  const client = await deps.repos.clients.findByClientId(record.clientId);
  return {
    status: 'pending',
    userCode: code,
    clientName: client?.name ?? 'An application',
    scopes: splitScopes(record.scope),
  };
}
