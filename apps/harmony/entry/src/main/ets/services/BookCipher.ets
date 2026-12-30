import { asset } from '@kit.AssetStoreKit';
import { cryptoFramework as crypto } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { BookError, BOOK_DIRECTORY_BYTES, directoryTooLarge } from './BookFile';

const RECORD_OVERHEAD: number = 12 + 16; // nonce and GCM tag

function encode(text: string): Uint8Array {
  return new util.TextEncoder().encodeInto(text);
}

function unavailable(): BookError {
  return new BookError('此设备暂不支持书籍安全存储，请检查系统版本。');
}

function keyFailure(): BookError {
  return new BookError('无法使用本机安全密钥，请解锁设备后重试。已下载的副本不会被替换。');
}

export async function bookScope(identity: string): Promise<string> {
  if (!identity) throw new BookError('请先登录。');
  if (canIUse('SystemCapability.Security.CryptoFramework.MessageDigest')) {
    try {
      const digest: crypto.Md = crypto.createMd('SHA256');
      await digest.update({ data: encode(identity) });
      const hash: Uint8Array = (await digest.digest()).data;
      let scope: string = 'yuqu.books.1.';
      for (let i: number = 0; i < 24; i++) scope += hash[i].toString(16).padStart(2, '0');
      return scope;
    } catch { throw keyFailure(); }
  }
  throw unavailable();
}

async function randomBytes(count: number): Promise<Uint8Array> {
  if (canIUse('SystemCapability.Security.CryptoFramework.Rand')) {
    try {
      const bytes: Uint8Array = (await crypto.createRandom().generateRandom(count)).data;
      if (bytes.length !== count) throw keyFailure();
      return bytes;
    } catch { throw keyFailure(); }
  }
  throw unavailable();
}

// Generate a key only for an empty store and an explicitly missing asset.
// Do not replace an inaccessible key or change its device-only policy.
async function secret(scope: string, create: boolean): Promise<Uint8Array> {
  if (canIUse('SystemCapability.Security.Asset')) {
    const query: asset.AssetMap = new Map();
    query.set(asset.Tag.ALIAS, encode(scope));
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    try {
      const items: asset.AssetMap[] = await asset.query(query);
      if (items.length > 0) {
        const bytes: Uint8Array = items[0].get(asset.Tag.SECRET) as Uint8Array;
        if (!bytes || bytes.length !== 32) throw keyFailure();
        return bytes;
      }
    } catch (error) {
      if ((error as BusinessError).code !== asset.ErrorCode.NOT_FOUND) throw keyFailure();
    }
    if (!create) throw keyFailure();
    const bytes: Uint8Array = await randomBytes(32);
    try {
      const entry: asset.AssetMap = new Map();
      entry.set(asset.Tag.ALIAS, encode(scope));
      entry.set(asset.Tag.SECRET, bytes);
      entry.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_UNLOCKED);
      entry.set(asset.Tag.AUTH_TYPE, asset.AuthType.NONE);
      entry.set(asset.Tag.SYNC_TYPE, asset.SyncType.NEVER);
      entry.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.THROW_ERROR);
      await asset.add(entry);
      return bytes;
    } catch {
      bytes.fill(0);
      throw keyFailure();
    }
  }
  throw unavailable();
}

export async function bookKey(scope: string, create: boolean): Promise<crypto.SymKey> {
  if (canIUse('SystemCapability.Security.CryptoFramework.Key.SymKey')) {
    const bytes: Uint8Array = await secret(scope, create);
    try {
      return await crypto.createSymKeyGenerator('AES256').convertKey({ data: bytes });
    } catch { throw keyFailure(); }
    finally { bytes.fill(0); }
  }
  throw unavailable();
}

async function readBytes(path: string, directory: boolean): Promise<Uint8Array> {
  try {
    const file: fs.File = await fs.open(path, fs.OpenMode.READ_ONLY);
    try {
      const size: number = (await fs.stat(file.fd)).size;
      if (directory && size > BOOK_DIRECTORY_BYTES + RECORD_OVERHEAD) throw directoryTooLarge();
      if (size <= RECORD_OVERHEAD || (!directory && size > 16 * 1024 * 1024)) throw new Error('Invalid block');
      const buffer: ArrayBuffer = new ArrayBuffer(size);
      if (await fs.read(file.fd, buffer) !== size) throw new Error('Short read');
      return new Uint8Array(buffer);
    } finally {
      await fs.close(file);
    }
  } catch (error) {
    if (error instanceof BookError) throw error;
    throw new BookError('本机副本读取失败，请重试或重新下载。');
  }
}

