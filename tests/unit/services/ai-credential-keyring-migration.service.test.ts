import type { EnvelopeEncryptionConfig } from '@/config/envelope-encryption.config';
import { decryptEnvelope, encryptEnvelope } from '@/services/envelope-encryption.service';
import {
  applyKeyringMigration, buildKeyringBackup, parseKeyringBackup, parseKeyringMigrationArgs, planKeyringMigration, rollbackKeyringMigration,
  type CredentialEnvelope, type CredentialEnvelopeRow, type KeyringMigrationStore
} from '@/services/ai-credential-keyring-migration.service';

// 合成 key：兩組 keyring 版本名都是 v1（FR-025「版本重名」），key material 不同
const futureLetter: EnvelopeEncryptionConfig = { activeVersion: 'v1', keys: new Map([['v1', Buffer.alloc(32, 11)]]) };
const lighthouse: EnvelopeEncryptionConfig = { activeVersion: 'v1', keys: new Map([['v1', Buffer.alloc(32, 22)]]) };
const wrong: EnvelopeEncryptionConfig = { activeVersion: 'v1', keys: new Map([['v1', Buffer.alloc(32, 33)]]) };
const aad = (organizationId: number): string => `lighthouse-ai-credential:v1:${organizationId}`;

const row = (organizationId: number, apiKey: string, config: EnvelopeEncryptionConfig, keyLast4 = apiKey.slice(-4)): CredentialEnvelopeRow => {
  const envelope = encryptEnvelope(apiKey, aad(organizationId), config);
  return { organizationId, ciphertext: envelope.ciphertext, iv: envelope.iv, authTag: envelope.authTag, version: envelope.version, keyLast4 };
};

/** 記憶體 store：compareAndSwap 比對四個信封欄位，與 SQL WHERE 條件語意一致 */
const memoryStore = (rows: CredentialEnvelopeRow[]): KeyringMigrationStore & { rows: Map<number, CredentialEnvelopeRow>; writes: number } => {
  const map = new Map(rows.map(item => [item.organizationId, { ...item }]));
  const store = {
    rows: map,
    writes: 0,
    listEncryptedRows: async (): Promise<CredentialEnvelopeRow[]> => [...map.values()].filter(item => item.ciphertext).sort((a, b) => a.organizationId - b.organizationId).map(item => ({ ...item })),
    getRow: async (organizationId: number): Promise<CredentialEnvelopeRow | null> => { const found = map.get(organizationId); return found ? { ...found } : null; },
    compareAndSwap: async (organizationId: number, expected: CredentialEnvelope, next: CredentialEnvelope): Promise<boolean> => {
      const current = map.get(organizationId);
      if (!current?.ciphertext || !current.iv || !current.authTag) return false;
      if (!current.ciphertext.equals(expected.ciphertext) || !current.iv.equals(expected.iv) || !current.authTag.equals(expected.authTag) || current.version !== expected.version) return false;
      map.set(organizationId, { ...current, ...next });
      store.writes += 1;
      return true;
    }
  };
  return store;
};

const decryptRow = (stored: CredentialEnvelopeRow | undefined, config: EnvelopeEncryptionConfig): string =>
  decryptEnvelope({ ciphertext: stored?.ciphertext ?? null, iv: stored?.iv ?? null, authTag: stored?.authTag ?? null, version: stored?.version ?? null }, aad(stored?.organizationId ?? 0), config);

