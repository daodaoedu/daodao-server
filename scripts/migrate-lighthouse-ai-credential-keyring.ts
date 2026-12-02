/**
 * Lighthouse AI 憑證 keyring 遷移（daodao#576 FR-025）：Future Letter keyring 密文 → Lighthouse keyring 密文。
 *
 * 前置（兩組都必填，由部署 secret 注入，不要放在命令列、不要印出 env）：
 *   DATABASE_URL                                   明確指定目標 DB
 *   FUTURE_LETTER_ENCRYPTION_KEYS (+ FUTURE_LETTER_ACTIVE_KEY_VERSION)                       來源（舊）keyring
 *   LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS (+ LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION) 目標（新）keyring，
 *     獨立產生：openssl rand -base64 32；不得與 Future Letter 共用 key（腳本會擋）
 *
 * 部署順序：
 *   1. 在環境設好 LIGHTHOUSE_AI_CREDENTIAL_*（此時仍跑舊程式，舊程式會優先用 LIGHTHOUSE 設定，
 *      所以設好後到遷移完成前，舊密文會讀不到——請在維護時段一次做完 1→3，或先跑遷移再重啟）
 *   2. 跑遷移：
 *      a. dry-run（預設，只分類不寫入）：
 *         pnpm exec ts-node --transpile-only scripts/migrate-lighthouse-ai-credential-keyring.ts
 *         分類：already_target（已是新 key）／will_migrate（舊 key、末四碼相符）／undecryptable／last4_mismatch
 *      b. 備份＋套用：
 *         pnpm exec ts-node --transpile-only scripts/migrate-lighthouse-ai-credential-keyring.ts --apply --backup <path>.json
 *         備份只含舊信封（密文、iv、tag、version、organization id），不含明文；檔案已存在會拒絕覆寫。妥善保存直到確認完成。
 *      c. 驗證：再跑一次 dry-run，所有列應為 already_target；到燈塔組織設定對遷移的組織按「測試連線」。
 *      d. 失敗時回復（需要同樣兩組 env）：
 *         pnpm exec ts-node --transpile-only scripts/migrate-lighthouse-ai-credential-keyring.ts --rollback <path>.json
 *         只寫回「目前密文用新 key 解得開且明文與備份相同」的列；遷移後被使用者改過的 key 不會被覆寫。
 *         回復後必須同時移除環境的 LIGHTHOUSE_* 並部署仍有 fallback 的舊程式，否則舊密文讀不到。
 *   3. 部署移除 Future Letter fallback 的程式。
 *
 * 可重跑：已遷移列分類為 already_target 跳過。任一列 undecryptable／last4_mismatch／寫入衝突／驗證失敗：
 * 該列不動（或已自動寫回），列為 failed，其他列照常處理，exit code 非 0。
 * 輸出只含 organization_id、分類、結果、原因代碼與計數；不輸出明文、不輸出密文。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { Client } from 'pg';
import { FUTURE_LETTER_KEYRING, LIGHTHOUSE_AI_CREDENTIAL_KEYRING, loadEnvelopeEncryptionConfig } from '../src/config/envelope-encryption.config';
import {
  applyKeyringMigration, assertDistinctKeyrings, buildKeyringBackup, createSqlKeyringMigrationStore, parseKeyringBackup, parseKeyringMigrationArgs,
  planKeyringMigration, rollbackKeyringMigration, type KeyringMigrationReport
} from '../src/services/ai-credential-keyring-migration.service';

/** 只有這類錯誤的訊息可以印出（內容只含 env 名稱、參數說明） */
class SafeError extends Error {}

const safe = <T>(fn: () => T): T => {
  try {
    return fn();
  } catch (error) {
    throw new SafeError(error instanceof Error ? error.message : 'Invalid configuration');
  }
};

/** 執行遷移／dry-run／rollback，回傳報告 */
async function main(): Promise<KeyringMigrationReport> {
  const args = safe(() => parseKeyringMigrationArgs(process.argv.slice(2)));
  const source = safe(() => loadEnvelopeEncryptionConfig(FUTURE_LETTER_KEYRING));
  const target = safe(() => loadEnvelopeEncryptionConfig(LIGHTHOUSE_AI_CREDENTIAL_KEYRING));
  safe(() => assertDistinctKeyrings(source, target));
  const backup = args.mode === 'rollback' ? safe(() => parseKeyringBackup(readFileSync(args.backupPath as string, 'utf8'))) : null;
  if (args.mode === 'apply' && existsSync(args.backupPath as string)) throw new SafeError('Backup path already exists; choose a new file');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new SafeError('An explicit DATABASE_URL is required');

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const store = createSqlKeyringMigrationStore(client);
    if (args.mode === 'dry-run') return await planKeyringMigration(store, source, target);
    if (args.mode === 'rollback' && backup) return await rollbackKeyringMigration(store, backup, source, target);
    const snapshot = await buildKeyringBackup(store);
    writeFileSync(args.backupPath as string, JSON.stringify(snapshot, null, 2), { flag: 'wx', mode: 0o600 });
    return await applyKeyringMigration(store, source, target, snapshot);
  } finally {
    await client.end();
  }
}

main().then(report => {
  for (const row of report.rows) console.log(JSON.stringify({ organization_id: row.organizationId, classification: row.classification, outcome: row.outcome, ...(row.reason ? { reason: row.reason } : {}) }));
  console.log(JSON.stringify({ mode: report.mode, ok: report.ok, counts: report.counts }));
  if (!report.ok) process.exitCode = 1;
}).catch((error: unknown) => {
  // DB／crypto 錯誤可能夾帶參數或資料，只印可公開的設定錯誤
  console.error(error instanceof SafeError ? `Keyring migration rejected: ${error.message}` : 'Keyring migration failed; no plaintext or ciphertext was logged. Check DATABASE_URL and keyring configuration.');
  process.exitCode = 1;
});
