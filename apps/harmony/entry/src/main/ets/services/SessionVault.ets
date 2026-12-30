import { fileIo as fs } from '@kit.CoreFileKit';
import { asset } from '@kit.AssetStoreKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

export interface StoredSession {
  token: string;
  baseUrl: string;
}

/** Device-scoped encrypted storage. No token is written to Preferences or logs. */
export class SessionVault {
  private queue: Promise<void> = Promise.resolve();
  private alias: Uint8Array = new util.TextEncoder().encodeInto('yuqu.account.session.v1');

  private pendingDir: string = '';
  private reserveDir: string = '';

  configure(filesDir: string): void {
    this.pendingDir = filesDir + '/yuqu-logout-pending-v1';
    this.reserveDir = filesDir + '/yuqu-logout-reserve-v1';
  }

  // An empty sandbox directory records intent independently of Asset Store.
  // No account identifier, origin or credential is written to the file system.
  cleanupPending(): boolean {
    if (!this.pendingDir) return false;
    try {
      return fs.accessSync(this.pendingDir);
    } catch {
      // Unknown state is not permission to restore an account.
      throw new Error('无法检查本机退出状态');
    }
  }

  // Reserve an empty directory while storage is available. If a full disk
  // prevents creating a new marker at logout, try renaming this one instead.
  private reserveMarker(): void {
    if (!this.reserveDir) return;
    try {
      if (!fs.accessSync(this.reserveDir)) fs.mkdirSync(this.reserveDir);
    } catch {
      // This is only a spare. The pending marker is checked independently.
    }
  }

  load(): Promise<StoredSession | undefined> {
    const result: Promise<StoredSession | undefined> = this.queue.then(async () => {
      if (this.cleanupPending()) throw new Error('本机退出尚未完成');
      const query: asset.AssetMap = new Map();
      query.set(asset.Tag.ALIAS, this.alias);
      query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
      try {
        const items: asset.AssetMap[] = await asset.query(query);
        if (items.length === 0) return undefined;
        const bytes: Uint8Array = items[0].get(asset.Tag.SECRET) as Uint8Array;
        const data: string = util.TextDecoder.create('utf-8').decodeToString(bytes);
        if (data === 'signed-out') return undefined;
        const value: StoredSession = JSON.parse(data) as StoredSession;
        if (typeof value.token !== 'string' || value.token.length === 0 ||
          typeof value.baseUrl !== 'string' || value.baseUrl.length === 0) {
          throw new Error('安全存储中的登录信息无效，请重新登录');
        }
        this.reserveMarker();
        return value;
      } catch (error) {
        if ((error as BusinessError).code === asset.ErrorCode.NOT_FOUND) return undefined;
        throw error as Error;
      }
    });
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private async store(data: string): Promise<void> {
    const attributes: asset.AssetMap = new Map();
    attributes.set(asset.Tag.ALIAS, this.alias);
    attributes.set(asset.Tag.SECRET, new util.TextEncoder().encodeInto(data));
    attributes.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
    attributes.set(asset.Tag.AUTH_TYPE, asset.AuthType.NONE);
    attributes.set(asset.Tag.SYNC_TYPE, asset.SyncType.NEVER);
    attributes.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
    try {
      await asset.add(attributes);
    } catch {
      // Do not expose platform details or signal successful persistence.
      throw new Error('无法写入安全存储，请解锁设备后重试');
    }
  }

  save(session: StoredSession): Promise<void> {
    const result: Promise<void> = this.queue.then(async () => {
      if (this.cleanupPending()) throw new Error('本机退出尚未完成');
      this.reserveMarker();
      await this.store(JSON.stringify(session));
    });
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  clear(): Promise<void> {
    let marked: boolean = false;
    if (this.pendingDir) {
      try {
        if (!this.cleanupPending()) fs.mkdirSync(this.pendingDir);
        marked = true;
      } catch {
        try {
          fs.renameSync(this.reserveDir, this.pendingDir);
          marked = true;
        } catch {
          // Still try protected removal and, if necessary, invalidation.
        }
      }
    }
    // Serialize after a pending save so logout cannot be undone by a late asset.add.
    const result: Promise<void> = this.queue.then(async () => {
      const query: asset.AssetMap = new Map();
      query.set(asset.Tag.ALIAS, this.alias);
      try { await asset.remove(query); }
      catch (error) {
        if ((error as BusinessError).code !== asset.ErrorCode.NOT_FOUND) {
          // If both the marker and deletion failed, invalidate the old value
          // using the same protected alias. Never write a plaintext fallback.
          if (!marked) await this.store('signed-out');
          throw error as Error;
        }
      }
      if (this.cleanupPending()) fs.rmdirSync(this.pendingDir);
    });
    this.queue = result.then(() => {}, () => {});
    return result;
  }
}
