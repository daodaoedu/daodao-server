import { servicesSchema } from '../profile-services.validator';

describe('profile service drafts', () => {
  const service = { name: '職涯諮詢', description: '引導探索' };

  it('accepts clear and normalizes both fields', () => {
    expect(servicesSchema.parse([])).toEqual([]);
    expect(servicesSchema.parse([{ name: ' 職涯諮詢', description: '引導探索\n' }])).toEqual([service]);
  });

  it.each([
    { ...service, name: ' ' },
    { ...service, description: '\n' },
    { ...service, name: 'x\0y' },
    { ...service, userId: 42 },
    { name: 'missing description' }
  ])('rejects a mixed draft containing %j', invalid => {
    expect(servicesSchema.safeParse([service, invalid]).success).toBe(false);
  });
});