async function writeBytes(path: string, buffer: ArrayBuffer): Promise<void> {
  try {
    const file: fs.File = await fs.open(path, fs.OpenMode.WRITE_ONLY | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
    try {
      if (await fs.write(file.fd, buffer) !== buffer.byteLength) throw new Error('Short write');
      await fs.fsync(file.fd);
    } finally {
      await fs.close(file);
    }
  } catch { throw new BookError('无法写入加密副本，请检查本机剩余空间。'); }
}

// The record format is nonce (12), ciphertext, GCM tag (16). AAD binds
// records to their exact account, immutable book version and block number.
export class BookCipher {
  private key: crypto.SymKey;
  private prefix: string;

  constructor(key: crypto.SymKey, scope: string, id: string) {
    this.key = key;
    this.prefix = scope + '/' + id + '/';
  }

  clear(): void {
    if (canIUse('SystemCapability.Security.CryptoFramework.Key.SymKey')) this.key.clearMem();
  }

  private params(name: string, iv: Uint8Array, tag: Uint8Array): crypto.GcmParamsSpec {
    return { algName: 'GcmParamsSpec', iv: { data: iv }, aad: { data: encode(this.prefix + name) },
      authTag: { data: tag } };
  }

  async read(dir: string, name: string): Promise<string> {
    if (canIUse('SystemCapability.Security.CryptoFramework.Cipher')) {
      const data: Uint8Array = await readBytes(dir + '/' + name, name === 'index');
      try {
        const cipher: crypto.Cipher = crypto.createCipher('AES256|GCM|NoPadding');
        await cipher.init(crypto.CryptoMode.DECRYPT_MODE, this.key,
          this.params(name, data.slice(0, 12), data.slice(data.length - 16)));
        const plain: crypto.DataBlob = await cipher.update({ data: data.slice(12, data.length - 16) });
        try {
          // doFinal authenticates even if it returns no additional bytes.
          await cipher.doFinal(null);
          return util.TextDecoder.create('utf-8').decodeToString(plain.data);
        } finally {
          plain.data.fill(0);
        }
      } catch { throw new BookError('本机副本解密或校验失败，请重试或重新下载。'); }
    }
    throw unavailable();
  }

  private async seal(name: string, value: string): Promise<ArrayBuffer> {
    if (canIUse('SystemCapability.Security.CryptoFramework.Cipher')) {
      const nonce: Uint8Array = await randomBytes(12);
      const plain: Uint8Array = encode(value);
      if (name === 'index' && plain.byteLength > BOOK_DIRECTORY_BYTES) {
        plain.fill(0);
        throw directoryTooLarge();
      }
      try {
        const cipher: crypto.Cipher = crypto.createCipher('AES256|GCM|NoPadding');
        await cipher.init(crypto.CryptoMode.ENCRYPT_MODE, this.key, this.params(name, nonce, new Uint8Array(16)));
        const encrypted: crypto.DataBlob = await cipher.update({ data: plain });
        const tag: crypto.DataBlob = await cipher.doFinal(null);
        if (!tag || tag.data.length !== 16 || encrypted.data.length !== plain.length) throw keyFailure();
        const buffer: ArrayBuffer = new ArrayBuffer(RECORD_OVERHEAD + encrypted.data.length);
        const record: Uint8Array = new Uint8Array(buffer);
        record.set(nonce);
        record.set(encrypted.data, 12);
        record.set(tag.data, 12 + encrypted.data.length);
        return buffer;
      } catch { throw new BookError('本机加密失败，已停止下载。'); }
      finally { plain.fill(0); }
    }
    throw unavailable();
  }

  async write(dir: string, name: string, value: string): Promise<void> {
    await writeBytes(dir + '/' + name, await this.seal(name, value));
    if (await this.read(dir, name) !== value) throw new BookError('本机副本校验失败，已停止下载。');
  }
}
