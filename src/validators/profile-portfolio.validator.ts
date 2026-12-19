import { z } from 'zod';
import { servicesSchema } from './profile-services.validator';
import { apiSuccessResponseSchema } from './api-response.validators';

const eventSchema = z.object({
  id: z.number().int().positive().openapi({ description: '公開活動詳情 ID', example: 85 }),
  title: z.string().openapi({ description: '場次標題', example: '讀書會' }),
  start: z.string().openapi({ description: '開始日期', example: '2026-12-10' }),
  end: z.string().openapi({ description: '結束日期', example: '2026-12-12' }),
  description: z.string().optional().openapi({ description: '場次簡介', example: '共同讀書' }),
  format: z.string().optional().openapi({ description: '活動形式', example: 'sync,physical' })
}).openapi('ProfilePortfolioEvent');

export const profilePortfolioSchema = z.object({
  partner: z.boolean().openapi({ description: '可展示的燈塔夥伴身分', example: true }),
  services: servicesSchema.openapi({ description: '已儲存服務', example: [] }),
  recent: z.array(eventSchema).openapi({ description: '近期公開活動', example: [] }),
  past: z.array(eventSchema).openapi({ description: '過往公開活動', example: [] }),
  pastCount: z.number().int().nonnegative().optional().openapi({ description: '公開過往場次數', example: 2 }),
  joined: z.number().int().nonnegative().optional().openapi({ description: '公開過往場次去重已加入人數，資料不完整時省略', example: 0 })
}).openapi('ProfilePortfolio');

export const replaceServicesSchema = z.object({
  profileId: z.string().uuid().openapi({
    description: '頁面所屬外部 ID，必須與登入者一致',
    example: '550e8400-e29b-41d4-a716-446655440000'
  }),
  services: servicesSchema.openapi({ description: '完整服務清單，空陣列代表移除全部', example: [] })
}).strict().openapi('ReplaceProfileServices');

export const servicesResponseSchema = apiSuccessResponseSchema(z.object({ services: servicesSchema }));
