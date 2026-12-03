import { asset } from '@kit.AssetStoreKit';
import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { huks } from '@kit.UniversalKeystoreKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOSecureStorage';
const ALIAS_PREFIX: string = 'ao.harmony.sec.v1.';
const FALLBACK_PREFS_NAME: string = 'ao_harmony_secure_fallback';
/**
 * P1-01: one durable source marker per credential. `asset` means AssetStore is
 * authoritative, `fallback` means the AssetStore write failed and the encrypted
 * preferences copy is the latest value, `deleted` is a durable tombstone so a
 * failed physical delete can never resurrect an old token after a restart.
 */
const META_PREFIX: string = 'ao.harmony.sec.meta.';
const META_ASSET: string = 'asset';
const META_FALLBACK: string = 'fallback';
const META_DELETED: string = 'deleted';

/** HUKS-resident, non-exportable AES-256-GCM key used only for the prefs fallback. */
const HUKS_KEY_ALIAS: string = 'ao.harmony.secure.prefs.v1';
const ENC_PREFIX: string = 'aoenc1:';
const GCM_NONCE_BYTES: number = 12;
const GCM_TAG_BYTES: number = 16;
const GCM_AAD: string = 'ao-harmony-secure-prefs-v1';

/**
 * Credential storage for AO device tokens (`aod_*`) and fallback passwords.
 *
 * Primary backend: HarmonyOS Asset Store Kit (@kit.AssetStoreKit), app-private
 * (non-persistent) assets. We deliberately do NOT set Tag.IS_PERSISTENT:
 * the SDK documents that it requires ohos.permission.STORE_PERSISTENT_DATA,
 * a privileged permission normal self-signed HAPs cannot obtain (error 201).
 *
 * Fallback backend: app-private Preferences (@kit.ArkData) whose value is
 * AES-256-GCM encrypted with a non-exportable HUKS key. A plaintext token is
 * never written to ordinary storage. If HUKS is unavailable the credential is
 * kept in memory for the current process only.
 *
 * Existing installs may still hold legacy plaintext values in the fallback
 * Preferences file. `get()` returns them once so pairing survives, then tries
 * to re-encrypt and overwrite in place; failures are logged, never thrown.
 */
export class SecureStorageBridge {
  private context: common.UIAbilityContext | null = null;
  private readonly encoder: util.TextEncoder = new util.TextEncoder();
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private readonly decoder: util.TextDecoder = util.TextDecoder.create('utf-8', { ignoreBOM: true });
  private readonly sessionFallback: Map<string, string> = new Map<string, string>();
  private readonly layerByAlias: Map<string, string> = new Map<string, string>();
  private keyAvailable: boolean = false;
  private assetStoreRuntimeAvailable: boolean | null = null;
  private huksRuntimeAvailable: boolean | null = null;

  setContext(context: common.UIAbilityContext): void {
    this.context = context;
  }

  /**
   * P0-12: reports real hardware-backed credential storage capability dynamically
   * based on SystemCapability availability and live runtime health of AssetStore
   * and HUKS, instead of returning a hardcoded true.
   */
  isHardwareSecureStoreAvailable(): boolean {
    const assetCapable: boolean =
      this.hasSystemCapability('SystemCapability.Security.Asset') &&
      this.assetStoreRuntimeAvailable !== false;
    const huksCapable: boolean =
      this.hasSystemCapability('SystemCapability.Security.Huks.Core') &&
      this.huksRuntimeAvailable !== false;
    return assetCapable || huksCapable;
  }

