import { resetEnvelopeEncryptionConfigForTests } from '../../config/envelope-encryption.config';
import {
  authorizationUrl, decryptToken, deleteEvent, encryptToken, exchangeCode, getEvent, GoogleCalendarError,
  insertEvent, listCalendars, patchEvent, refreshAccessToken, revokeToken
} from '../google-calendar-client';

const list = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly';
const events = 'https://www.googleapis.com/auth/calendar.events.owned';
const grant = {
  scope: `openid https://www.googleapis.com/auth/userinfo.email ${list} ${events}`,
  access_token: 'access', refresh_token: 'refresh'
};
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const callback = 'https://example.org/calendar/callback';
const env = process.env;
const network = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();

beforeEach(() => {
  jest.spyOn(global, 'fetch').mockImplementation(network);
  process.env = {
    ...env, GOOGLE_CALENDAR_CLIENT_ID: 'calendar-client', GOOGLE_CALENDAR_CLIENT_SECRET: 'client-secret',
    GOOGLE_CALENDAR_REDIRECT_URI: callback,
    GOOGLE_CALENDAR_ENCRYPTION_KEYS: JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64') }),
    GOOGLE_CALENDAR_ACTIVE_KEY_VERSION: 'v1'
  };
});
afterEach(() => {
  jest.restoreAllMocks();
  network.mockReset();
  process.env = env;
  resetEnvelopeEncryptionConfigForTests();
});

test('requests an offline Google authorization code with RFC 7636 proof and only necessary scopes', () => {
  const url = new URL(authorizationUrl('opaque', verifier));
  expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: 'calendar-client', response_type: 'code', state: 'opaque',
    redirect_uri: callback, scope: `openid email ${list} ${events}`,
    prompt: 'select_account consent', access_type: 'offline', code_challenge_method: 'S256',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  });
});

test('exchanges code server-side, then verifies identity against Google using the issued access token', async () => {
  network.mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ sub: 'subject', email: 'a@example.org', email_verified: true }));
  await expect(exchangeCode('one-use', verifier)).resolves.toEqual({
    sub: 'subject', email: 'a@example.org', accessToken: 'access', refreshToken: 'refresh'
  });
  expect(network.mock.calls[0][0]).toBe('https://oauth2.googleapis.com/token');
  expect(Object.fromEntries(new URLSearchParams(String(network.mock.calls[0][1]?.body)))).toEqual({
    grant_type: 'authorization_code', client_id: 'calendar-client', client_secret: 'client-secret',
    redirect_uri: callback, code: 'one-use', code_verifier: verifier
  });
  expect(network.mock.calls[1]).toEqual(['https://openidconnect.googleapis.com/v1/userinfo',
    expect.objectContaining({ headers: { Authorization: 'Bearer access' } })]);
});

test.each([{ scope: `openid email ${list}` }, { scope: `openid email ${events}` }, { refresh_token: undefined }])(
  'incomplete grants never reach calendar or user info %o', async partial => {
    network.mockResolvedValueOnce(Response.json({ ...grant, ...partial }));
    await expect(exchangeCode('code', verifier)).rejects.toMatchObject({ reauth: true });
    expect(network).toHaveBeenCalledTimes(1);
  }
);

test('unverified email fails closed', async () => {
  network.mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ sub: 'subject', email: 'a@example.org', email_verified: false }));
  await expect(exchangeCode('code', verifier)).rejects.toThrow(GoogleCalendarError);
});

test('revocation stops synchronization, quota errors do not invalidate the link', async () => {
  network.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ error: { message: 'private' } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'new' }));
  await expect(refreshAccessToken('opaque')).rejects.toMatchObject({ reauth: true });
  await expect(refreshAccessToken('opaque')).rejects.toMatchObject({ status: 429, reauth: false });
  await expect(refreshAccessToken('opaque')).resolves.toBe('new');
  expect(new URLSearchParams(String(network.mock.calls[2][1]?.body)).get('refresh_token')).toBe('opaque');
});

test('ciphertext is randomized, authenticated and bound to the local owner', () => {
  const encrypted = encryptToken(1, 'refresh-secret');
  expect(encrypted).not.toContain('refresh-secret');
  expect(encryptToken(1, 'refresh-secret')).not.toBe(encrypted);
  expect(decryptToken(1, encrypted)).toBe('refresh-secret');
  expect(() => decryptToken(2, encrypted)).toThrow();
  const [version, data] = JSON.parse(encrypted);
  const damaged = Buffer.from(data, 'base64');
  damaged[20] ^= 1;
  expect(() => decryptToken(1, JSON.stringify([version, damaged.toString('base64')]))).toThrow();
});

test('requires the dedicated calendar keyring before redirect', () => {
  delete process.env.GOOGLE_CALENDAR_ENCRYPTION_KEYS;
  expect(() => authorizationUrl('state', verifier)).toThrow();
});

