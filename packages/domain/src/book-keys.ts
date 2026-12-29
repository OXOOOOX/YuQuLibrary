import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { AppError } from './errors.ts';

const unavailable = () => new AppError(503, 'BOOK_KEY_UNAVAILABLE', '书籍密钥不可用或数据校验失败，请联系管理员。');

// The first version is active. Keep old versions for reads and duplicate detection.
// Only server configuration holds the master keys. Never include them in SQL.
export function bookKeys(user: string) {
  const entries = (process.env.YUQU_BOOK_KEYS ?? '').split(',');
  if (entries.length > 8) throw unavailable();
  const versions = new Map<string, { data: Buffer; digest: Buffer }>();
  for (const entry of entries) {
    const parts = /^([a-zA-Z0-9_-]{1,32}):([a-zA-Z0-9_-]{43})$/u.exec(entry);
    if (!parts || versions.has(parts[1]) || parts[2] === process.env.YUQU_AUTH_SECRET) throw unavailable();
    const key = Buffer.from(parts[2], 'base64url');
    if (key.length !== 32 || key.toString('base64url') !== parts[2]) throw unavailable();
    const derive = (use: string) => Buffer.from(hkdfSync('sha256', key, user, 'yuqu-books/v1/' + parts[1] + '/' + use, 32));
    versions.set(parts[1], { data: derive('data'), digest: derive('digest') });
  }
  const active = entries[0].split(':')[0];
  function aad(version: string, id: string, field: string) {
    return Buffer.from(JSON.stringify(['yuqu-books/v1', version, user, id, field]));
  }
  return {
    hashes(hash: string) {
      return Array.from(versions, ([version, keys]) =>
        version + '.' + createHmac('sha256', keys.digest).update(hash).digest('base64url'));
    },
    seal(id: string, field: string, value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', versions.get(active)!.data, iv);
      cipher.setAAD(aad(active, id, field));
      const data = Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
      return active + '.' + data.toString('base64url');
    },
    open(id: string, field: string, value: string) {
      try {
        const [version, encoded, extra] = value.split('.');
        const key = versions.get(version);
        if (!key || !encoded || extra !== undefined) throw unavailable();
        const data = Buffer.from(encoded, 'base64url');
        if (data.length < 28 || data.toString('base64url') !== encoded) throw unavailable();
        const cipher = createDecipheriv('aes-256-gcm', key.data, data.subarray(0, 12), { authTagLength: 16 });
        cipher.setAAD(aad(version, id, field));
        cipher.setAuthTag(data.subarray(-16));
        return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8');
      } catch { throw unavailable(); }
    }
  };
}
export type BookKeys = ReturnType<typeof bookKeys>;