  private hasSystemCapability(syscap: string): boolean {
    try {
      return canIUse(syscap);
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<string | null> {
    const alias: string = `${ALIAS_PREFIX}${key}`;
    hilog.info(LOG_DOMAIN, LOG_TAG, 'get start');

    // A session value is always the most recent write (e.g. HUKS unavailable).
    const sessionValue: string | undefined = this.sessionFallback.get(alias);
    if (sessionValue !== undefined) {
      return sessionValue;
    }

    const layer: string = await this.readLayer(alias);
    if (layer === META_DELETED) {
      // The durable tombstone wins over any stale physical copy. Best-effort
      // cleanup keeps converging even when an earlier delete failed.
      await this.clearAsset(alias);
      await this.clearFallback(alias);
      return null;
    }
    if (layer === META_FALLBACK) {
      // Only the encrypted fallback is current. The AssetStore may still hold
      // the token from before a failed rotation, so it must not be read here.
      await this.clearAsset(alias);
      return await this.getFallback(alias);
    }
    if (layer === META_ASSET) {
      const assetValue: string | null = await this.getAsset(alias);
      // A missing/broken AssetStore value must not fall through to a stale
      // fallback copy: the marker says the asset write was authoritative.
      await this.clearFallback(alias);
      return assetValue;
    }

    // Legacy installs have no marker: preserve the historical read order.
    const legacyAsset: string | null = await this.getAsset(alias);
    if (legacyAsset !== null) {
      await this.clearFallback(alias);
      return legacyAsset;
    }
    return await this.getFallback(alias);
  }

  async set(key: string, value: string): Promise<void> {
    const alias: string = `${ALIAS_PREFIX}${key}`;
    hilog.info(LOG_DOMAIN, LOG_TAG, 'set start');
    let assetWritten: boolean = false;
    try {
      const attr: asset.AssetMap = new Map();
      attr.set(asset.Tag.ALIAS, this.stringToBytes(alias));
      attr.set(asset.Tag.SECRET, this.stringToBytes(value));
      attr.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
      attr.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
      // Do NOT set IS_PERSISTENT: it needs the privileged STORE_PERSISTENT_DATA permission.
      await asset.add(attr);
      assetWritten = true;
      this.assetStoreRuntimeAvailable = true;
      hilog.info(LOG_DOMAIN, LOG_TAG, 'AssetStore set succeeded');
    } catch (err) {
      this.assetStoreRuntimeAvailable = false;
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'AssetStore set unavailable (code=%{public}d), using encrypted preferences fallback: %{public}s',
        bizErr?.code ?? 0,
        bizErr?.message || String(err)
      );
    }

    // P1-01 / REG-P1-03: keep post-write metadata/cleanup verification OUTSIDE
    // the asset.add try/catch so a Preferences error surfaces directly to the
    // caller instead of being misclassified as AssetStore failure and wiping
    // the freshly stored primary credential via clearAsset().
    if (assetWritten) {
      const fallbackCleared: boolean = await this.clearFallback(alias);
      const marked: boolean = await this.writeLayer(alias, META_ASSET);
      if (!fallbackCleared && !marked) {
        throw new Error('凭据写入完成，但无法清理旧回退副本或写入来源标记，请重试。');
      }
      return;
    }

    // Mark the fallback as authoritative BEFORE persisting the value so a
    // concurrent/next-process reader can never pick the older AssetStore copy.
    const marked: boolean = await this.writeLayer(alias, META_FALLBACK);
    if (!marked) {
      // Without a durable marker a restart could resurrect the old asset
      // value; invalidate that copy or fail the rotation loudly.
      const cleared: boolean = await this.clearAsset(alias);
      if (!cleared) {
        throw new Error('凭据轮换失败：无法写入来源标记且无法清除旧凭据，请重试。');
      }
    }
    await this.setFallback(alias, value);
  }

  async remove(key: string): Promise<void> {
    const alias: string = `${ALIAS_PREFIX}${key}`;
    hilog.info(LOG_DOMAIN, LOG_TAG, 'remove start');
    this.sessionFallback.delete(alias);
    // Persist the tombstone first so even a failed physical delete cannot
    // resurrect the value through a later get().
    const tombstoned: boolean = await this.writeLayer(alias, META_DELETED);
    const assetCleared: boolean = await this.clearAsset(alias);
    const fallbackCleared: boolean = await this.clearFallback(alias);
    if (!assetCleared || !fallbackCleared) {
      // Surface a retryable failure: the upper layer must not report that a
      // token was removed while an old copy may still be readable.
      throw new Error('凭据删除未完成：仍有旧副本未能清除，请重试。');
    }
    if (!tombstoned) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Delete tombstone was not persisted; both stores verified empty');
    }
  }