test('pages through metadata, excluding delegated managers, shared writers and read-only calendars', async () => {
  network.mockResolvedValueOnce(Response.json({ items: [
    { id: 'main', primary: true, accessRole: 'owner', summary: 'Main' },
    { id: 'shared', accessRole: 'owner', dataOwner: 'other@example.org' },
    { id: 'unknown', accessRole: 'owner' },
    { id: 'read', accessRole: 'reader' }, { id: 'write', accessRole: 'writer' }
  ], nextPageToken: 'more+rows' })).mockResolvedValueOnce(Response.json({ items: [
    { id: 'second', accessRole: 'owner', dataOwner: 'Me@example.org', summaryOverride: '課程' }
  ] }));
  await expect(listCalendars('access', 'me@example.org')).resolves.toEqual([
    { id: 'main', name: 'Main', primary: true }, { id: 'second', name: '課程', primary: false }
  ]);
  const next = new URL(String(network.mock.calls[1][0]));
  expect(next.pathname).toBe('/calendar/v3/users/me/calendarList');
  expect(next.searchParams.get('pageToken')).toBe('more+rows');
  expect(next.searchParams.get('minAccessRole')).toBe('owner');
});

test('never treats missing primary calendar or a failed page as a usable list', async () => {
  network.mockResolvedValueOnce(Response.json({ items: [] }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: 'main', accessRole: 'owner', primary: true }], nextPageToken: 'next' }))
    .mockResolvedValueOnce(Response.json({}, { status: 500 }));
  await expect(listCalendars('token', 'a@example.org')).rejects.toThrow(GoogleCalendarError);
  await expect(listCalendars('token', 'a@example.org')).rejects.toThrow(GoogleCalendarError);
});

const body = {
  summary: '課程｜聚會', description: 'https://example.org/course', location: '',
  start: { dateTime: '2027-01-01T01:00:00Z', timeZone: 'Asia/Taipei' },
  end: { dateTime: '2027-01-01T02:00:00Z', timeZone: 'Asia/Taipei' },
  extendedProperties: { private: { daodaoId: 'proof' } }
};

test('only reads the allocated ID and synced fields, conditionally patches and deletes that copy', async () => {
  network.mockResolvedValueOnce(Response.json({ id: 'abcd1' }))
    .mockResolvedValueOnce(Response.json({ ...body, etag: '"1"' }))
    .mockResolvedValueOnce(Response.json({ id: 'abcd1' }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await insertEvent('token', 'a+b@cal', 'abcd1', body);
  await expect(getEvent('token', 'a+b@cal', 'abcd1')).resolves.toEqual({ ...body, etag: '"1"' });
  await patchEvent('token', 'a+b@cal', 'abcd1', body, '"1"');
  await deleteEvent('token', 'a+b@cal', 'abcd1', '"2"');
  const [create, read, patch, remove] = network.mock.calls;
  expect(JSON.parse(String(create[1]?.body))).toEqual({ ...body, id: 'abcd1' });
  expect(new URL(String(read[0])).searchParams.get('fields')).not.toMatch(/attendees|organizer|creator/);
  for (const [url] of [read, patch, remove]) {
    expect(new URL(String(url)).pathname).toBe('/calendar/v3/calendars/a%2Bb%40cal/events/abcd1');
  }
  expect(patch[1]).toMatchObject({ method: 'PATCH', headers: { 'If-Match': '"1"' } });
  expect(remove[1]).toMatchObject({ method: 'DELETE', headers: { 'If-Match': '"2"' } });
});

test('tombstones are absent and stale writes are not silently accepted', async () => {
  network.mockResolvedValueOnce(Response.json({ status: 'cancelled' }))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}, { status: 412 }));
  await expect(getEvent('token', 'cal', 'abcd1')).resolves.toBeNull();
  await expect(getEvent('token', 'cal', 'abcd1')).resolves.toBeNull();
  await expect(deleteEvent('token', 'cal', 'abcd1', '"stale"')).rejects.toMatchObject({ status: 412 });
  await expect(getEvent('token', 'cal', '..')).rejects.toThrow();
  await expect(deleteEvent('token', 'cal', 'abcd1', '*')).rejects.toThrow();
  expect(network).toHaveBeenCalledTimes(3);
});

describe('revokeToken', () => {
  test('posts the refresh token as a form body to Google revoke endpoint without following redirects', async () => {
    network.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(revokeToken('refresh-secret')).resolves.toEqual({ ok: true });
    const [url, init] = network.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/revoke');
    expect(init).toMatchObject({
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({ token: 'refresh-secret' });
  });

  test('treats an already revoked or expired token as nothing left to revoke', async () => {
    network.mockResolvedValueOnce(Response.json({ error: 'invalid_token' }, { status: 400 }));
    await expect(revokeToken('gone')).resolves.toEqual({ ok: true });
  });

  test.each([
    [Response.json({ error: 'invalid_request' }, { status: 400 }), 400],
    [new Response('busy', { status: 503 }), 503]
  ])('reports other Google failures with status only', async (response, status) => {
    network.mockResolvedValueOnce(response);
    await expect(revokeToken('refresh-secret')).resolves.toEqual({ ok: false, status });
  });

  test('never throws on network failure or timeout', async () => {
    network.mockRejectedValueOnce(new Error('socket hang up refresh-secret'));
    await expect(revokeToken('refresh-secret')).resolves.toEqual({ ok: false, status: 502 });
  });
});
