import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { vibrator } from '@kit.SensorServiceKit';
import { speechRecognizer } from '@kit.CoreSpeechKit';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { notificationManager } from '@kit.NotificationKit';
import { abilityAccessCtrl, common, Permissions, Want, wantAgent, WantAgent } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { SecurityGuard } from './SecurityGuard';

const LOG_DOMAIN: number = 0x00A0;
const LOG_TAG: string = 'AOMediaDevice';
/**
 * P1-05: a single picker call now has a hard total budget. Four 25 MiB
 * documents used to become ~140 MiB of Base64 in one bridge envelope; the
 * native side refuses anything that could exceed the IPC/script threshold and
 * reports the skipped items instead.
 */
const MAX_SINGLE_DOCUMENT_BYTES: number = 8 * 1024 * 1024;
const MAX_SINGLE_IMAGE_BYTES: number = 25 * 1024 * 1024;
const MAX_TOTAL_PICKED_BYTES: number = 16 * 1024 * 1024;
const FILE_IO_CHUNK_BYTES: number = 1024 * 1024;

export interface PickImagesOptions {
  maxCount?: number;
  maxDimension?: number;
}

export interface PickDocumentsOptions {
  maxCount?: number;
  accept?: string[];
}

export interface PickedFilePayload {
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  warning?: string;
}

export interface SaveOrShareFileInput {
  filename: string;
  mimeType: string;
  dataBase64: string;
}

export interface LocalNotificationInput {
  id: string;
  title: string;
  body: string;
  route?: string;
  hostId?: string;
}

export interface VoiceCallbacks {
  onPartial: (voiceId: string, text: string) => void;
  onFinal: (voiceId: string, text: string) => void;
  onError: (voiceId: string, code: string, message: string) => void;
  onEnd: (voiceId: string) => void;
}

interface ActiveVoiceSession {
  engine: speechRecognizer.SpeechRecognitionEngine;
  sessionId: string;
  stopped: boolean;
}

export class MediaDeviceBridge {
  private context: common.UIAbilityContext | null = null;
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private readonly voiceSessions: Map<string, ActiveVoiceSession> = new Map<string, ActiveVoiceSession>();
  private readonly voiceGenerations: Map<string, number> = new Map<string, number>();
  private disposeGeneration: number = 0;
  private disposed: boolean = false;

  setContext(context: common.UIAbilityContext): void {
    this.context = context;
    this.disposed = false;
    // Invalidate any engine creation that was in flight when the previous
    // ability was torn down.
    this.disposeGeneration += 1;
  }

