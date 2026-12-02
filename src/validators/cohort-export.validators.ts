import { z } from 'zod';
import '../config/openapi-registry';
export const exportConsentSchema = z.object({ consent: z.boolean() });
export const exportConsentResponseSchema = z.object({ cohortId: z.number().int(), consent: z.boolean(), optedInAt: z.date().nullable() });
export const cohortExportResponseSchema = z.object({
  cohortId: z.number().int(), exportedAt: z.date(),
  learners: z.array(z.object({ nickname: z.string().nullable(), practices: z.array(z.object({
    practiceGroup: z.string().regex(/^(template|practice):\d+$/).openapi({ description: '模板分組鍵（與儀表板／成果相同）：`template:<templateId>` 或 `practice:<practiceId>`' }),
    title: z.string().openapi({ description: '顯示名稱：模板標題優先（原為實踐自己的標題）' }),
    checkinSummary: z.array(z.string()).openapi({ description: '所屬實踐期間內最近 10 則打卡筆記' }),
    reflectionExcerpt: z.string().nullable()
  })) }))
});

