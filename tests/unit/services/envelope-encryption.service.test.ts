import { getLighthouseAiCredentialEncryptionConfig, loadEnvelopeEncryptionConfig, resetEnvelopeEncryptionConfigForTests } from '@/config/envelope-encryption.config';
import { decryptEnvelope, encryptEnvelope } from '@/services/envelope-encryption.service';

const KEY_V1 = Buffer.alloc(32, 1).toString('base64');
const KEY_V2 = Buffer.alloc(32, 2).toString('base64');

describe('envelope encryption (organization AI credential keyring)', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; resetEnvelopeEncryptionConfigForTests(); });

  it('round-trips with the active key and binds the ciphertext to the AAD', () => {
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = JSON.stringify({ v1: KEY_V1 });
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION = 'v1';
    const config = getLighthouseAiCredentialEncryptionConfig();
    const envelope = encryptEnvelope('sk-secret-1234', 'org:1', config);
    expect(envelope.ciphertext.toString('utf8')).not.toContain('sk-secret');
    expect(decryptEnvelope({ ciphertext: envelope.ciphertext, iv: envelope.iv, authTag: envelope.authTag, version: envelope.version }, 'org:1', config)).toBe('sk-secret-1234');
    expect(() => decryptEnvelope({ ciphertext: envelope.ciphertext, iv: envelope.iv, authTag: envelope.authTag, version: envelope.version }, 'org:2', config)).toThrow();
  });

  it('does not fall back to the Future Letter keyring when the lighthouse keyring is not configured (FR-024)', () => {
    delete process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS;
    delete process.env.LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION;
    process.env.FUTURE_LETTER_ENCRYPTION_KEYS = JSON.stringify({ v1: KEY_V1, v2: KEY_V2 });
    process.env.FUTURE_LETTER_ACTIVE_KEY_VERSION = 'v2';
    expect(() => getLighthouseAiCredentialEncryptionConfig()).toThrow('LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS is required');
  });

  it('uses the lighthouse active version and ignores the Future Letter active version', () => {
    process.env.FUTURE_LETTER_ENCRYPTION_KEYS = JSON.stringify({ v1: KEY_V1 });
    process.env.FUTURE_LETTER_ACTIVE_KEY_VERSION = 'v1';
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = JSON.stringify({ v1: KEY_V2, v2: KEY_V1 });
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION = 'v2';
    const config = getLighthouseAiCredentialEncryptionConfig();
    expect(config.activeVersion).toBe('v2');
    expect(encryptEnvelope('sk-abc-0001', 'org:1', config).version).toBe('v2');
  });

  it('never includes key material in configuration errors', () => {
    const shortKey = Buffer.alloc(16, 9).toString('base64');
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = JSON.stringify({ v1: shortKey });
    expect(() => getLighthouseAiCredentialEncryptionConfig()).toThrow(expect.objectContaining({ message: expect.not.stringContaining(shortKey) }));
    resetEnvelopeEncryptionConfigForTests();
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = `{"v1":"${KEY_V1}"`;
    expect(() => getLighthouseAiCredentialEncryptionConfig()).toThrow(expect.objectContaining({ message: expect.not.stringContaining(KEY_V1) }));
  });

  it('rejects keys that are not 32 bytes and a missing active version', () => {
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = JSON.stringify({ v1: Buffer.alloc(16, 1).toString('base64') });
    expect(() => getLighthouseAiCredentialEncryptionConfig()).toThrow(/32 bytes/);
    resetEnvelopeEncryptionConfigForTests();
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS = JSON.stringify({ v1: KEY_V1 });
    process.env.LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION = 'v9';
    expect(() => loadEnvelopeEncryptionConfig({ label: 'x', keysEnv: 'LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS', activeVersionEnv: 'LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION' })).toThrow(/v9/);
  });
});
