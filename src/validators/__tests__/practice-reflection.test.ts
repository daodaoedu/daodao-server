import { patchNextIntentSchema, patchReflectionSchema } from '../practice.validators';

describe('private reflection answers (FR-007)', () => {
  const cases = [
    { schema: patchReflectionSchema, field: 'reflection' },
    { schema: patchNextIntentSchema, field: 'nextIntent' }
  ] as const;

  it.each(cases)('rejects an answer containing only whitespace for $field', ({ schema, field }) => {
    for (const value of ['', '   ', '\n\t　']) {
      expect(schema.safeParse({ [field]: value }).success).toBe(false);
    }
  });

  it.each(cases)('normalizes outer whitespace and preserves line breaks for $field', ({ schema, field }) => {
    const result = schema.safeParse({ [field]: '  第一行\n第二行  ' });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toMatchObject({ [field]: '第一行\n第二行' });
  });

  it.each(cases)('accepts 2000 characters and rejects 2001 for $field', ({ schema, field }) => {
    expect(schema.safeParse({ [field]: '字'.repeat(2000) }).success).toBe(true);
    expect(schema.safeParse({ [field]: '字'.repeat(2001) }).success).toBe(false);
  });
});
