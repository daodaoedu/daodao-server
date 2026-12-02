import { createCohortSchema, updateCohortSchema } from '../cohort.validators';
import {
  adminUpdateOrganizationSchema,
  createOrganizationSchema,
  updateOrganizationSchema,
} from '../organization.validators';
import { createResourceSchema, updateResourceSchema } from '../resource.validator';

const UNSAFE_SCHEME_URLS = [
  'javascript:alert(1)',
  'JavaScript://comment%0Aalert(1)',
  'data:text/html;base64,PHNjcmlwdD4=',
  'vbscript:msgbox(1)',
  'file:///etc/passwd',
];

describe('user-provided link fields only accept http(s)', () => {
  const linkFields = [
    ['createOrganization.externalLink', createOrganizationSchema.shape.externalLink],
    ['updateOrganization.externalLink', updateOrganizationSchema.shape.externalLink],
    ['adminUpdateOrganization.externalLink', adminUpdateOrganizationSchema.shape.externalLink],
    ['createResource.url', createResourceSchema.shape.url],
    ['createResource.imageUrl', createResourceSchema.shape.imageUrl],
    ['updateResource.url', updateResourceSchema.shape.url],
    ['updateResource.imageUrl', updateResourceSchema.shape.imageUrl],
    ['createCohort.meetingUrl', createCohortSchema.shape.meetingUrl],
    ['createCohort.externalSignupUrl', createCohortSchema.shape.externalSignupUrl],
    ['updateCohort.meetingUrl', updateCohortSchema.shape.meetingUrl],
    ['updateCohort.externalSignupUrl', updateCohortSchema.shape.externalSignupUrl],
  ] as const;

  describe.each(linkFields)('%s', (_name, schema) => {
    it.each(UNSAFE_SCHEME_URLS)('rejects %s', (value) => {
      expect(schema.safeParse(value).success).toBe(false);
    });

    it.each(['https://example.com/page', 'http://example.com'])('accepts %s', (value) => {
      expect(schema.safeParse(value).success).toBe(true);
    });
  });

  const clearableLinkFields = linkFields.filter(([name]) => !name.endsWith('.url'));

  it.each(clearableLinkFields)('%s can still be cleared', (_name, schema) => {
    expect(schema.safeParse(null).success).toBe(true);
    expect(schema.safeParse(undefined).success).toBe(true);
  });
});

describe('resource videoUrl only accepts allowed video hosts', () => {
  const videoFields = [
    ['createResource.videoUrl', createResourceSchema.shape.videoUrl],
    ['updateResource.videoUrl', updateResourceSchema.shape.videoUrl],
  ] as const;

  describe.each(videoFields)('%s', (_name, schema) => {
    it.each([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      'https://vimeo.com/123456789',
      'https://player.vimeo.com/video/123456789',
    ])('accepts %s', (value) => {
      expect(schema.safeParse(value).success).toBe(true);
    });

    it.each([
      'https://evil.example.com/fake-login',
      'https://youtube.com.evil.example.com/watch?v=dQw4w9WgXcQ',
      'https://evilyoutube.com/watch?v=dQw4w9WgXcQ',
      'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ...UNSAFE_SCHEME_URLS,
    ])('rejects %s', (value) => {
      const result = schema.safeParse(value);
      expect(result.success).toBe(false);
    });

    it('still allows clearing the video', () => {
      expect(schema.safeParse(null).success).toBe(true);
      expect(schema.safeParse(undefined).success).toBe(true);
    });
  });
});
