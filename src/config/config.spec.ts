import { describe, expect, it } from 'vitest';
import { InvalidConfigError, resolveSecretFiles } from './config.js';

describe('resolveSecretFiles', () => {
  const files: Record<string, string> = { '/run/secrets/jwt': 'from-file-secret\n' };
  const readText = (path: string): string => {
    const content = files[path];
    if (content === undefined) {
      throw new Error('ENOENT');
    }
    return content;
  };

  it('reads the secret from the file named by the _FILE variable and trims the trailing newline', () => {
    const resolved = resolveSecretFiles({ ATTENDANT_JWT_SECRET_FILE: '/run/secrets/jwt' }, readText);

    expect(resolved.ATTENDANT_JWT_SECRET).toBe('from-file-secret');
  });

  it('keeps a secret given directly over the file', () => {
    const resolved = resolveSecretFiles({ ATTENDANT_JWT_SECRET: 'direct', ATTENDANT_JWT_SECRET_FILE: '/run/secrets/jwt' }, readText);

    expect(resolved.ATTENDANT_JWT_SECRET).toBe('direct');
  });

  it('fails the configuration when the file cannot be read', () => {
    expect(() => resolveSecretFiles({ ATTENDANT_JWT_SECRET_FILE: '/missing' }, readText)).toThrow(InvalidConfigError);
  });
});
