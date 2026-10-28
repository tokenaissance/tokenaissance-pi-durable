import { and, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';

import { affectedRows, db } from '@/core/db';
import {
  oauthClient,
  oauthCode,
  oauthConsent,
  oauthDeviceCode,
  oauthRefreshToken,
} from '@/config/db/schema';

import type {
  AuthorizationCode,
  DeviceCodeRecord,
  OAuthClient,
  RefreshTokenRecord,
} from './domain';
import type { Repositories } from './ports';

const asArray = (value: string): string[] => {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

const at = (seconds: number) => new Date(seconds * 1000);
const seconds = (date: Date | null) => (date ? date.getTime() / 1000 : 0);

function toClient(row: any): OAuthClient {
  return {
    id: row.id,
    clientId: row.clientId,
    name: row.name,
    redirectUris: asArray(row.redirectUris),
    grantTypes: asArray(row.grantTypes),
    scopes: asArray(row.scopes),
    public: Boolean(row.public),
    clientSecretHash: row.clientSecretHash ?? null,
    serviceAccountId: row.serviceAccountId ?? null,
  };
}

export function createRepositories(): Repositories {
  return {
    clients: {
      async findByClientId(clientId) {
        const [row] = await db()
          .select()
          .from(oauthClient)
          .where(eq(oauthClient.clientId, clientId))
          .limit(1);
        return row ? toClient(row) : null;
      },
      async create(client) {
        await db()
          .insert(oauthClient)
          .values({
            id: client.id,
            clientId: client.clientId,
            name: client.name,
            redirectUris: JSON.stringify(client.redirectUris),
            grantTypes: JSON.stringify(client.grantTypes),
            scopes: JSON.stringify(client.scopes),
            public: client.public,
            clientSecretHash: client.clientSecretHash,
            serviceAccountId: client.serviceAccountId,
          });
      },
    },

    consents: {
      async has(userId, clientId, scopes) {
        const [row] = await db()
          .select()
          .from(oauthConsent)
          .where(
            and(
              eq(oauthConsent.userId, userId),
              eq(oauthConsent.clientId, clientId),
              isNull(oauthConsent.revokedAt)
            )
          )
          .limit(1);
        if (!row) return false;
        const granted = asArray(row.scopes);
        return scopes.every(
          (scope) => granted.includes(scope) || granted.includes('*')
        );
      },
      async record(userId, clientId, scopes) {
        await db()
          .insert(oauthConsent)
          .values({
            id: crypto.randomUUID(),
            userId,
            clientId,
            scopes: JSON.stringify(scopes),
          });
      },
    },

    codes: {
      async create(code) {
        await db()
          .insert(oauthCode)
          .values({
            id: code.id,
            codeHash: code.codeHash,
            clientId: code.clientId,
            userId: code.userId,
            redirectUri: code.redirectUri,
            codeChallenge: code.codeChallenge,
            codeChallengeMethod: code.codeChallengeMethod,
            scope: code.scope,
            audience: code.audience,
            expiresAt: at(code.expiresAt),
          });
      },
      async consume(codeHash, now) {
        const [row] = await db()
          .select()
          .from(oauthCode)
          .where(
            and(
              eq(oauthCode.codeHash, codeHash),
              isNull(oauthCode.usedAt),
              gt(oauthCode.expiresAt, at(now))
            )
          )
          .limit(1);
        if (!row) return null;
        const result = await db()
          .update(oauthCode)
          .set({ usedAt: at(now) })
          .where(and(eq(oauthCode.id, row.id), isNull(oauthCode.usedAt)));
        if (affectedRows(result) === 0) return null;
        return {
          id: row.id,
          clientId: row.clientId,
          userId: row.userId,
          redirectUri: row.redirectUri,
          codeChallenge: row.codeChallenge,
          codeChallengeMethod: row.codeChallengeMethod,
          scope: row.scope,
          audience: row.audience as AuthorizationCode['audience'],
          expiresAt: seconds(row.expiresAt),
        };
      },
    },

    refresh: {
      async create(token) {
        await db()
          .insert(oauthRefreshToken)
          .values({
            id: token.id,
            clientId: token.clientId,
            userId: token.userId,
            refreshHash: token.refreshHash,
            scope: token.scope,
            audience: token.audience,
            env: token.env,
            expiresAt: at(token.expiresAt),
            rotatedFrom: token.rotatedFrom,
          });
      },
      async find(refreshHash) {
        const [row] = await db()
          .select()
          .from(oauthRefreshToken)
          .where(eq(oauthRefreshToken.refreshHash, refreshHash))
          .limit(1);
        if (!row) return null;
        return {
          id: row.id,
          clientId: row.clientId,
          userId: row.userId,
          scope: row.scope,
          audience: row.audience as RefreshTokenRecord['audience'],
          env: row.env,
          expiresAt: seconds(row.expiresAt),
          revokedAt: row.revokedAt ? seconds(row.revokedAt) : null,
        };
      },
      async rotate(oldId, token, now) {
        // Revoke and issue as one rotation. SQLite/Postgres/MySQL support an
        // interactive transaction; D1 falls back to the two-statement path.
        const rotateWith = async (tx: any) => {
          const revoked = await tx
            .update(oauthRefreshToken)
            .set({ revokedAt: at(now) })
            .where(
              and(
                eq(oauthRefreshToken.id, oldId),
                isNull(oauthRefreshToken.revokedAt)
              )
            );
          if (affectedRows(revoked) === 0) return false;
          await tx.insert(oauthRefreshToken).values({
            id: token.id,
            clientId: token.clientId,
            userId: token.userId,
            refreshHash: token.refreshHash,
            scope: token.scope,
            audience: token.audience,
            env: token.env,
            expiresAt: at(token.expiresAt),
            rotatedFrom: token.rotatedFrom,
          });
          return true;
        };
        const handle = db();
        if (typeof (handle as any).transaction === 'function') {
          return (handle as any).transaction(rotateWith);
        }
        return rotateWith(handle);
      },
      async revoke(refreshHash, now) {
        await db()
          .update(oauthRefreshToken)
          .set({ revokedAt: at(now) })
          .where(eq(oauthRefreshToken.refreshHash, refreshHash));
      },
      async revokeFamily(userId, clientId, now) {
        await db()
          .update(oauthRefreshToken)
          .set({ revokedAt: at(now) })
          .where(
            and(
              eq(oauthRefreshToken.userId, userId),
              eq(oauthRefreshToken.clientId, clientId),
              isNull(oauthRefreshToken.revokedAt)
            )
          );
      },
    },

    devices: {
      async create(device) {
        await db()
          .insert(oauthDeviceCode)
          .values({
            id: device.id,
            deviceCodeHash: device.deviceCodeHash,
            userCode: device.userCode,
            clientId: device.clientId,
            userId: device.userId,
            scope: device.scope,
            audience: device.audience,
            status: device.status,
            expiresAt: at(device.expiresAt),
            pollInterval: device.pollInterval ?? 5,
          });
      },
      async findByDeviceCode(deviceCodeHash) {
        const [row] = await db()
          .select()
          .from(oauthDeviceCode)
          .where(eq(oauthDeviceCode.deviceCodeHash, deviceCodeHash))
          .limit(1);
        return row ? toDevice(row) : null;
      },
      async findByUserCode(userCode) {
        const [row] = await db()
          .select()
          .from(oauthDeviceCode)
          .where(eq(oauthDeviceCode.userCode, userCode))
          .limit(1);
        return row ? toDevice(row) : null;
      },
      async approve(userCode, userId, now) {
        const [row] = await db()
          .select()
          .from(oauthDeviceCode)
          .where(eq(oauthDeviceCode.userCode, userCode))
          .limit(1);
        if (!row) return null;
        if (row.status !== 'pending' || row.expiresAt.getTime() <= now * 1000)
          return null;
        const approved = await db()
          .update(oauthDeviceCode)
          .set({ status: 'approved', userId, approvedAt: at(now) })
          .where(
            and(
              eq(oauthDeviceCode.id, row.id),
              eq(oauthDeviceCode.status, 'pending')
            )
          );
        if (affectedRows(approved) === 0) return null;
        return toDevice({ ...row, status: 'approved', userId });
      },
      async deny(userCode, now) {
        const result = await db()
          .update(oauthDeviceCode)
          .set({ status: 'denied', deniedAt: at(now) })
          .where(
            and(
              eq(oauthDeviceCode.userCode, userCode),
              eq(oauthDeviceCode.status, 'pending'),
              gt(oauthDeviceCode.expiresAt, at(now))
            )
          );
        return (affectedRows(result) ?? 0) > 0;
      },
      async markPolled(id, now, interval) {
        const result = await db()
          .update(oauthDeviceCode)
          .set({ lastPolledAt: at(now) })
          .where(
            and(
              eq(oauthDeviceCode.id, id),
              or(
                isNull(oauthDeviceCode.lastPolledAt),
                lte(oauthDeviceCode.lastPolledAt, at(now - interval))
              )
            )
          );
        return (affectedRows(result) ?? 0) > 0;
      },
      async bumpPollInterval(id, interval) {
        await db()
          .update(oauthDeviceCode)
          .set({ pollInterval: Math.min(interval + 5, 60) })
          .where(eq(oauthDeviceCode.id, id));
      },
      async markConsumed(id, now) {
        // Only an approved code with a bound user can be consumed, exactly once.
        const result = await db()
          .update(oauthDeviceCode)
          .set({ status: 'consumed', lastPolledAt: at(now) })
          .where(
            and(
              eq(oauthDeviceCode.id, id),
              eq(oauthDeviceCode.status, 'approved'),
              isNotNull(oauthDeviceCode.userId)
            )
          );
        return (affectedRows(result) ?? 0) > 0;
      },
    },
  };
}

function toDevice(row: any): DeviceCodeRecord {
  return {
    id: row.id,
    clientId: row.clientId,
    userId: row.userId ?? null,
    userCode: row.userCode,
    scope: row.scope,
    audience: row.audience as DeviceCodeRecord['audience'],
    status: row.status,
    expiresAt: seconds(row.expiresAt),
    lastPolledAt: row.lastPolledAt ? seconds(row.lastPolledAt) : null,
    pollInterval: row.pollInterval ?? 5,
  };
}