  private async getAsset(alias: string): Promise<string | null> {
    try {
      const query: asset.AssetMap = new Map();
      query.set(asset.Tag.ALIAS, this.stringToBytes(alias));
      query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
      const results: Array<asset.AssetMap> = await asset.query(query);
      this.assetStoreRuntimeAvailable = true;
      if (results.length === 0) {
        hilog.info(LOG_DOMAIN, LOG_TAG, 'AssetStore get miss');
        return null;
      }
      const secret: asset.Value | undefined = results[0].get(asset.Tag.SECRET);
      if (!(secret instanceof Uint8Array)) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'AssetStore entry has no readable secret');
        return null;
      }
      const value: string = this.decoder.decodeToString(secret);
      return value.length > 0 ? value : null;
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      if (bizErr?.code === asset.ErrorCode.NOT_FOUND) {
        this.assetStoreRuntimeAvailable = true;
        hilog.info(LOG_DOMAIN, LOG_TAG, 'AssetStore get miss (NOT_FOUND)');
        return null;
      }
      this.assetStoreRuntimeAvailable = false;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'AssetStore get unavailable (code=%{public}d): %{public}s',
        bizErr?.code ?? 0,
        bizErr?.message || String(err)
      );
      return null;
    }
  }

  /** Removes the asset and verifies by query that no copy remains. */
  private async clearAsset(alias: string): Promise<boolean> {
    try {
      const removeQuery: asset.AssetMap = new Map();
      removeQuery.set(asset.Tag.ALIAS, this.stringToBytes(alias));
      await asset.remove(removeQuery);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      if (bizErr?.code !== asset.ErrorCode.NOT_FOUND) {
        hilog.warn(
          LOG_DOMAIN,
          LOG_TAG,
          'AssetStore remove failed (code=%{public}d): %{public}s',
          bizErr?.code ?? 0,
          bizErr?.message || String(err)
        );
      }
    }
    try {
      const verifyQuery: asset.AssetMap = new Map();
      verifyQuery.set(asset.Tag.ALIAS, this.stringToBytes(alias));
      const remaining: Array<asset.AssetMap> = await asset.query(verifyQuery);
      return remaining.length === 0;
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      // @kit.AssetStoreKit throws 24000002 (NOT_FOUND) instead of returning []
      // when no matching entry exists; that proves the asset is gone.
      if (bizErr?.code === asset.ErrorCode.NOT_FOUND) {
        return true;
      }
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'AssetStore delete verification failed (code=%{public}d): %{public}s',
        bizErr?.code ?? 0,
        bizErr?.message || String(err)
      );
      return false;
    }
  }

  private async readLayer(alias: string): Promise<string> {
    const cached: string | undefined = this.layerByAlias.get(alias);
    if (cached !== undefined) {
      return cached;
    }
    if (!this.context) {
      return '';
    }
    try {
      const store: preferences.Preferences = await preferences.getPreferences(this.context, FALLBACK_PREFS_NAME);
      const raw: preferences.ValueType = await store.get(`${META_PREFIX}${alias}`, '');
      if (typeof raw === 'string' && raw.length > 0) {
        this.layerByAlias.set(alias, raw);
        return raw;
      }
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Credential source marker read failed: %{public}s',
        bizErr?.message || String(err));
    }
    return '';
  }

  private async writeLayer(alias: string, layer: string): Promise<boolean> {
    this.layerByAlias.set(alias, layer);
    if (!this.context) {
      return false;
    }
    try {
      const store: preferences.Preferences = await preferences.getPreferences(this.context, FALLBACK_PREFS_NAME);
      await store.put(`${META_PREFIX}${alias}`, layer);
      await store.flush();
      return true;
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Credential source marker write failed: %{public}s',
        bizErr?.message || String(err));
      return false;
    }
  }

  private stringToBytes(input: string): Uint8Array {
    return this.encoder.encodeInto(input);
  }

  private buildKeyProperties(): Array<huks.HuksParam> {
    return [
      {
        tag: huks.HuksTag.HUKS_TAG_ALGORITHM,
        value: huks.HuksKeyAlg.HUKS_ALG_AES
      },
      {
        tag: huks.HuksTag.HUKS_TAG_KEY_SIZE,
        value: huks.HuksKeySize.HUKS_AES_KEY_SIZE_256
      },
      {
        tag: huks.HuksTag.HUKS_TAG_PURPOSE,
        value: huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_ENCRYPT | huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_DECRYPT
      },
      {
        tag: huks.HuksTag.HUKS_TAG_PADDING,
        value: huks.HuksKeyPadding.HUKS_PADDING_NONE
      },
      {
        tag: huks.HuksTag.HUKS_TAG_BLOCK_MODE,
        value: huks.HuksCipherMode.HUKS_MODE_GCM
      }
    ];
  }

  private buildOperationProperties(
    purpose: huks.HuksKeyPurpose,
    nonce: Uint8Array,
    aeTag?: Uint8Array
  ): Array<huks.HuksParam> {
    const props: Array<huks.HuksParam> = [
      {
        tag: huks.HuksTag.HUKS_TAG_ALGORITHM,
        value: huks.HuksKeyAlg.HUKS_ALG_AES
      },
      {
        tag: huks.HuksTag.HUKS_TAG_KEY_SIZE,
        value: huks.HuksKeySize.HUKS_AES_KEY_SIZE_256
      },
      {
        tag: huks.HuksTag.HUKS_TAG_PURPOSE,
        value: purpose
      },
      {
        tag: huks.HuksTag.HUKS_TAG_PADDING,
        value: huks.HuksKeyPadding.HUKS_PADDING_NONE
      },
      {
        tag: huks.HuksTag.HUKS_TAG_BLOCK_MODE,
        value: huks.HuksCipherMode.HUKS_MODE_GCM
      },
      {
        tag: huks.HuksTag.HUKS_TAG_NONCE,
        value: nonce
      },
      {
        tag: huks.HuksTag.HUKS_TAG_ASSOCIATED_DATA,
        value: this.stringToBytes(GCM_AAD)
      }
    ];
    if (aeTag) {
      props.push({
        tag: huks.HuksTag.HUKS_TAG_AE_TAG,
        value: aeTag
      });
    }
    return props;
  }

  private async abortHuksSessionSafe(handle: number): Promise<void> {
    try {
      const emptyOptions: huks.HuksOptions = { properties: [] };
      await huks.abortSession(handle, emptyOptions);
    } catch {
      // Ignore cleanup errors on an already closed/aborted HUKS session
    }
  }

  private async ensureHuksKey(): Promise<void> {
    if (this.keyAvailable) {
      return;
    }
    let exists: boolean = false;
    try {
      const emptyOptions: huks.HuksOptions = { properties: [] };
      exists = await huks.isKeyItemExist(HUKS_KEY_ALIAS, emptyOptions);
    } catch {
      exists = false;
    }
    if (!exists) {
      try {
        const options: huks.HuksOptions = { properties: this.buildKeyProperties() };
        await huks.generateKeyItem(HUKS_KEY_ALIAS, options);
      } catch (err) {
        // A concurrent caller may have created the key between the check and
        // the generate call; only rethrow if the key still does not exist.
        let nowExists: boolean = false;
        try {
          nowExists = await huks.isKeyItemExist(HUKS_KEY_ALIAS, { properties: [] });
        } catch {
          nowExists = false;
        }
        if (!nowExists) {
          this.huksRuntimeAvailable = false;
          throw err as Error;
        }
      }
    }
    this.keyAvailable = true;
    this.huksRuntimeAvailable = true;
  }

  private async encryptForFallback(plain: string): Promise<string> {
    await this.ensureHuksKey();
    const nonce: Uint8Array = cryptoFramework.createRandom().generateRandomSync(GCM_NONCE_BYTES).data;
    const properties: Array<huks.HuksParam> = this.buildOperationProperties(
      huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_ENCRYPT,
      nonce
    );
    const initOptions: huks.HuksOptions = { properties };
    const finishOptions: huks.HuksOptions = {
      properties,
      inData: this.stringToBytes(plain)
    };
    const handle: huks.HuksSessionHandle = await huks.initSession(HUKS_KEY_ALIAS, initOptions);
    let result: huks.HuksReturnResult;
    try {
      result = await huks.finishSession(handle.handle, finishOptions);
    } catch (err) {
      await this.abortHuksSessionSafe(handle.handle);
      this.huksRuntimeAvailable = false;
      throw err as Error;
    }
    const cipher: Uint8Array | undefined = result.outData;
    if (!cipher || cipher.length <= GCM_TAG_BYTES) {
      throw new Error('HUKS returned an empty or truncated ciphertext');
    }
    this.huksRuntimeAvailable = true;
    return `${ENC_PREFIX}${this.base64Helper.encodeToStringSync(nonce)}:${this.base64Helper.encodeToStringSync(cipher)}`;
  }

  private async decryptFromFallback(serialized: string): Promise<string | null> {
    if (!serialized.startsWith(ENC_PREFIX)) {
      return null;
    }
    const body: string = serialized.substring(ENC_PREFIX.length);
    const separator: number = body.indexOf(':');
    if (separator <= 0 || separator >= body.length - 1) {
      return null;
    }
    const nonce: Uint8Array = this.base64Helper.decodeSync(body.substring(0, separator));
    const cipherWithTag: Uint8Array = this.base64Helper.decodeSync(body.substring(separator + 1));
    // P0-12 / REG-P1-02: HUKS AES-256-GCM encryption appends a 16-byte AE_TAG
    // to outData; decryption must validate length > 16, split the trailing tag
    // into HUKS_TAG_AE_TAG, and pass only the pure ciphertext in inData.
    if (nonce.length !== GCM_NONCE_BYTES || cipherWithTag.length <= GCM_TAG_BYTES) {
      return null;
    }
    const cipherBody: Uint8Array = cipherWithTag.slice(0, cipherWithTag.length - GCM_TAG_BYTES);
    const aeTag: Uint8Array = cipherWithTag.slice(cipherWithTag.length - GCM_TAG_BYTES);
    await this.ensureHuksKey();
    const properties: Array<huks.HuksParam> = this.buildOperationProperties(
      huks.HuksKeyPurpose.HUKS_KEY_PURPOSE_DECRYPT,
      nonce,
      aeTag
    );
    const initOptions: huks.HuksOptions = { properties };
    const finishOptions: huks.HuksOptions = {
      properties,
      inData: cipherBody
    };
    const handle: huks.HuksSessionHandle = await huks.initSession(HUKS_KEY_ALIAS, initOptions);
    let result: huks.HuksReturnResult;
    try {
      result = await huks.finishSession(handle.handle, finishOptions);
    } catch (err) {
      await this.abortHuksSessionSafe(handle.handle);
      throw err as Error;
    }
    const plain: Uint8Array | undefined = result.outData;
    if (!plain || plain.length === 0) {
      return null;
    }
    return this.decoder.decodeToString(plain);
  }

  private async getFallback(alias: string): Promise<string | null> {
    if (!this.context) {
      return this.sessionFallback.get(alias) ?? null;
    }
    try {
      const store: preferences.Preferences = await preferences.getPreferences(this.context, FALLBACK_PREFS_NAME);
      const exists: boolean = await store.has(alias);
      if (!exists) {
        return this.sessionFallback.get(alias) ?? null;
      }
      const raw: preferences.ValueType = await store.get(alias, '');
      if (typeof raw !== 'string' || raw.length === 0) {
        return this.sessionFallback.get(alias) ?? null;
      }

      if (raw.startsWith(ENC_PREFIX)) {
        try {
          const decrypted: string | null = await this.decryptFromFallback(raw);
          if (decrypted !== null && decrypted.length > 0) {
            return decrypted;
          }
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'Encrypted fallback could not be decrypted');
        } catch (err) {
          const bizErr: BusinessError = err as BusinessError;
          hilog.warn(
            LOG_DOMAIN,
            LOG_TAG,
            'HUKS decrypt unavailable; not exposing ciphertext: %{public}s',
            bizErr?.message || String(err)
          );
        }
        return this.sessionFallback.get(alias) ?? null;
      }

      // Legacy plaintext written by older builds. Return it once so the
      // existing pairing keeps working, then migrate in place.
      const legacy: string = raw.startsWith('plain:') ? raw.substring(6) : raw;
      try {
        const encrypted: string = await this.encryptForFallback(legacy);
        await store.put(alias, encrypted);
        await store.flush();
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Legacy plaintext credential migrated to HUKS envelope');
      } catch (err) {
        const bizErr: BusinessError = err as BusinessError;
        // Keep the value available in memory only; do not fail the read.
        this.sessionFallback.set(alias, legacy);
        hilog.warn(
          LOG_DOMAIN,
          LOG_TAG,
          'Legacy credential migration deferred (kept in session memory): %{public}s',
          bizErr?.message || String(err)
        );
      }
      return legacy;
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Preferences fallback read failed: %{public}s',
        bizErr?.message || String(err)
      );
      return this.sessionFallback.get(alias) ?? null;
    }
  }

  private async setFallback(alias: string, value: string): Promise<void> {
    // The session copy is always authoritative for this process.
    this.sessionFallback.set(alias, value);
    if (!this.context) {
      return;
    }
    try {
      const encrypted: string = await this.encryptForFallback(value);
      const store: preferences.Preferences = await preferences.getPreferences(this.context, FALLBACK_PREFS_NAME);
      await store.put(alias, encrypted);
      await store.flush();
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Credential stored in HUKS-encrypted preferences fallback');
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      // No reliable persistent key: keep the credential for this session only
      // and make sure no plaintext value is left behind in Preferences.
      try {
        const store: preferences.Preferences = await preferences.getPreferences(this.context, FALLBACK_PREFS_NAME);
        await store.delete(alias);
        await store.flush();
      } catch {
        // Best effort cleanup only.
      }
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'HUKS fallback unavailable; credential kept in memory only (no plaintext persisted): %{public}s',
        bizErr?.message || String(err)
      );
    }
  }

  /** Removes the fallback copy and verifies that it is really gone. */
  private async clearFallback(alias: string): Promise<boolean> {
    this.sessionFallback.delete(alias);
    if (!this.context) {
      // No persistent fallback store exists in this process.
      return true;
    }
    try {
      const store: preferences.Preferences = await preferences.getPreferences(this.context, FALLBACK_PREFS_NAME);
      await store.delete(alias);
      await store.flush();
      const stillThere: boolean = await store.has(alias);
      return !stillThere;
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'Preferences fallback cleanup failed: %{public}s',
        bizErr?.message || String(err)
      );
      return false;
    }
  }
}