describe('Lighthouse AI credential keyring migration (FR-025, TP-029)', () => {
  it('dry-run classifies old-key, new-key and wrong-key rows without writing anything', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter), row(17, 'sk-new-bbbb2222', lighthouse), row(30, 'sk-bad-cccc3333', wrong)]);
    const report = await planKeyringMigration(store, futureLetter, lighthouse);
    expect(report.rows.map(item => [item.organizationId, item.classification])).toEqual([[2, 'will_migrate'], [17, 'already_target'], [30, 'undecryptable']]);
    expect(report.ok).toBe(false);
    expect(report.counts).toEqual(expect.objectContaining({ total: 3, will_migrate: 1, already_target: 1, undecryptable: 1 }));
    expect(store.writes).toBe(0);
  });

  it('apply re-encrypts old-key rows so the new keyring decrypts them with the same last4, and the old keyring no longer does', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter)]);
    const report = await applyKeyringMigration(store, futureLetter, lighthouse);
    expect(report.ok).toBe(true);
    expect(report.rows).toEqual([expect.objectContaining({ organizationId: 2, classification: 'will_migrate', outcome: 'migrated' })]);
    const migrated = store.rows.get(2);
    expect(migrated?.version).toBe('v1');
    expect(decryptRow(migrated, lighthouse)).toBe('sk-old-aaaa1111');
    expect(decryptRow(migrated, lighthouse).slice(-4)).toBe(migrated?.keyLast4);
    expect(() => decryptRow(migrated, futureLetter)).toThrow();
  });

  it('writes the target active version name on re-encryption', async () => {
    const target: EnvelopeEncryptionConfig = { activeVersion: 'lh1', keys: new Map([['lh1', Buffer.alloc(32, 44)]]) };
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter)]);
    await applyKeyringMigration(store, futureLetter, target);
    expect(store.rows.get(2)?.version).toBe('lh1');
  });

  it('is safe to re-run: migrated rows become already_target and are not rewritten', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter), row(17, 'sk-new-bbbb2222', lighthouse)]);
    await applyKeyringMigration(store, futureLetter, lighthouse);
    const writesAfterFirst = store.writes;
    const second = await applyKeyringMigration(store, futureLetter, lighthouse);
    expect(second.rows.map(item => [item.organizationId, item.classification, item.outcome])).toEqual([[2, 'already_target', 'skipped'], [17, 'already_target', 'skipped']]);
    expect(second.ok).toBe(true);
    expect(store.writes).toBe(writesAfterFirst);
  });

  it('leaves undecryptable and last4-mismatched rows untouched, reports them as failed, and still migrates the others', async () => {
    const bad = row(30, 'sk-bad-cccc3333', wrong);
    const mismatch = row(31, 'sk-old-dddd4444', futureLetter, '9999');
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter), bad, mismatch]);
    const report = await applyKeyringMigration(store, futureLetter, lighthouse);
    expect(report.ok).toBe(false);
    expect(report.rows.map(item => [item.organizationId, item.outcome, item.reason])).toEqual([[2, 'migrated', undefined], [30, 'failed', 'undecryptable'], [31, 'failed', 'last4_mismatch']]);
    expect(store.rows.get(30)?.ciphertext?.equals(bad.ciphertext as Buffer)).toBe(true);
    expect(store.rows.get(31)?.ciphertext?.equals(mismatch.ciphertext as Buffer)).toBe(true);
    expect(decryptRow(store.rows.get(31), futureLetter)).toBe('sk-old-dddd4444');
  });

  it('does not confuse two keyrings that share the version name v1', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter), row(17, 'sk-new-bbbb2222', lighthouse)]);
    const report = await planKeyringMigration(store, futureLetter, lighthouse);
    expect(store.rows.get(2)?.version).toBe('v1');
    expect(store.rows.get(17)?.version).toBe('v1');
    expect(report.rows.map(item => item.classification)).toEqual(['will_migrate', 'already_target']);
  });

  it('does not overwrite a row that changed after it was read (compare-and-swap)', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter)]);
    const listed = await store.listEncryptedRows();
    const concurrent = row(2, 'sk-user-reset-7777', lighthouse);
    store.listEncryptedRows = async () => { store.rows.set(2, concurrent); return listed; };
    const report = await applyKeyringMigration(store, futureLetter, lighthouse);
    expect(report.rows[0]).toEqual(expect.objectContaining({ outcome: 'failed', reason: 'concurrent_change' }));
    expect(decryptRow(store.rows.get(2), lighthouse)).toBe('sk-user-reset-7777');
  });

  it('with a backup, leaves rows written after the backup untouched so every migrated row can be rolled back', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter)]);
    const backup = await buildKeyringBackup(store);
    store.rows.set(5, row(5, 'sk-late-dddd4444', futureLetter));
    const report = await applyKeyringMigration(store, futureLetter, lighthouse, backup);
    expect(report.ok).toBe(false);
    expect(report.rows).toEqual([
      expect.objectContaining({ organizationId: 2, outcome: 'migrated' }),
      expect.objectContaining({ organizationId: 5, outcome: 'failed', reason: 'not_in_backup' })
    ]);
    expect(decryptRow(store.rows.get(5), futureLetter)).toBe('sk-late-dddd4444');
  });

  it('refuses to run when the target keyring reuses Future Letter key material', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter)]);
    await expect(applyKeyringMigration(store, futureLetter, { activeVersion: 'v2', keys: new Map([['v2', Buffer.alloc(32, 11)]]) })).rejects.toThrow(/must not reuse/);
    expect(store.writes).toBe(0);
  });

  it('never exposes plaintext or full ciphertext in the report, and the backup holds ciphertext only', async () => {
    const original = row(2, 'sk-old-aaaa1111', futureLetter);
    const store = memoryStore([original, row(30, 'sk-bad-cccc3333', wrong)]);
    const backup = await buildKeyringBackup(store, new Date('2026-11-28T00:00:00.000Z'));
    const report = await applyKeyringMigration(store, futureLetter, lighthouse);
    const serializedReport = JSON.stringify(report);
    for (const secret of ['sk-old', 'aaaa1111', 'sk-bad', (original.ciphertext as Buffer).toString('base64'), (store.rows.get(2)?.ciphertext as Buffer).toString('base64')]) {
      expect(serializedReport).not.toContain(secret);
    }
    const serializedBackup = JSON.stringify(backup);
    expect(serializedBackup).not.toContain('sk-old');
    expect(serializedBackup).not.toContain('aaaa1111');
    expect(backup.rows[0]).toEqual({ organizationId: 2, ciphertext: (original.ciphertext as Buffer).toString('base64'), iv: (original.iv as Buffer).toString('base64'), authTag: (original.authTag as Buffer).toString('base64'), version: 'v1' });
  });

  it('rollback restores the backed-up envelope so the old keyring decrypts again, and is idempotent', async () => {
    const original = row(2, 'sk-old-aaaa1111', futureLetter);
    const store = memoryStore([original]);
    const backup = parseKeyringBackup(JSON.stringify(await buildKeyringBackup(store)));
    await applyKeyringMigration(store, futureLetter, lighthouse);
    const report = await rollbackKeyringMigration(store, backup, futureLetter, lighthouse);
    expect(report.ok).toBe(true);
    expect(report.rows[0]).toEqual(expect.objectContaining({ organizationId: 2, outcome: 'restored' }));
    expect(store.rows.get(2)?.ciphertext?.equals(original.ciphertext as Buffer)).toBe(true);
    expect(decryptRow(store.rows.get(2), futureLetter)).toBe('sk-old-aaaa1111');
    const again = await rollbackKeyringMigration(store, backup, futureLetter, lighthouse);
    expect(again.rows[0]).toEqual(expect.objectContaining({ outcome: 'skipped', reason: 'already_restored' }));
  });

  it('rollback does not overwrite a key the user re-entered after migration', async () => {
    const store = memoryStore([row(2, 'sk-old-aaaa1111', futureLetter)]);
    const backup = await buildKeyringBackup(store);
    await applyKeyringMigration(store, futureLetter, lighthouse);
    const userReset = row(2, 'sk-user-new-8888', lighthouse);
    store.rows.set(2, userReset);
    const report = await rollbackKeyringMigration(store, backup, futureLetter, lighthouse);
    expect(report.ok).toBe(false);
    expect(report.rows[0]).toEqual(expect.objectContaining({ outcome: 'failed', reason: 'changed_since_migration' }));
    expect(decryptRow(store.rows.get(2), lighthouse)).toBe('sk-user-new-8888');
  });

  describe('CLI arguments', () => {
    it('defaults to dry-run', () => {
      expect(parseKeyringMigrationArgs([])).toEqual({ mode: 'dry-run', backupPath: null });
    });

    it('requires a backup path to apply and accepts rollback with a backup path', () => {
      expect(() => parseKeyringMigrationArgs(['--apply'])).toThrow('--apply requires --backup <path>');
      expect(parseKeyringMigrationArgs(['--apply', '--backup', '/tmp/b.json'])).toEqual({ mode: 'apply', backupPath: '/tmp/b.json' });
      expect(parseKeyringMigrationArgs(['--rollback', '/tmp/b.json'])).toEqual({ mode: 'rollback', backupPath: '/tmp/b.json' });
    });

    it('rejects conflicting or unknown options', () => {
      expect(() => parseKeyringMigrationArgs(['--apply', '--backup', 'b.json', '--rollback', 'b.json'])).toThrow();
      expect(() => parseKeyringMigrationArgs(['--force'])).toThrow('Unknown option --force');
      expect(() => parseKeyringMigrationArgs(['--rollback'])).toThrow('--rollback requires a path');
    });
  });
});
