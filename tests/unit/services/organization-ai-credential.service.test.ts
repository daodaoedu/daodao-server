import '@/config/openapi-registry';
import { setOrganizationAiCredentialSchema } from '@/validators/organization-ai-credential.validators';
import { prismaMock, setupTransactionMock } from '@tests/utils/prisma-mock';
jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
import { organizationAiCredentialService } from '@/services/organization-ai-credential.service';
import { resetEnvelopeEncryptionConfigForTests } from '@/config/envelope-encryption.config';
import { ConflictError, ServiceUnavailableError } from '@/middleware/error.middleware';
import { encryptEnvelope } from '@/services/envelope-encryption.service';

const allow = () => prismaMock.organization_members.findUnique.mockResolvedValue({ organization: { status: 'active' } } as never);
const saved = { ...process.env };
const fetchMock = jest.fn();
/** 取得 promise 的 rejection；若意外 resolve 就讓測試失敗 */
const rejectionOf = async (promise: Promise<unknown>): Promise<Error & { statusCode?: number }> => {
  try {
    await promise;
  } catch (caught) {
    return caught as Error & { statusCode?: number };
  }
  throw new Error('expected the promise to reject');
};

describe('organizationAiCredentialService', () => {
  beforeEach(() => {
    setupTransactionMock();
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64') });
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION = 'v1';
    resetEnvelopeEncryptionConfigForTests();
    global.fetch = fetchMock as never;
    fetchMock.mockReset();
  });
  afterEach(() => { process.env = { ...saved }; resetEnvelopeEncryptionConfigForTests(); });

  it('returns an unset placeholder when the organization has no credential row', async () => {
    allow(); prismaMock.organization_ai_credentials.findUnique.mockResolvedValue(null);
    expect(await organizationAiCredentialService.get(1, 42)).toEqual(expect.objectContaining({ organizationId: 1, status: 'unset', keyLast4: null }));
  });

  it('stores only the encrypted envelope and last4, resets the test result, and never returns the key', async () => {
    allow();
    prismaMock.organization_ai_credentials.upsert.mockImplementation((async (args: { create: Record<string, unknown> }) => ({ organization_id: 1, provider: args.create.provider, status: args.create.status, key_last4: args.create.key_last4, last_tested_at: null, last_test_error: null, updated_at: new Date(), updated_by: 42 })) as never);
    const result = await organizationAiCredentialService.set(1, 42, { provider: 'openai', apiKey: 'sk-test-abcdef1234' });
    const call = prismaMock.organization_ai_credentials.upsert.mock.calls[0][0] as { create: Record<string, unknown> };
    expect(call.create.api_key_ciphertext).toBeInstanceOf(Buffer);
    expect((call.create.api_key_ciphertext as Buffer).toString('utf8')).not.toContain('sk-test');
    expect(call.create).toEqual(expect.objectContaining({ key_last4: '1234', status: 'set', last_tested_at: null, last_test_error: null, encryption_version: 'v1' }));
    expect(JSON.stringify(result)).not.toContain('sk-test');
    expect(result).toEqual(expect.objectContaining({ status: 'set', keyLast4: '1234', provider: 'openai' }));
  });

  it('decrypts the stored key for internal use and refuses when unset or disabled', async () => {
    allow();
    let stored: Record<string, unknown> = {};
    prismaMock.organization_ai_credentials.upsert.mockImplementation((async (args: { create: Record<string, unknown> }) => { stored = args.create; return { ...args.create, organization_id: 1, updated_at: null, updated_by: 42 }; }) as never);
    await organizationAiCredentialService.set(1, 42, { provider: 'openrouter', apiKey: 'sk-test-value-9999' });
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue(stored as never);
    expect(await organizationAiCredentialService.resolveApiKey(1)).toEqual({ provider: 'openrouter', apiKey: 'sk-test-value-9999' });
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ ...stored, status: 'disabled' } as never);
    expect(await organizationAiCredentialService.resolveApiKey(1)).toBeNull();
  });

  it('rejects new Groq keys and never sends an old Groq key to another provider', async () => {
    allow();
    expect(setOrganizationAiCredentialSchema.safeParse({ provider: 'groq', apiKey: 'test-only-key' }).success).toBe(false);
    const legacy = encryptEnvelope('test-only-key', 'lighthouse-ai-credential:v1:1', { activeVersion: 'v1', keys: new Map([['v1', Buffer.alloc(32, 7)]]) });
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({
      organization_id: 1, provider: 'groq', status: 'verified', key_last4: '-key',
      api_key_ciphertext: legacy.ciphertext, encryption_iv: legacy.iv, encryption_auth_tag: legacy.authTag, encryption_version: legacy.version
    } as never);
    expect(await organizationAiCredentialService.get(1, 42)).toMatchObject({ status: 'unset', keyLast4: null });
    expect(await organizationAiCredentialService.resolveApiKey(1)).toBeNull();
    await expect(organizationAiCredentialService.test(1, 42)).rejects.toBeInstanceOf(ConflictError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to test an empty key with the FRD wording', async () => {
    allow(); prismaMock.organization_ai_credentials.findUnique.mockResolvedValue(null);
    await expect(organizationAiCredentialService.test(1, 42)).rejects.toThrow('請先輸入 API key 再測試。');
    await expect(organizationAiCredentialService.test(1, 42)).rejects.toBeInstanceOf(ConflictError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks the credential verified on a 2xx probe and invalid on 401, without leaking the key in the error', async () => {
    allow();
    let stored: Record<string, unknown> = {};
    prismaMock.organization_ai_credentials.upsert.mockImplementation((async (args: { create: Record<string, unknown> }) => { stored = args.create; return { ...args.create, organization_id: 1, updated_at: null, updated_by: 42 }; }) as never);
    await organizationAiCredentialService.set(1, 42, { provider: 'anthropic', apiKey: 'sk-ant-secret-000000' });
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue(stored as never);
    prismaMock.organization_ai_credentials.update.mockImplementation((async (args: { data: Record<string, unknown> }) => ({ organization_id: 1, provider: 'anthropic', key_last4: '0000', updated_at: null, updated_by: 42, ...args.data })) as never);

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200 });
    const ok = await organizationAiCredentialService.test(1, 42);
    expect(ok).toEqual(expect.objectContaining({ ok: true, status: 'verified', lastTestError: null }));
    expect(fetchMock).toHaveBeenCalledWith('https://api.anthropic.com/v1/models', expect.objectContaining({ headers: expect.objectContaining({ 'x-api-key': 'sk-ant-secret-000000' }) }));

    fetchMock.mockResolvedValueOnce({ ok: false, status: 401 });
    const bad = await organizationAiCredentialService.test(1, 42);
    expect(bad).toEqual(expect.objectContaining({ ok: false, status: 'invalid' }));
    expect(bad.lastTestError).toContain('401');
    expect(JSON.stringify(bad)).not.toContain('sk-ant');
  });

  describe('Lighthouse keyring configuration (FR-024, TP-028)', () => {
    const FUTURE_LETTER_KEY = Buffer.alloc(32, 3).toString('base64');
    const onlyFutureLetter = (): void => {
      delete process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS;
      delete process.env.LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION;
      process.env.FUTURE_LETTER_ENCRYPTION_KEYS = JSON.stringify({ v1: FUTURE_LETTER_KEY });
      process.env.FUTURE_LETTER_ACTIVE_KEY_VERSION = 'v1';
      resetEnvelopeEncryptionConfigForTests();
    };

    it('refuses to store a key with a clear 503 when only the Future Letter keyring is configured, without writing or leaking', async () => {
      onlyFutureLetter();
      allow();
      const error = await rejectionOf(organizationAiCredentialService.set(1, 42, { provider: 'openai', apiKey: 'sk-test-abcdef1234' }));
      expect(error).toBeInstanceOf(ServiceUnavailableError);
      expect(error.statusCode).toBe(503);
      expect(error.message).toContain('AI 憑證加密設定未完成');
      expect(error.message).not.toContain('sk-test');
      expect(error.message).not.toContain(FUTURE_LETTER_KEY);
      expect(prismaMock.organization_ai_credentials.upsert).not.toHaveBeenCalled();
    });

    it('does not decrypt a Future Letter ciphertext through a fallback when the Lighthouse keyring is missing', async () => {
      // 先用 Future Letter key 產生密文，模擬遷移前的舊資料
      const legacy = encryptEnvelope('sk-legacy-key-5678', 'lighthouse-ai-credential:v1:1', { activeVersion: 'v1', keys: new Map([['v1', Buffer.from(FUTURE_LETTER_KEY, 'base64')]]) });
      onlyFutureLetter();
      prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ provider: 'openai', status: 'verified', api_key_ciphertext: legacy.ciphertext, encryption_iv: legacy.iv, encryption_auth_tag: legacy.authTag, encryption_version: legacy.version } as never);
      const error = await rejectionOf(organizationAiCredentialService.resolveApiKey(1));
      expect(error).toBeInstanceOf(ServiceUnavailableError);
      expect(error.statusCode).toBe(503);
      expect(error.message).not.toContain('sk-legacy');
      expect(error.message).not.toContain(FUTURE_LETTER_KEY);
    });

    it('stops the connection test with 503 before calling the provider when the keyring is missing', async () => {
      onlyFutureLetter();
      allow();
      prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ provider: 'openai', status: 'set', api_key_ciphertext: Buffer.from('x'), encryption_iv: Buffer.alloc(12), encryption_auth_tag: Buffer.alloc(16), encryption_version: 'v1' } as never);
      await expect(organizationAiCredentialService.test(1, 42)).rejects.toBeInstanceOf(ServiceUnavailableError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('still reads credential status and clears keys without any keyring (non-crypto operations are unaffected)', async () => {
      onlyFutureLetter();
      delete process.env.FUTURE_LETTER_ENCRYPTION_KEYS;
      allow();
      prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ organization_id: 1, provider: 'openai', status: 'verified', key_last4: '1234', last_tested_at: null, last_test_error: null, updated_at: null, updated_by: 42 } as never);
      expect(await organizationAiCredentialService.get(1, 42)).toEqual(expect.objectContaining({ status: 'verified', keyLast4: '1234' }));
    });

    it('encrypts new credentials with the Lighthouse active version when configured independently', async () => {
      process.env.FUTURE_LETTER_ENCRYPTION_KEYS = JSON.stringify({ v1: FUTURE_LETTER_KEY });
      process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64'), lh2: Buffer.alloc(32, 8).toString('base64') });
      process.env.LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION = 'lh2';
      resetEnvelopeEncryptionConfigForTests();
      allow();
      let stored: Record<string, unknown> = {};
      prismaMock.organization_ai_credentials.upsert.mockImplementation((async (args: { create: Record<string, unknown> }) => { stored = args.create; return { ...args.create, organization_id: 1, updated_at: null, updated_by: 42 }; }) as never);
      await organizationAiCredentialService.set(1, 42, { provider: 'openai', apiKey: 'sk-new-key-4321' });
      expect(stored.encryption_version).toBe('lh2');
      prismaMock.organization_ai_credentials.findUnique.mockResolvedValue(stored as never);
      expect(await organizationAiCredentialService.resolveApiKey(1)).toEqual({ provider: 'openai', apiKey: 'sk-new-key-4321' });
    });

    it('returns a clear conflict (not a crypto error) when the stored ciphertext was made with another key', async () => {
      const legacy = encryptEnvelope('sk-legacy-key-5678', 'lighthouse-ai-credential:v1:1', { activeVersion: 'v1', keys: new Map([['v1', Buffer.from(FUTURE_LETTER_KEY, 'base64')]]) });
      prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ provider: 'openai', status: 'verified', api_key_ciphertext: legacy.ciphertext, encryption_iv: legacy.iv, encryption_auth_tag: legacy.authTag, encryption_version: 'v1' } as never);
      const error = await rejectionOf(organizationAiCredentialService.resolveApiKey(1));
      expect(error).toBeInstanceOf(ConflictError);
      expect(error.message).toBe('已儲存的 AI API key 無法讀取，請重新輸入 API key');
    });
  });

  it('clears the key back to unset and wipes the envelope columns', async () => {
    allow();
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ id: 1, status: 'verified' } as never);
    prismaMock.organization_ai_credentials.update.mockResolvedValue({ organization_id: 1, provider: 'openai', status: 'unset', key_last4: null, last_tested_at: null, last_test_error: null, updated_at: null, updated_by: 42 } as never);
    const result = await organizationAiCredentialService.clear(1, 42);
    expect(result.status).toBe('unset');
    expect(prismaMock.organization_ai_credentials.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ api_key_ciphertext: null, encryption_iv: null, encryption_auth_tag: null, encryption_version: null, key_last4: null, status: 'unset' }) }));
  });
});
