/**
 * PostgreSQL identifier 引號處理
 *
 * 表名、欄位名無法以 bind 參數傳入；必須動態組 identifier 時，
 * 依 PostgreSQL 規則把內含的雙引號雙寫後整段以雙引號包住（等同 quote_ident）。
 */
export const quoteIdentifier = (name: string): string => {
  if (name.length === 0 || name.includes('\0')) {
    throw new Error('Invalid SQL identifier');
  }
  return `"${name.replace(/"/g, '""')}"`;
};
