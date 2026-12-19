import { z } from 'zod';
import '../config/openapi-registry';

const text = z.string().trim().min(1).refine(value => !value.includes('\0'));

export const servicesSchema = z.array(z.object({
  name: text.openapi({ description: '服務名稱', example: '職涯諮詢' }),
  description: text.openapi({ description: '服務簡介', example: '一起規劃職涯下一步' })
}).strict());