  async pickImages(options?: PickImagesOptions): Promise<PickedFilePayload[]> {
    const selectOpts: photoAccessHelper.PhotoSelectOptions = new photoAccessHelper.PhotoSelectOptions();
    selectOpts.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
    selectOpts.maxSelectNumber = (options?.maxCount && options.maxCount > 0) ? options.maxCount : 1;

    const photoPicker: photoAccessHelper.PhotoViewPicker = new photoAccessHelper.PhotoViewPicker();
    let result: photoAccessHelper.PhotoSelectResult;
    try {
      result = await photoPicker.select(selectOpts);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      throw new Error(`Photo picker failed: ${bizErr?.message || String(err)}`);
    }
    const uris: Array<string> = result?.photoUris ?? [];
    const files: PickedFilePayload[] = [];
    const maxDimension: number = options?.maxDimension ?? 0;
    let failedCount: number = 0;
    let budgetSkipped: number = 0;
    let totalBytes: number = 0;

    for (let i = 0; i < uris.length; i++) {
      const uri: string = uris[i];
      const filePayload: PickedFilePayload | null = await this.readImageUri(uri, maxDimension);
      if (!filePayload) {
        failedCount += 1;
        continue;
      }
      if (totalBytes + filePayload.size > MAX_TOTAL_PICKED_BYTES) {
        budgetSkipped += 1;
        continue;
      }
      totalBytes += filePayload.size;
      files.push(filePayload);
    }
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Photo picker selected=%{public}d read=%{public}d failed=%{public}d budgetSkipped=%{public}d',
      uris.length, files.length, failedCount, budgetSkipped);
    if (uris.length > 0 && files.length === 0) {
      throw new Error(`已选择 ${uris.length} 张图片，但读取失败或超出单次总容量预算，请重试或减少数量。`);
    }
    if (failedCount > 0 || budgetSkipped > 0) {
      const parts: string[] = [];
      if (failedCount > 0) parts.push(`${failedCount} 张读取失败`);
      if (budgetSkipped > 0) parts.push(`${budgetSkipped} 张超出单次总容量预算`);
      files[0].warning = `${parts.join('，')}，已附上其余 ${files.length} 张。`;
    }
    return files;
  }

  async pickDocuments(options?: PickDocumentsOptions): Promise<PickedFilePayload[]> {
    if (!this.context) {
      throw new Error('UIAbilityContext unavailable for pickDocuments');
    }
    const docOpts: picker.DocumentSelectOptions = new picker.DocumentSelectOptions();
    docOpts.maxSelectNumber = (options?.maxCount && options.maxCount > 0) ? options.maxCount : 1;
    if (options?.accept && options.accept.length > 0) {
      docOpts.fileSuffixFilters = this.normalizeSuffixFilters(options.accept);
    }

    const docPicker: picker.DocumentViewPicker = new picker.DocumentViewPicker(this.context);
    let uris: Array<string> = [];
    try {
      uris = await docPicker.select(docOpts);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      throw new Error(`Document picker failed: ${bizErr?.message || String(err)}`);
    }
    const files: PickedFilePayload[] = [];
    let failedCount: number = 0;
    let budgetSkipped: number = 0;
    let totalBytes: number = 0;

    for (let i = 0; i < uris.length; i++) {
      const filePayload: PickedFilePayload | null = this.readUriToPickedFile(uris[i], MAX_SINGLE_DOCUMENT_BYTES);
      if (!filePayload) {
        failedCount += 1;
        continue;
      }
      if (totalBytes + filePayload.size > MAX_TOTAL_PICKED_BYTES) {
        budgetSkipped += 1;
        continue;
      }
      totalBytes += filePayload.size;
      files.push(filePayload);
    }
    hilog.info(LOG_DOMAIN, LOG_TAG, 'Document picker selected=%{public}d read=%{public}d failed=%{public}d budgetSkipped=%{public}d',
      uris.length, files.length, failedCount, budgetSkipped);
    if (uris.length > 0 && files.length === 0) {
      throw new Error(`已选择 ${uris.length} 个文件，但读取失败或超出单次总容量预算，请重试或减少数量。`);
    }
    if (failedCount > 0 || budgetSkipped > 0) {
      const parts: string[] = [];
      if (failedCount > 0) parts.push(`${failedCount} 个读取失败或超过单文件上限`);
      if (budgetSkipped > 0) parts.push(`${budgetSkipped} 个超出单次总容量预算`);
      files[0].warning = `${parts.join('，')}，已附上其余 ${files.length} 个。`;
    }
    return files;
  }

  async saveOrShareFile(input: SaveOrShareFileInput): Promise<void> {
    if (!this.context) {
      throw new Error('UIAbilityContext unavailable for saveOrShareFile');
    }
    const saveOpts: picker.DocumentSaveOptions = new picker.DocumentSaveOptions();
    saveOpts.newFileNames = [input.filename || 'artifact.bin'];

    const docPicker: picker.DocumentViewPicker = new picker.DocumentViewPicker(this.context);
    const uris: Array<string> = await docPicker.save(saveOpts);
    if (!uris || uris.length === 0) {
      return;
    }

    const bytes: Uint8Array = this.base64Helper.decodeSync(input.dataBase64);
    const buffer: ArrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    let file: fileIo.File | null = null;
    try {
      file = fileIo.openSync(
        uris[0],
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC
      );
      // P1-06: a provider may accept a short write. Advance by the returned
      // byte count until every byte is on disk; never report a truncated file
      // as a successful save.
      let written: number = 0;
      while (written < buffer.byteLength) {
        const want: number = Math.min(FILE_IO_CHUNK_BYTES, buffer.byteLength - written);
        const chunk: ArrayBuffer = buffer.slice(written, written + want);
        const wrote: number = fileIo.writeSync(file.fd, chunk, { length: want });
        if (wrote <= 0) {
          throw new Error(`write returned ${wrote} bytes at offset ${written}`);
        }
        written += Math.min(wrote, want);
      }
      if (written !== buffer.byteLength) {
        throw new Error(`incomplete write: ${written}/${buffer.byteLength} bytes`);
      }
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      throw new Error(`Save file failed: ${bizErr?.message || String(err)}`);
    } finally {
      if (file) {
        try {
          fileIo.closeSync(file);
        } catch {
          // ignore close errors
        }
      }
    }
  }

  hapticsImpact(style: string): void {
    const duration: number = style === 'heavy' ? 28 : style === 'medium' ? 16 : 8;
    this.vibrateDuration(duration);
  }

  hapticsNotification(type: string): void {
    const duration: number = type === 'error' ? 40 : type === 'warning' ? 24 : 14;
    this.vibrateDuration(duration);
  }

  async startVoice(voiceId: string, lang: string | undefined, callbacks: VoiceCallbacks): Promise<void> {
    if (!this.context) {
      callbacks.onError(voiceId, 'unsupported', '语音引擎上下文未就绪');
      callbacks.onEnd(voiceId);
      return;
    }

    // P1-07 / REG-P1-04: capture ability lifetime, stop any prior voice session,
    // and allocate per-voice generation BEFORE awaiting microphone permission so
    // stopVoice(voiceId) during the permission dialog or createEngine() cancels
    // startup reliably.
    const disposeGenerationAtStart: number = this.disposeGeneration;
    if (this.disposed) {
      return;
    }

    this.stopVoice(voiceId);
    const nextGeneration: number = (this.voiceGenerations.get(voiceId) ?? 0) + 1;
    this.voiceGenerations.set(voiceId, nextGeneration);

    const granted: boolean = await this.ensureMicrophonePermission(this.context);
    if (
      this.disposed ||
      this.disposeGeneration !== disposeGenerationAtStart ||
      this.voiceGenerations.get(voiceId) !== nextGeneration
    ) {
      return;
    }
    if (!granted) {
      callbacks.onError(voiceId, 'permission_denied', '未授予麦克风权限，无法使用语音输入');
      callbacks.onEnd(voiceId);
      return;
    }

    const locale: string = lang && lang.trim().length > 0 ? lang.trim() : 'zh-CN';
    const extraParams: Record<string, Object> = {
      'locate': 'CN',
      'recognizerMode': 'short'
    };
    const initParams: speechRecognizer.CreateEngineParams = {
      language: locale,
      online: 1,
      extraParams
    };

    let engineRef: speechRecognizer.SpeechRecognitionEngine | null = null;
    try {
      engineRef = await speechRecognizer.createEngine(initParams);
      if (
        this.disposed ||
        this.disposeGeneration !== disposeGenerationAtStart ||
        this.voiceGenerations.get(voiceId) !== nextGeneration
      ) {
        this.shutdownEngine(engineRef);
        return;
      }
      const engine: speechRecognizer.SpeechRecognitionEngine = engineRef;
      const session: ActiveVoiceSession = {
        engine,
        sessionId: voiceId,
        stopped: false
      };
      this.voiceSessions.set(voiceId, session);

      const listener: speechRecognizer.RecognitionListener = {
        onStart: (_sessionId: string, _eventMessage: string) => {},
        onEvent: (_sessionId: string, _eventCode: number, _eventMessage: string) => {},
        onResult: (_sessionId: string, result: speechRecognizer.SpeechRecognitionResult) => {
          if (session.stopped) {
            return;
          }
          const text: string = result?.result ?? '';
          if (text.length === 0) {
            return;
          }
          if (result.isFinal) {
            callbacks.onFinal(voiceId, text);
          } else {
            callbacks.onPartial(voiceId, text);
          }
        },
        onComplete: (_sessionId: string, _eventMessage: string) => {
          if (!session.stopped) {
            this.cleanupVoiceSession(voiceId, session);
            callbacks.onEnd(voiceId);
          }
        },
        onError: (_sessionId: string, errorCode: number, errorMessage: string) => {
          if (!session.stopped) {
            this.cleanupVoiceSession(voiceId, session);
            callbacks.onError(voiceId, String(errorCode), errorMessage || '语音识别出错');
            callbacks.onEnd(voiceId);
          }
        }
      };

      try {
        engine.setListener(listener);

        const audioInfo: speechRecognizer.AudioInfo = {
          audioType: 'pcm',
          sampleRate: 16000,
          soundChannel: 1,
          sampleBit: 16
        };
        const startExtra: Record<string, Object> = {
          'recognitionMode': 0,
          'vadBegin': 2000,
          'vadEnd': 3000,
          'maxAudioDuration': 60000
        };
        const startParams: speechRecognizer.StartParams = {
          sessionId: voiceId,
          audioInfo,
          extraParams: startExtra
        };
        engine.startListening(startParams);
      } catch (startErr) {
        // setListener/startListening failures must not leave the engine in the
        // map: concentrate cleanup on the failure path as well.
        this.cleanupVoiceSession(voiceId, session);
        const startBizErr: BusinessError = startErr as BusinessError;
        callbacks.onError(
          voiceId,
          String(startBizErr?.code ?? 'speech_error'),
          startBizErr?.message || String(startErr)
        );
        callbacks.onEnd(voiceId);
      }
    } catch (err) {
      if (engineRef) {
        this.shutdownEngine(engineRef);
      }
      if (
        this.disposed ||
        this.disposeGeneration !== disposeGenerationAtStart ||
        this.voiceGenerations.get(voiceId) !== nextGeneration
      ) {
        return;
      }
      const bizErr: BusinessError = err as BusinessError;
      callbacks.onError(voiceId, String(bizErr?.code ?? 'speech_error'), bizErr?.message || String(err));
      callbacks.onEnd(voiceId);
    }
  }

  stopVoice(voiceId: string): void {
    // REG-P1-04: unconditionally bump per-voice generation BEFORE inspecting
    // voiceSessions so a stop requested while permission or createEngine is in
    // flight still invalidates that startVoice() invocation.
    const nextGeneration: number = (this.voiceGenerations.get(voiceId) ?? 0) + 1;
    this.voiceGenerations.set(voiceId, nextGeneration);
    const session: ActiveVoiceSession | undefined = this.voiceSessions.get(voiceId);
    if (!session) {
      return;
    }
    this.cleanupVoiceSession(voiceId, session);
  }

  async readClipboard(): Promise<string> {
    try {
      const systemBoard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      const data: pasteboard.PasteData = await systemBoard.getData();
      const primaryText: string = data.getPrimaryText();
      return primaryText ?? '';
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Clipboard read failed: %{public}s', bizErr?.message || String(err));
      return '';
    }
  }

  async writeClipboard(text: string): Promise<void> {
    try {
      const systemBoard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      await systemBoard.setData(data);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      throw new Error(`Clipboard write failed: ${bizErr?.message || String(err)}`);
    }
  }

  async openExternalUrl(rawUrl: string): Promise<void> {
    const safeUrl: string = SecurityGuard.assertSafeExternalUrl(rawUrl);
    if (!this.context) {
      throw new Error('UIAbilityContext unavailable for openExternalUrl');
    }
    const want: Want = {
      action: 'ohos.want.action.viewData',
      entities: ['entity.system.browsable'],
      uri: safeUrl
    };
    try {
      await this.context.startAbility(want);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      throw new Error(`Open external URL failed: ${bizErr?.message || String(err)}`);
    }
  }

  async showLocalNotification(input: LocalNotificationInput): Promise<void> {
    const notificationId: number = this.hashNotificationId(input.id);
    const trimmedRoute: string = input.route ? input.route.trim() : '';
    const hasExplicitHostId: boolean = input.hostId !== undefined;
    const trimmedHostId: string = input.hostId ? input.hostId.trim() : '';
    const isValidHostId: boolean =
      trimmedHostId.length > 0 &&
      trimmedHostId.length <= 128 &&
      trimmedHostId !== '.' &&
      trimmedHostId !== '..' &&
      !trimmedHostId.includes('/') &&
      !trimmedHostId.includes('\\') &&
      !/\s/.test(trimmedHostId) &&
      !/[\u0000-\u001F\u007F]/.test(trimmedHostId) &&
      !/%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i.test(trimmedHostId);
    if (hasExplicitHostId && !isValidHostId) {
      throw new Error('本地通知携带了无效或空的来源主机标识 (hostId)');
    }
    let extraInfo: Record<string, Object> | undefined = undefined;
    if (trimmedRoute.length > 0 || trimmedHostId.length > 0) {
      extraInfo = {};
      extraInfo['aoSource'] = 'notification';
      if (trimmedRoute.length > 0) {
        extraInfo['route'] = trimmedRoute;
      }
      if (trimmedHostId.length > 0) {
        extraInfo['hostId'] = trimmedHostId;
      }
    }

    let clickAgent: WantAgent | undefined = undefined;
    if (this.context) {
      try {
        const targetBundle: string = this.context.abilityInfo?.bundleName || 'com.ao.harmony';
        const targetAbility: string = this.context.abilityInfo?.name || 'EntryAbility';
        const targetWant: Want = {
          bundleName: targetBundle,
          abilityName: targetAbility
        };
        if (trimmedRoute.length > 0 || trimmedHostId.length > 0) {
          const wantParams: Record<string, Object> = {};
          wantParams['aoSource'] = 'notification';
          if (trimmedRoute.length > 0) {
            wantParams['route'] = trimmedRoute;
          }
          if (trimmedHostId.length > 0) {
            wantParams['hostId'] = trimmedHostId;
          }
          targetWant.parameters = wantParams;
          const lowerRoute: string = trimmedRoute.toLowerCase();
          if (lowerRoute.startsWith('ao://') || lowerRoute.startsWith('aomobile://')) {
            targetWant.uri = trimmedRoute;
          }
        }
        const agentInfo: wantAgent.WantAgentInfo = {
          wants: [targetWant],
          actionType: wantAgent.OperationType.START_ABILITY,
          requestCode: notificationId,
          actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
        };
        clickAgent = await wantAgent.getWantAgent(agentInfo);
      } catch (agentErr) {
        const bizErr: BusinessError = agentErr as BusinessError;
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'WantAgent creation skipped (code=%{public}d)', bizErr?.code ?? 0);
      }
    }

    const request: notificationManager.NotificationRequest = {
      id: notificationId,
      content: {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: {
          title: input.title,
          text: input.body
        }
      },
      wantAgent: clickAgent,
      extraInfo
    };
    try {
      await notificationManager.publish(request);
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Local notification publish skipped: %{public}s', bizErr?.message || String(err));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.disposeGeneration += 1;
    const ids: string[] = Array.from(this.voiceSessions.keys());
    for (let i = 0; i < ids.length; i++) {
      this.stopVoice(ids[i]);
    }
    this.voiceGenerations.clear();
  }

  private cleanupVoiceSession(voiceId: string, session: ActiveVoiceSession): void {
    session.stopped = true;
    // Only remove this exact session: a newer voice with the same id may have
    // replaced it while a late callback was in flight.
    if (this.voiceSessions.get(voiceId) === session) {
      this.voiceSessions.delete(voiceId);
    }
    try {
      session.engine.finish(session.sessionId);
    } catch {
      // finish() failure must not skip shutdown()
    }
    this.shutdownEngine(session.engine);
  }

  private shutdownEngine(engine: speechRecognizer.SpeechRecognitionEngine): void {
    try {
      engine.shutdown();
    } catch {
      // Ignore cleanup errors on an already released engine
    }
  }

  private vibrateDuration(durationMs: number): void {
    try {
      const effect: vibrator.VibrateTime = {
        type: 'time',
        duration: durationMs
      };
      const attr: vibrator.VibrateAttribute = {
        id: 0,
        usage: 'touch'
      };
      vibrator.startVibration(effect, attr).catch(() => {
        // Ignore haptic failure on devices without vibrator
      });
    } catch {
      // Ignore synchronous haptic errors
    }
  }

  private async ensureMicrophonePermission(context: common.UIAbilityContext): Promise<boolean> {
    try {
      const atManager: abilityAccessCtrl.AtManager = abilityAccessCtrl.createAtManager();
      const permissions: Array<Permissions> = ['ohos.permission.MICROPHONE'];
      const grantResult = await atManager.requestPermissionsFromUser(context, permissions);
      if (grantResult.authResults && grantResult.authResults.length > 0) {
        return grantResult.authResults[0] === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async readImageUri(uri: string, maxDimension: number): Promise<PickedFilePayload | null> {
    const rawFile: PickedFilePayload | null = this.readUriToPickedFile(uri, MAX_SINGLE_IMAGE_BYTES);
    if (!rawFile || maxDimension <= 0) {
      return rawFile;
    }

    let file: fileIo.File | null = null;
    let imageSource: image.ImageSource | null = null;
    let pixelMap: image.PixelMap | null = null;
    let packer: image.ImagePacker | null = null;
    try {
      file = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      imageSource = image.createImageSource(file.fd);
      const info: image.ImageInfo = await imageSource.getImageInfo();
      const maxSide: number = Math.max(info.size.width, info.size.height);
      if (maxSide <= maxDimension) {
        return rawFile;
      }
      const scale: number = maxDimension / maxSide;
      const targetWidth: number = Math.max(1, Math.round(info.size.width * scale));
      const targetHeight: number = Math.max(1, Math.round(info.size.height * scale));
      const decodingOpts: image.DecodingOptions = {
        desiredSize: { width: targetWidth, height: targetHeight }
      };
      pixelMap = await imageSource.createPixelMap(decodingOpts);
      packer = image.createImagePacker();
      const packOpts: image.PackingOption = {
        format: 'image/jpeg',
        quality: 85
      };
      const packed: ArrayBuffer = await packer.packing(pixelMap, packOpts);
      return {
        name: rawFile.name.replace(/\.[^.]+$/, '.jpg'),
        mimeType: 'image/jpeg',
        size: packed.byteLength,
        dataBase64: this.base64Helper.encodeToStringSync(new Uint8Array(packed))
      };
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Image downscale failed, using raw file: %{public}s',
        bizErr?.message || String(err));
      return rawFile;
    } finally {
      try {
        packer?.release();
      } catch {
        // ignore
      }
      try {
        pixelMap?.release();
      } catch {
        // ignore
      }
      try {
        imageSource?.release();
      } catch {
        // ignore
      }
      if (file) {
        try {
          fileIo.closeSync(file);
        } catch {
          // ignore
        }
      }
    }
  }

  private readUriToPickedFile(uri: string, maxBytes: number): PickedFilePayload | null {
    let file: fileIo.File | null = null;
    try {
      file = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      const stat: fileIo.Stat = fileIo.statSync(file.fd);
      if (stat.size > maxBytes) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Picked file too large: %{public}d bytes', stat.size);
        return null;
      }
      const size: number = stat.size;
      const name: string = this.extractFileName(uri);
      // A legal empty document is a real attachment, not a read failure.
      if (size === 0) {
        return {
          name,
          mimeType: this.guessMimeType(name),
          size: 0,
          dataBase64: ''
        };
      }

      // P1-06: loop until EOF and verify the total byte count. A single
      // short read must not be treated as the whole file.
      const target: Uint8Array = new Uint8Array(size);
      let offset: number = 0;
      while (offset < size) {
        const want: number = Math.min(FILE_IO_CHUNK_BYTES, size - offset);
        const chunkBuffer: ArrayBuffer = new ArrayBuffer(want);
        const readLen: number = fileIo.readSync(file.fd, chunkBuffer, { length: want });
        if (readLen <= 0) {
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'Picked file read stopped early at %{public}d/%{public}d bytes',
            offset, size);
          return null;
        }
        const take: number = Math.min(readLen, want);
        target.set(new Uint8Array(chunkBuffer, 0, take), offset);
        offset += take;
      }
      if (offset !== size) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Picked file incomplete: %{public}d/%{public}d bytes', offset, size);
        return null;
      }
      return {
        name,
        mimeType: this.guessMimeType(name),
        size,
        dataBase64: this.base64Helper.encodeToStringSync(target)
      };
    } catch (err) {
      const bizErr: BusinessError = err as BusinessError;
      // Never log the raw URI/message: a picked document URI can carry a signed
      // query string. The error code is enough for diagnostics.
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Read URI failed (code=%{public}d)', bizErr?.code ?? 0);
      return null;
    } finally {
      if (file) {
        try {
          fileIo.closeSync(file);
        } catch {
          // ignore
        }
      }
    }
  }

  private extractFileName(uri: string): string {
    const clean: string = uri.split('?')[0];
    const lastSlash: number = clean.lastIndexOf('/');
    const segment: string = lastSlash >= 0 ? clean.substring(lastSlash + 1) : clean;
    try {
      return decodeURIComponent(segment) || 'attachment.bin';
    } catch {
      return segment || 'attachment.bin';
    }
  }

  private guessMimeType(filename: string): string {
    const lower: string = filename.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.pdf')) return 'application/pdf';
    if (lower.endsWith('.json')) return 'application/json';
    if (lower.endsWith('.md')) return 'text/markdown';
    if (lower.endsWith('.txt') || lower.endsWith('.log')) return 'text/plain';
    if (lower.endsWith('.csv')) return 'text/csv';
    return 'application/octet-stream';
  }

  private normalizeSuffixFilters(accept: string[]): string[] {
    const filters: string[] = [];
    for (let i = 0; i < accept.length; i++) {
      const item: string = accept[i].trim();
      if (item.startsWith('.')) {
        filters.push(item);
      } else if (item === 'image/*') {
        filters.push('.png,.jpg,.jpeg,.webp,.gif');
      } else if (item === 'application/pdf') {
        filters.push('.pdf');
      } else if (item === 'text/plain') {
        filters.push('.txt,.md,.log');
      }
    }
    return filters;
  }

  private hashNotificationId(rawId: string): number {
    let hash: number = 0;
    for (let i = 0; i < rawId.length; i++) {
      hash = ((hash << 5) - hash + rawId.charCodeAt(i)) | 0;
    }
    const positive: number = Math.abs(hash) % 2147483640;
    return positive === 0 ? 1 : positive;
  }
}
