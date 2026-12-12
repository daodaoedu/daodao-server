import { createHash, randomBytes } from 'node:crypto';
import redis from '../database/redis.service';

const CONSENT_TTL_SECONDS = 60;
const GRANT_TTL_SECONDS = 3600;
const PREFIX = 'auth:dev:lighthouse-mcp';
const CONSUME = `
local value = redis.call('GET', KEYS[1])
if value then redis.call('DEL', KEYS[1]) end
return value
`;

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const codeKey = (code: string, transactionId: string): string =>
  `${PREFIX}:code:${digest(JSON.stringify([code, transactionId]))}`;
const grantKey = (accessToken: string): string => `${PREFIX}:grant:${digest(accessToken)}`;
const generationKey = (actorId: number): string => `${PREFIX}:generation:${actorId}`;
const randomCredential = (): string => randomBytes(32).toString('base64url');

/** checkins:read 只能讀打卡快照；lighthouse:manage 另外允許代理白名單內的燈塔管理 API。 */
export const LIGHTHOUSE_MCP_SCOPES = ['checkins:read', 'lighthouse:manage'] as const;
export type LighthouseMcpScope = typeof LIGHTHOUSE_MCP_SCOPES[number];
const READ_ONLY_TAG = 'r';
const MANAGE_TAG = 'rm';

export interface LighthouseMcpGrant {
  actorId: number;
  scopes: LighthouseMcpScope[];
}

const scopeTag = (scopes: readonly LighthouseMcpScope[]): string =>
  scopes.includes('lighthouse:manage') ? MANAGE_TAG : READ_ONLY_TAG;
const scopesFromTag = (tag: string | undefined): LighthouseMcpScope[] =>
  tag === MANAGE_TAG ? ['checkins:read', 'lighthouse:manage'] : ['checkins:read'];

async function readCurrentGrant(value: unknown): Promise<(LighthouseMcpGrant & { grant: string }) | null> {
  if (typeof value !== 'string') return null;
  // 舊格式（沒有範圍標記）的授權一律視為唯讀。
  const parts = /^([1-9][0-9]*)\.([A-Za-z0-9_-]{43})(?:\.(r|rm))?$/.exec(value);
  if (!parts) return null;
  const actorId = Number(parts[1]);
  if (!Number.isSafeInteger(actorId)) return null;
  const generation = await redis.get(generationKey(actorId));
  if (generation !== parts[2]) return null;
  return { actorId, scopes: scopesFromTag(parts[3]), grant: value };
}

export const lighthouseMcpGrants = {
  async consent(
    actorId: number,
    transactionId: string,
    scopes: readonly LighthouseMcpScope[] = ['checkins:read']
  ): Promise<string> {
    // Keep a per-actor generation so one revocation invalidates even unredeemed consent codes.
    const key = generationKey(actorId);
    await redis.set(key, randomCredential(), 'NX');
    const generation = await redis.get(key);
    if (!generation) throw new Error('Unable to initialize Lighthouse MCP grant generation');
    const code = randomCredential();
    const saved = await redis.set(codeKey(code, transactionId), `${actorId}.${generation}.${scopeTag(scopes)}`, 'EX', CONSENT_TTL_SECONDS, 'NX');
    if (!saved) throw new Error('Unable to store Lighthouse MCP consent code');
    return code;
  },

  async exchange(code: string, transactionId: string): Promise<{
    subject: string;
    accessToken: string;
    expiresAt: number;
    scopes: LighthouseMcpScope[];
  } | null> {
    // Redis 6.0 is supported. A single command must consume the one-time code.
    const current = await readCurrentGrant(await redis.eval(CONSUME, 1, codeKey(code, transactionId)));
    if (!current) return null;
    const accessToken = randomCredential();
    const expiresAt = Date.now() + GRANT_TTL_SECONDS * 1000;
    const saved = await redis.set(grantKey(accessToken), current.grant, 'EX', GRANT_TTL_SECONDS, 'NX');
    if (!saved) throw new Error('Unable to store Lighthouse MCP delegated grant');
    return { subject: String(current.actorId), accessToken, expiresAt, scopes: current.scopes };
  },

  async readActor(accessToken: string): Promise<number | null> {
    return (await readCurrentGrant(await redis.get(grantKey(accessToken))))?.actorId ?? null;
  },

  async readGrant(accessToken: string): Promise<LighthouseMcpGrant | null> {
    const current = await readCurrentGrant(await redis.get(grantKey(accessToken)));
    return current ? { actorId: current.actorId, scopes: current.scopes } : null;
  },

  async revoke(accessToken: string): Promise<void> {
    await redis.del(grantKey(accessToken));
  },

  async revokeAll(actorId: number): Promise<void> {
    await redis.set(generationKey(actorId), randomCredential());
  }
};
