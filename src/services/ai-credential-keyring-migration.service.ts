import type { EnvelopeEncryptionConfig } from '../config/envelope-encryption.config';
import { lighthouseAiCredentialAad } from '../utils/lighthouse-ai-credential-aad';
import { decryptEnvelope, encryptEnvelope } from './envelope-encryption.service';

/**
 * Lighthouse AI 憑證 keyring 遷移核心（daodao#576 FR-025、TP-029）。
 * 把 organization_ai_credentials 中以 Future Letter keyring 加密的密文，改用 Lighthouse keyring 重新加密。
 *
 * - 版本名（encryption_version）兩組 keyring 都可能是 v1，不能拿來判斷；一律以 AES-GCM 驗證是否通過判斷
 * - 所有回報只含 organization id、分類與原因代碼，絕不含明文或完整密文
 * - 寫入一律 compare-and-swap：資料在讀取後被改過就不覆寫
 * DB 存取透過 KeyringMigrationStore 抽象，腳本用 pg 實作，測試用記憶體實作。
 */

export const KEYRING_MIGRATION_CLASSIFICATIONS = {
  ALREADY_TARGET: 'already_target',
  WILL_MIGRATE: 'will_migrate',
  UNDECRYPTABLE: 'undecryptable',
  LAST4_MISMATCH: 'last4_mismatch'
} as const;
export type KeyringMigrationClassification = typeof KEYRING_MIGRATION_CLASSIFICATIONS[keyof typeof KEYRING_MIGRATION_CLASSIFICATIONS];

export const KEYRING_MIGRATION_OUTCOMES = {
  SKIPPED: 'skipped',
  MIGRATED: 'migrated',
  RESTORED: 'restored',
  FAILED: 'failed'
} as const;
export type KeyringMigrationOutcome = typeof KEYRING_MIGRATION_OUTCOMES[keyof typeof KEYRING_MIGRATION_OUTCOMES];

/** 信封四欄位（對應 api_key_ciphertext / encryption_iv / encryption_auth_tag / encryption_version） */
export interface CredentialEnvelope {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  version: string;
}

export interface CredentialEnvelopeRow {
  organizationId: number;
  ciphertext: Buffer | null;
  iv: Buffer | null;
  authTag: Buffer | null;
  version: string | null;
  keyLast4: string | null;
}

export interface KeyringMigrationStore {
  /** 列出有密文的列（api_key_ciphertext IS NOT NULL），依 organization id 排序 */
  listEncryptedRows(): Promise<CredentialEnvelopeRow[]>;
  getRow(organizationId: number): Promise<CredentialEnvelopeRow | null>;
  /** 只有目前四欄位與 expected 完全相同時才寫入 next；回傳是否有寫入 */
  compareAndSwap(organizationId: number, expected: CredentialEnvelope, next: CredentialEnvelope): Promise<boolean>;
}

export interface KeyringMigrationRowReport {
  organizationId: number;
  classification: KeyringMigrationClassification;
  outcome: KeyringMigrationOutcome;
  /** 失敗原因代碼，不含任何資料內容 */
  reason?: string;
}

export interface KeyringMigrationReport {
  mode: 'dry-run' | 'apply' | 'rollback';
  rows: KeyringMigrationRowReport[];
  counts: Record<string, number>;
  ok: boolean;
}

export interface KeyringBackupFile {
  kind: 'lighthouse-ai-credential-keyring-backup';
  createdAt: string;
  rows: Array<{ organizationId: number; ciphertext: string; iv: string; authTag: string; version: string }>;
}

const toEnvelope = (row: CredentialEnvelopeRow): CredentialEnvelope | null =>
  row.ciphertext && row.iv && row.authTag && row.version ? { ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag, version: row.version } : null;

/** 嘗試解密；AES-GCM 驗證失敗、版本不在 keyring 都回 null（不外洩錯誤內容） */
const tryDecrypt = (envelope: CredentialEnvelope, organizationId: number, config: EnvelopeEncryptionConfig): string | null => {
  try {
    return decryptEnvelope(envelope, lighthouseAiCredentialAad(organizationId), config);
  } catch {
    return null;
  }
};

