import { isValidRedirectUri, validateRedirectParam } from '../redirect-validation';
import { createOAuthState, encodeOAuthState, validateOAuthState } from '../oauth-state';

const summaryPath = '/practices/82ea5545-a579-4890-a633-acf01e4cbbe1/summary';

// FR-002: a signed-out participant must be able to start Google sign-in and
// return to the same practice's reflection section, rather than auth/error.
describe('OAuth redirect destinations', () => {
  it('accepts the summary reflection destination emitted by the login page', () => {
    expect(isValidRedirectUri(`${summaryPath}?writeReflection=1#practice-reflection`)).toBe(true);
  });

  it('preserves the reflection query and anchor through the direct redirect parameter entry', () => {
    const destination = `${summaryPath}?writeReflection=1#practice-reflection`;
    const redirect = validateRedirectParam(destination);
    expect(redirect).toBe(destination);
    expect(isValidRedirectUri(redirect ?? '')).toBe(true);
  });

  it.each(['\n', '\r\n', '\t'])('does not trim raw controls away before redirect validation: %j', control => {
    expect(validateRedirectParam(`${summaryPath}?writeReflection=1#practice-reflection${control}`)).toBeNull();
  });

  it('accepts the same reflection destination carried by the frontend encoded state', () => {
    const destination = `${summaryPath}?writeReflection=1#practice-reflection`;
    const result = validateOAuthState(encodeOAuthState(createOAuthState(destination, 'app')));
    expect(result.valid).toBe(true);
    expect(result.state?.redirectUrl).toBe(destination);
    expect(isValidRedirectUri(result.state?.redirectUrl ?? '')).toBe(true);
  });

  it('rejects raw control characters even when the encoded state is well formed', () => {
    const result = validateOAuthState(encodeOAuthState(createOAuthState(`${summaryPath}#practice-reflection\n`, 'app')));
    expect(result.valid).toBe(true);
    expect(isValidRedirectUri(result.state?.redirectUrl ?? '')).toBe(false);
  });

  it.each([
    '/',
    '/profile',
    '/en/practices/example/summary?writeReflection=1',
    `${summaryPath}#practice-reflection`,
    '/profile?tab=progress#section_2',
    '/profile?next=%2Fsettings%2Fprofile',
    ' /profile ',
  ])('accepts the existing relative destination or safe anchor: %s', destination => {
    expect(isValidRedirectUri(destination)).toBe(true);
  });

  it.each([
    '',
    'https://evil.example/path#practice-reflection',
    'https://app-dev.daodao.so/practices/example/summary#practice-reflection',
    '//evil.example/path#practice-reflection',
    '///evil.example/path',
    'javascript:alert(1)',
    'data:text/html,unsafe',
    'https://user:pass@evil.example/path',
    '/\\evil.example/path',
    '/path\\to#practice-reflection',
    '/%2f%2fevil.example/path',
    '/%5cevil.example/path',
    '/%252f%252fevil.example/path',
    '/path?next=https://evil.example',
    '/path?bad=value/another',
    '/path?bad=value+another',
    '/path#',
    '/path#one#two',
    '/path#//evil.example',
    '/path#https://evil.example',
    '/path#user@evil.example',
    '/path#anchor\\suffix',
    '/path#anchor/suffix',
    '/path#anchor%2fsuffix',
    '/path#anchor%0d%0aLocation',
    '/path#anchor?query=value',
    '/pa\nth#anchor',
    '/path#an\rchor',
    '/path#an\tchor',
    '/path#an\u0000chor',
    '/path#an\u007fchor',
    '/path#anchor\n',
    '/path#anchor\r\n',
    '/path#anchor\t',
    '\n/path#anchor',
    `/${'a'.repeat(2048)}#anchor`,
  ])('rejects external, malformed, or previously disallowed destinations: %s', destination => {
    expect(isValidRedirectUri(destination)).toBe(false);
  });

  it('preserves configured app custom schemes without allowing another protocol', () => {
    const original = process.env.ALLOWED_CUSTOM_SCHEMES;
    process.env.ALLOWED_CUSTOM_SCHEMES = 'daodao://';
    try {
      expect(isValidRedirectUri('daodao://auth/callback?state=example')).toBe(true);
      expect(isValidRedirectUri('other-app://auth/callback')).toBe(false);
    } finally {
      if (original === undefined) delete process.env.ALLOWED_CUSTOM_SCHEMES;
      else process.env.ALLOWED_CUSTOM_SCHEMES = original;
    }
  });
});
