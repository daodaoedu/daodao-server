import { z } from 'zod';

export const profileEmailSchema = z.string().trim().max(255).email('請輸入有效的電子郵件格式');

export function resolveContactEmail(user: {
  contact_email?: string | null;
  google_registration_email?: string | null;
}): string | null {
  // Only NULL means never set. A cleared address must not re-enable the default.
  const address = user.contact_email ?? user.google_registration_email;
  if (!address) return null;
  const result = profileEmailSchema.safeParse(address);
  return result.success ? result.data : null;
}