const sameEnvelope = (a: CredentialEnvelope, b: CredentialEnvelope): boolean =>
  a.version === b.version && a.ciphertext.equals(b.ciphertext) && a.iv.equals(b.iv) && a.authTag.equals(b.authTag);

/**
 * 兩組 keyring 不得共用 key material；否則「分開金鑰」沒有意義，分類也無法區分。
 */
export function assertDistinctKeyrings(source: EnvelopeEncryptionConfig, target: EnvelopeEncryptionConfig): void {
  for (const targetKey of target.keys.values()) {
    for (const sourceKey of source.keys.values()) {
      if (targetKey.equals(sourceKey)) throw new Error('LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS must not reuse any FUTURE_LETTER_ENCRYPTION_KEYS key material');
    }
  }
}

interface Classified { classification: KeyringMigrationClassification; plaintext: string | null }

/** 分類一列：先試目標 keyring（已遷移），再試來源 keyring；末四碼必須與 key_last4 一致 */
const classify = (row: CredentialEnvelopeRow, source: EnvelopeEncryptionConfig, target: EnvelopeEncryptionConfig): Classified => {
  const envelope = toEnvelope(row);
  if (!envelope) return { classification: KEYRING_MIGRATION_CLASSIFICATIONS.UNDECRYPTABLE, plaintext: null };
  const asTarget = tryDecrypt(envelope, row.organizationId, target);
  if (asTarget !== null) {
    return asTarget.slice(-4) === row.keyLast4
      ? { classification: KEYRING_MIGRATION_CLASSIFICATIONS.ALREADY_TARGET, plaintext: null }
      : { classification: KEYRING_MIGRATION_CLASSIFICATIONS.LAST4_MISMATCH, plaintext: null };
  }
  const asSource = tryDecrypt(envelope, row.organizationId, source);
  if (asSource === null) return { classification: KEYRING_MIGRATION_CLASSIFICATIONS.UNDECRYPTABLE, plaintext: null };
  if (asSource.slice(-4) !== row.keyLast4) return { classification: KEYRING_MIGRATION_CLASSIFICATIONS.LAST4_MISMATCH, plaintext: null };
  return { classification: KEYRING_MIGRATION_CLASSIFICATIONS.WILL_MIGRATE, plaintext: asSource };
};

const summarize = (mode: KeyringMigrationReport['mode'], rows: KeyringMigrationRowReport[]): KeyringMigrationReport => {
  const counts: Record<string, number> = { total: rows.length };
  for (const row of rows) {
    counts[row.classification] = (counts[row.classification] ?? 0) + 1;
    counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;
  }
  return { mode, rows, counts, ok: rows.every(row => row.outcome !== KEYRING_MIGRATION_OUTCOMES.FAILED) };
};

const failedClassification = (classification: KeyringMigrationClassification): boolean =>
  classification === KEYRING_MIGRATION_CLASSIFICATIONS.UNDECRYPTABLE || classification === KEYRING_MIGRATION_CLASSIFICATIONS.LAST4_MISMATCH;

/** dry-run：只分類，不寫入 */
export async function planKeyringMigration(store: KeyringMigrationStore, source: EnvelopeEncryptionConfig, target: EnvelopeEncryptionConfig): Promise<KeyringMigrationReport> {
  const rows = await store.listEncryptedRows();
  return summarize('dry-run', rows.map(row => {
    const { classification } = classify(row, source, target);
    return {
      organizationId: row.organizationId,
      classification,
      outcome: failedClassification(classification) ? KEYRING_MIGRATION_OUTCOMES.FAILED : KEYRING_MIGRATION_OUTCOMES.SKIPPED,
      ...(failedClassification(classification) ? { reason: classification } : {})
    };
  }));
}

