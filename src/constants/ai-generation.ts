/**
 * 通用 AI 生成紀錄（ai_generations）的常數。
 * 值域須與 daodao-storage migrate/sql/119_create_table_ai_generations.sql 的 CHECK 一致
 * （daodao-storage scripts/check_schema_sync.py 以 AI_GENERATION_STATUS 比對）。
 */

export const AI_GENERATION_STATUS = {
  SUCCESS: 'success',
  ERROR: 'error',
  TIMEOUT: 'timeout'
} as const;

export type AiGenerationStatus = (typeof AI_GENERATION_STATUS)[keyof typeof AI_GENERATION_STATUS];

/** 原文欄位大小上限（UTF-8 位元組），避免內部端點被灌爆 */
export const AI_GENERATION_INPUT_MAX_BYTES = 8 * 1024;
export const AI_GENERATION_OUTPUT_MAX_BYTES = 32 * 1024;

/** 失敗時 output.error 只留前幾百字，避免把整段 stack 或上游回應存進 DB */
export const AI_GENERATION_ERROR_MAX_CHARS = 500;

/** 建議的原文保留天數（input／output 到期清空，結構化欄位長期保留）；清理排程尚未實作 */
export const AI_GENERATION_CONTENT_RETENTION_DAYS = 90;
