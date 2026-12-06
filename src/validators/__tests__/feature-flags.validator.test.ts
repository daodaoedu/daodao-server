import { createFeatureFlagSchema, featureFlagParamsSchema, publicFeatureFlagsQuerySchema, updateFeatureFlagSchema } from '../feature-flags.validator';
const configuration = { expectedRevision: 1, name: 'Feature', description: '', stage: 'off', organizationIds: [] };
describe('feature release input contract', () => {
  test.each(['homeTimeline', 'newFeature_v2-test', 'a'.repeat(64)])('accepts extensible identifier %s', key => {
    expect(featureFlagParamsSchema.parse({ key })).toEqual({ key });
  });
  test.each(['', '9first', 'dot.key', '../key', 'a'.repeat(65), 'with space'])('rejects malformed identifier %s', key => {
    expect(featureFlagParamsSchema.safeParse({ key }).success).toBe(false);
  });
  it('trims metadata and registers without permitting an initial stage', () => {
    expect(createFeatureFlagSchema.parse({ key: 'newFeature', name: ' Name ', description: ' Detail ' })).toEqual({ key: 'newFeature', name: 'Name', description: 'Detail' });
    expect(createFeatureFlagSchema.safeParse({ key: 'newFeature', name: 'Name', description: '', stage: 'ga' }).success).toBe(false);
  });
  test.each(['off', 'beta', 'ga'])('permits retained organization roster at %s stage', stage => {
    expect(updateFeatureFlagSchema.parse({ ...configuration, stage, organizationIds: [1] }).stage).toBe(stage);
  });
  test.each([
    {}, { ...configuration, enabled: true }, { ...configuration, stage: 'unknown' },
    { ...configuration, stage: 'alpha' }, { ...configuration, organizationIds: [1, 1] },
    { ...configuration, organizationIds: [0] }, { ...configuration, organizationIds: ['1'] },
    { ...configuration, organizationIds: [2147483648] }, { ...configuration, name: ' ' },
    { ...configuration, name: 'a'.repeat(101) }, { ...configuration, description: 'a'.repeat(501) }
  ])('rejects malformed full configuration %j', value => {
    expect(updateFeatureFlagSchema.safeParse(value).success).toBe(false);
  });
  it('accepts alpha only with a nonempty roster', () => {
    expect(updateFeatureFlagSchema.parse({ ...configuration, stage: 'alpha', organizationIds: [1] }).organizationIds).toEqual([1]);
  });
  test.each(['0', '-1', '1.2', 'bad', '2147483648', ['1', '2']])('rejects invalid current organization %j', organizationId => {
    expect(publicFeatureFlagsQuerySchema.safeParse({ organizationId }).success).toBe(false);
  });
  it('parses optional current organization without accepting arbitrary query fields', () => {
    expect(publicFeatureFlagsQuerySchema.parse({ organizationId: '9' })).toEqual({ organizationId: 9 });
    expect(publicFeatureFlagsQuerySchema.parse({})).toEqual({});
    expect(publicFeatureFlagsQuerySchema.safeParse({ userId: '7' }).success).toBe(false);
  });
});

describe('feature control revision and stewardship', () => {
  it('requires a positive integer revision on update', () => {
    const { expectedRevision: _revision, ...legacy } = configuration;
    expect(updateFeatureFlagSchema.safeParse(legacy).success).toBe(false);
    for (const expectedRevision of [0, -1, 1.5, '1', null]) expect(updateFeatureFlagSchema.safeParse({ ...configuration, expectedRevision }).success).toBe(false);
  });
  it('accepts nullable stewardship and a real leap-day date', () => {
    expect(updateFeatureFlagSchema.parse({ ...configuration, owner: ' 團隊 A ', reviewDate: '2028-02-29' })).toMatchObject({ owner: '團隊 A', reviewDate: '2028-02-29' });
    expect(createFeatureFlagSchema.parse({ key: 'feature', name: 'Feature', description: '', owner: null, reviewDate: null })).toMatchObject({ owner: null, reviewDate: null });
  });
  test.each(['2026-02-29', '2026-04-31', '2026-13-01', '2026-00-01', '2026-1-01', '2026-01-01T00:00:00Z', '0000-01-01'])('rejects unsafe date %s', reviewDate => {
    expect(updateFeatureFlagSchema.safeParse({ ...configuration, reviewDate }).success).toBe(false);
  });
  it('limits owner to 100 characters', () => {
    expect(updateFeatureFlagSchema.safeParse({ ...configuration, owner: 'a'.repeat(101) }).success).toBe(false);
  });
});