/** 備份目前所有有密文列的舊信封（只有密文，沒有明文）；在 apply 前呼叫 */
export async function buildKeyringBackup(store: KeyringMigrationStore, now = new Date()): Promise<KeyringBackupFile> {
  const rows = await store.listEncryptedRows();
  return {
    kind: 'lighthouse-ai-credential-keyring-backup',
    createdAt: now.toISOString(),
    rows: rows.flatMap(row => {
      const envelope = toEnvelope(row);
      return envelope ? [{ organizationId: row.organizationId, ciphertext: envelope.ciphertext.toString('base64'), iv: envelope.iv.toString('base64'), authTag: envelope.authTag.toString('base64'), version: envelope.version }] : [];
    })
  };
}

/** 備份中是否有與目前信封完全相同的列（rollback 只能還原備份裡有的列） */
const inBackup = (backup: KeyringBackupFile, organizationId: number, envelope: CredentialEnvelope): boolean =>
  backup.rows.some(entry => entry.organizationId === organizationId && entry.version === envelope.version
    && Buffer.from(entry.ciphertext, 'base64').equals(envelope.ciphertext)
    && Buffer.from(entry.iv, 'base64').equals(envelope.iv)
    && Buffer.from(entry.authTag, 'base64').equals(envelope.authTag));

/**
 * apply：will_migrate 列用目標 keyring active 版本重新加密，CAS 寫入後立即用目標 keyring 解密，明文必須與原明文相同；
 * 驗證失敗就 CAS 寫回舊信封。其他分類不動。任一列失敗 → report.ok=false，但仍處理其他列。
 * 傳入 backup 時，只遷移信封與備份完全相同的列；備份之後才寫入或變更的列不動（not_in_backup），確保每筆遷移都能 rollback。
 */
export async function applyKeyringMigration(store: KeyringMigrationStore, source: EnvelopeEncryptionConfig, target: EnvelopeEncryptionConfig, backup?: KeyringBackupFile): Promise<KeyringMigrationReport> {
  assertDistinctKeyrings(source, target);
  const rows = await store.listEncryptedRows();
  const reports: KeyringMigrationRowReport[] = [];
  for (const row of rows) {
    const { classification, plaintext } = classify(row, source, target);
    const base = { organizationId: row.organizationId, classification };
    const original = toEnvelope(row);
    if (classification !== KEYRING_MIGRATION_CLASSIFICATIONS.WILL_MIGRATE || plaintext === null || !original) {
      reports.push(failedClassification(classification) ? { ...base, outcome: KEYRING_MIGRATION_OUTCOMES.FAILED, reason: classification } : { ...base, outcome: KEYRING_MIGRATION_OUTCOMES.SKIPPED });
      continue;
    }
    if (backup && !inBackup(backup, row.organizationId, original)) {
      reports.push({ ...base, outcome: KEYRING_MIGRATION_OUTCOMES.FAILED, reason: 'not_in_backup' });
      continue;
    }
    const next = encryptEnvelope(plaintext, lighthouseAiCredentialAad(row.organizationId), target);
    if (!(await store.compareAndSwap(row.organizationId, original, next))) {
      reports.push({ ...base, outcome: KEYRING_MIGRATION_OUTCOMES.FAILED, reason: 'concurrent_change' });
      continue;
    }
    const written = await store.getRow(row.organizationId);
    const writtenEnvelope = written ? toEnvelope(written) : null;
    const verified = writtenEnvelope ? tryDecrypt(writtenEnvelope, row.organizationId, target) : null;
    if (verified !== null && verified === plaintext) {
      reports.push({ ...base, outcome: KEYRING_MIGRATION_OUTCOMES.MIGRATED });
      continue;
    }
    const reverted = writtenEnvelope && sameEnvelope(writtenEnvelope, next) ? await store.compareAndSwap(row.organizationId, next, original) : false;
    reports.push({ ...base, outcome: KEYRING_MIGRATION_OUTCOMES.FAILED, reason: reverted ? 'verify_failed_reverted' : 'verify_failed_not_reverted' });
  }
  return summarize('apply', reports);
}

