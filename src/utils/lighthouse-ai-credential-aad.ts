/**
 * organization_ai_credentials 信封加密的 AAD：綁定組織 id，換組織密文就解不開。
 * 服務與 keyring 遷移腳本共用，確保兩邊用同一個字串格式。
 */
export const lighthouseAiCredentialAad = (organizationId: number): string => `lighthouse-ai-credential:v1:${organizationId}`;
