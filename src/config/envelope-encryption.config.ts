/**
 * 通用 AES-256-GCM 版本化 keyring 設定（沿 future-letter-encryption.config 的格式）：
 * - `<PREFIX>_ENCRYPTION_KEYS`：JSON 物件 { "<version>": "<base64 32 bytes>" }
 * - `<PREFIX>_ACTIVE_KEY_VERSION`：目前加密用的版本（預設 v1）
 */
export interface EnvelopeEncryptionConfig {
  activeVersion: string;
  keys: ReadonlyMap<string, Buffer>;
}

const cache = new Map<string, EnvelopeEncryptionConfig>();

function decodeKey(label: string, version: string, encoded: unknown): Buffer {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new Error(`${label} encryption key ${version} must be a base64 string`);
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw new Error(`${label} encryption key ${version} must decode to exactly 32 bytes`);
  }
  return key;
}

export interface EnvelopeKeyringSource {
  /** 人看的名稱，只用在錯誤訊息 */
  label: string;
  keysEnv: string;
  activeVersionEnv: string;
}

/**
 * 讀取並驗證 keyring（lazy，結果依 keysEnv 快取）；錯誤訊息只含 env 名稱與版本名，不含 key 值。
 */
export function loadEnvelopeEncryptionConfig(source: EnvelopeKeyringSource): EnvelopeEncryptionConfig {
  const cached = cache.get(source.keysEnv);
  if (cached) return cached;

  const serializedKeys = process.env[source.keysEnv];
  const activeVersion = process.env[source.activeVersionEnv] || 'v1';
  if (!serializedKeys) {
    throw new Error(`${source.keysEnv} is required`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(serializedKeys);
  } catch {
    throw new Error(`${source.keysEnv} must be valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${source.keysEnv} must be a JSON object`);
  }
  const keys = new Map(Object.entries(parsed).map(([version, key]) => [version, decodeKey(source.label, version, key)]));
  if (!keys.has(activeVersion)) {
    throw new Error(`${source.label} active key version ${activeVersion} is missing from the keyring`);
  }
  const config = { activeVersion, keys };
  cache.set(source.keysEnv, config);
  return config;
}

/**
 * 組織自帶 AI API key 的 keyring（migration 089 organization_ai_credentials）。
 * 必須獨立設定 LIGHTHOUSE_AI_CREDENTIAL_*，不退回 FUTURE_LETTER_*（daodao#576 FR-024）；
 * 舊資料遷移見 scripts/migrate-lighthouse-ai-credential-keyring.ts。
 */
export const LIGHTHOUSE_AI_CREDENTIAL_KEYRING: EnvelopeKeyringSource = {
  label: 'Lighthouse AI credential',
  keysEnv: 'LIGHTHOUSE_AI_CREDENTIAL_ENCRYPTION_KEYS',
  activeVersionEnv: 'LIGHTHOUSE_AI_CREDENTIAL_ACTIVE_KEY_VERSION'
};

/**
 * 遷移來源：歷史上 Lighthouse AI 憑證曾退回使用的 Future Letter keyring。只給遷移腳本使用。
 */
export const FUTURE_LETTER_KEYRING: EnvelopeKeyringSource = {
  label: 'Future Letter',
  keysEnv: 'FUTURE_LETTER_ENCRYPTION_KEYS',
  activeVersionEnv: 'FUTURE_LETTER_ACTIVE_KEY_VERSION'
};

/** 取得 Lighthouse AI 憑證 keyring；缺設定或設定無效時丟出不含 key 值的 Error */
export function getLighthouseAiCredentialEncryptionConfig(): EnvelopeEncryptionConfig {
  return loadEnvelopeEncryptionConfig(LIGHTHOUSE_AI_CREDENTIAL_KEYRING);
}

/** Test-only cache reset. */
export function resetEnvelopeEncryptionConfigForTests(): void {
  cache.clear();
}