/** 解析並驗證備份 JSON；格式不符直接丟錯 */
export function parseKeyringBackup(serialized: string): KeyringBackupFile {
  const parsed: unknown = JSON.parse(serialized);
  if (!parsed || typeof parsed !== 'object' || (parsed as { kind?: unknown }).kind !== 'lighthouse-ai-credential-keyring-backup' || !Array.isArray((parsed as { rows?: unknown }).rows)) {
    throw new Error('Backup file is not a lighthouse-ai-credential keyring backup');
  }
  const backup = parsed as KeyringBackupFile;
  for (const row of backup.rows) {
    if (!Number.isSafeInteger(row.organizationId) || typeof row.ciphertext !== 'string' || typeof row.iv !== 'string' || typeof row.authTag !== 'string' || typeof row.version !== 'string') {
      throw new Error('Backup file contains a malformed row');
    }
  }
  return backup;
}

/**
 * rollback：把備份的舊信封寫回。只有在「目前密文用目標 keyring 解得開，且明文與備份用來源 keyring 解出的相同」時才寫回，
 * 避免覆寫遷移後使用者重新設定的新 key；已是備份內容則跳過。寫回後用來源 keyring 驗證。
 */
export async function rollbackKeyringMigration(store: KeyringMigrationStore, backup: KeyringBackupFile, source: EnvelopeEncryptionConfig, target: EnvelopeEncryptionConfig): Promise<KeyringMigrationReport> {
  const reports: KeyringMigrationRowReport[] = [];
  for (const entry of backup.rows) {
    const old: CredentialEnvelope = { ciphertext: Buffer.from(entry.ciphertext, 'base64'), iv: Buffer.from(entry.iv, 'base64'), authTag: Buffer.from(entry.authTag, 'base64'), version: entry.version };
    const current = await store.getRow(entry.organizationId);
    const currentEnvelope = current ? toEnvelope(current) : null;
    const fail = (classification: KeyringMigrationClassification, reason: string): void => { reports.push({ organizationId: entry.organizationId, classification, outcome: KEYRING_MIGRATION_OUTCOMES.FAILED, reason }); };
    if (!current || !currentEnvelope) { fail(KEYRING_MIGRATION_CLASSIFICATIONS.UNDECRYPTABLE, 'row_missing_or_cleared'); continue; }
    if (sameEnvelope(currentEnvelope, old)) {
      reports.push({ organizationId: entry.organizationId, classification: KEYRING_MIGRATION_CLASSIFICATIONS.WILL_MIGRATE, outcome: KEYRING_MIGRATION_OUTCOMES.SKIPPED, reason: 'already_restored' });
      continue;
    }
    const oldPlain = tryDecrypt(old, entry.organizationId, source);
    if (oldPlain === null) { fail(KEYRING_MIGRATION_CLASSIFICATIONS.UNDECRYPTABLE, 'backup_undecryptable_with_source'); continue; }
    const currentPlain = tryDecrypt(currentEnvelope, entry.organizationId, target);
    if (currentPlain === null) { fail(KEYRING_MIGRATION_CLASSIFICATIONS.UNDECRYPTABLE, 'current_undecryptable_with_target'); continue; }
    if (currentPlain !== oldPlain) { fail(KEYRING_MIGRATION_CLASSIFICATIONS.ALREADY_TARGET, 'changed_since_migration'); continue; }
    if (!(await store.compareAndSwap(entry.organizationId, currentEnvelope, old))) { fail(KEYRING_MIGRATION_CLASSIFICATIONS.ALREADY_TARGET, 'concurrent_change'); continue; }
    const written = await store.getRow(entry.organizationId);
    const writtenEnvelope = written ? toEnvelope(written) : null;
    const verified = writtenEnvelope ? tryDecrypt(writtenEnvelope, entry.organizationId, source) : null;
    if (verified === null || verified !== oldPlain) { fail(KEYRING_MIGRATION_CLASSIFICATIONS.ALREADY_TARGET, 'restore_verify_failed'); continue; }
    reports.push({ organizationId: entry.organizationId, classification: KEYRING_MIGRATION_CLASSIFICATIONS.ALREADY_TARGET, outcome: KEYRING_MIGRATION_OUTCOMES.RESTORED });
  }
  return summarize('rollback', reports);
}

