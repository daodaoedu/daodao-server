import { z } from 'zod';
import { registry } from '../config/openapi-registry';
import { apiSuccessResponseSchema } from './api-response.validators';

export const consentSchema = z.strictObject({ consent: z.literal(true) });
export const settingsSchema = z.union([
  z.strictObject({ enabled: z.boolean() }),
  z.strictObject({ calendarId: z.string().min(1).max(1024) })
]);

export const calendarStateSchema = z.object({
  linked: z.boolean(), email: z.string().nullable(), enabled: z.boolean(),
  calendarId: z.string().nullable(),
  calendars: z.array(z.object({ id: z.string(), name: z.string(), primary: z.boolean() })),
  status: z.enum(['idle', 'pending', 'failed', 'reauth'])
});
const ok = z.object({ ok: z.literal(true) });
const path = '/api/v1/me/google-calendar';
for (const [method, suffix, summary, input, output] of [
  ['get', '', '取得日曆連結與可選日曆', null, calendarStateSchema],
  ['post', '/connect', '同意後取得 Google 授權網址', consentSchema, z.object({ url: z.string() })],
  ['patch', '', '變更自動同步或目標日曆', settingsSchema, ok],
  ['post', '/retry', '重試日曆同步', z.strictObject({}), ok],
  ['delete', '', '解除連結並保留活動', null, ok]
] as const) {
  registry.registerPath({
    method, path: path + suffix, summary, tags: ['Me'],
    request: input ? { body: { required: true, content: { 'application/json': { schema: input } } } } : {},
    responses: { 200: { description: '成功', content: { 'application/json': { schema: apiSuccessResponseSchema(output) } } } }
  });
}
