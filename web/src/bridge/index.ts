import { resolveHarmonyPlatformBridge } from './harmonyBridge';
import type { PlatformBridge } from './types';
import { createWebPlatformBridge, type WebBridgeOptions } from './webBridge';

let activeBridge: PlatformBridge | null = null;

/**
 * Returns the active PlatformBridge singleton.
 * Automatically prefers window.__AO_HARMONY_BRIDGE__ when running in HarmonyOS ArkUI Web (M3),
 * and falls back to WebPlatformBridge in standard browsers (M1-M2).
 */
export function getPlatformBridge(webOptions?: WebBridgeOptions): PlatformBridge {
  if (activeBridge) return activeBridge;
  const harmony = resolveHarmonyPlatformBridge();
  activeBridge = harmony ?? createWebPlatformBridge(webOptions);
  return activeBridge;
}

export function setPlatformBridge(bridge: PlatformBridge): void {
  activeBridge = bridge;
}

export function resetPlatformBridge(): void {
  activeBridge = null;
}

export * from './types';
export { isHarmonyRuntime } from './harmonyBridge';
export { createWebPlatformBridge, type WebBridgeOptions } from './webBridge';