export interface KeyringMigrationArgs {
  mode: 'dry-run' | 'apply' | 'rollback';
  backupPath: string | null;
}

/**
 * 解析 CLI 參數：預設 dry-run；--apply 必須搭配 --backup <path>；--rollback <path> 不可與 --apply 並用。
 */
export function parseKeyringMigrationArgs(argv: string[]): KeyringMigrationArgs {
  const valueOf = (flag: string): string | null => {
    const index = argv.indexOf(flag);
    if (index < 0) return null;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a path`);
    return value;
  };
  const known = new Set(['--dry-run', '--apply', '--backup', '--rollback']);
  argv.forEach((arg, index) => {
    const previous = argv[index - 1];
    if (arg.startsWith('--') && !known.has(arg)) throw new Error(`Unknown option ${arg}`);
    if (!arg.startsWith('--') && previous !== '--backup' && previous !== '--rollback') throw new Error(`Unexpected argument ${arg}`);
  });
  const apply = argv.includes('--apply');
  const rollback = valueOf('--rollback');
  const backup = valueOf('--backup');
  if (apply && rollback) throw new Error('--apply and --rollback cannot be combined');
  if (rollback && argv.includes('--dry-run')) throw new Error('--rollback cannot be combined with --dry-run');
  if (apply && argv.includes('--dry-run')) throw new Error('--apply cannot be combined with --dry-run');
  if (rollback) return { mode: 'rollback', backupPath: rollback };
  if (apply) {
    if (!backup) throw new Error('--apply requires --backup <path>');
    return { mode: 'apply', backupPath: backup };
  }
  return { mode: 'dry-run', backupPath: null };
}

/** pg 用的最小 client 介面（腳本傳入 pg.Client） */
export interface KeyringMigrationSqlClient {
  query<R>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

interface SqlRow { organization_id: number; api_key_ciphertext: Buffer | null; encryption_iv: Buffer | null; encryption_auth_tag: Buffer | null; encryption_version: string | null; key_last4: string | null }

const COLUMNS = 'organization_id, api_key_ciphertext, encryption_iv, encryption_auth_tag, encryption_version, key_last4';
const fromSql = (row: SqlRow): CredentialEnvelopeRow => ({
  organizationId: row.organization_id, ciphertext: row.api_key_ciphertext, iv: row.encryption_iv, authTag: row.encryption_auth_tag, version: row.encryption_version, keyLast4: row.key_last4
});

/** 以 pg client 實作 store；CAS 用 WHERE 比對舊的四個信封欄位，不動 updated_at／updated_by（key 本身沒變） */
export function createSqlKeyringMigrationStore(client: KeyringMigrationSqlClient): KeyringMigrationStore {
  return {
    listEncryptedRows: async (): Promise<CredentialEnvelopeRow[]> => (await client.query<SqlRow>(`SELECT ${COLUMNS} FROM organization_ai_credentials WHERE api_key_ciphertext IS NOT NULL ORDER BY organization_id`)).rows.map(fromSql),
    getRow: async (organizationId: number): Promise<CredentialEnvelopeRow | null> => {
      const result = await client.query<SqlRow>(`SELECT ${COLUMNS} FROM organization_ai_credentials WHERE organization_id = $1`, [organizationId]);
      return result.rows[0] ? fromSql(result.rows[0]) : null;
    },
    compareAndSwap: async (organizationId: number, expected: CredentialEnvelope, next: CredentialEnvelope): Promise<boolean> => {
      const result = await client.query(
        `UPDATE organization_ai_credentials
            SET api_key_ciphertext = $1, encryption_iv = $2, encryption_auth_tag = $3, encryption_version = $4
          WHERE organization_id = $5 AND api_key_ciphertext = $6 AND encryption_iv = $7 AND encryption_auth_tag = $8 AND encryption_version = $9`,
        [next.ciphertext, next.iv, next.authTag, next.version, organizationId, expected.ciphertext, expected.iv, expected.authTag, expected.version]
      );
      return result.rowCount === 1;
    }
  };
}
