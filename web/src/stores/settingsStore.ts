import { create } from 'zustand';
import { getPlatformBridge } from '../bridge';

export type ThemeMode = 'system' | 'light' | 'dark';

const SETTINGS_STORAGE_KEY = 'ao.harmony.settings.v1';

interface PersistedSettings {
  theme: ThemeMode;
  onboardingCompleted: boolean;
}

function loadPersistedSettings(): PersistedSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { theme: 'system', onboardingCompleted: false };
    const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
    const theme: ThemeMode =
      parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system'
        ? parsed.theme
        : 'system';
    return {
      theme,
      onboardingCompleted: Boolean(parsed.onboardingCompleted),
    };
  } catch {
    return { theme: 'system', onboardingCompleted: false };
  }
}

function savePersistedSettings(next: PersistedSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

export function resolveEffectiveTheme(theme: ThemeMode): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export function applyThemeToDocument(theme: ThemeMode): 'light' | 'dark' {
  const effective = resolveEffectiveTheme(theme);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = effective;
  }
  getPlatformBridge().system.setSystemBars({
    theme: effective,
    backgroundColor: effective === 'dark' ? '#0b0f17' : '#f5f7fb',
  });
  return effective;
}

export interface SettingsStoreState {
  theme: ThemeMode;
  effectiveTheme: 'light' | 'dark';
  onboardingCompleted: boolean;
  setTheme: (theme: ThemeMode) => void;
  cycleTheme: () => void;
  syncSystemTheme: () => void;
  completeOnboarding: () => void;
  resetOnboarding: () => void;
}

const initial = typeof window !== 'undefined'
  ? loadPersistedSettings()
  : { theme: 'system' as ThemeMode, onboardingCompleted: false };

export const useSettingsStore = create<SettingsStoreState>((set, get) => ({
  theme: initial.theme,
  effectiveTheme: resolveEffectiveTheme(initial.theme),
  onboardingCompleted: initial.onboardingCompleted,

  setTheme(theme) {
    const effectiveTheme = applyThemeToDocument(theme);
    savePersistedSettings({
      theme,
      onboardingCompleted: get().onboardingCompleted,
    });
    set({ theme, effectiveTheme });
  },

  cycleTheme() {
    const current = get().theme;
    const next: ThemeMode = current === 'system' ? 'dark' : current === 'dark' ? 'light' : 'system';
    get().setTheme(next);
  },

  syncSystemTheme() {
    const { theme } = get();
    if (theme === 'system') {
      const effectiveTheme = applyThemeToDocument('system');
      set({ effectiveTheme });
    }
  },

  completeOnboarding() {
    savePersistedSettings({ theme: get().theme, onboardingCompleted: true });
    set({ onboardingCompleted: true });
  },

  resetOnboarding() {
    savePersistedSettings({ theme: get().theme, onboardingCompleted: false });
    set({ onboardingCompleted: false });
  },
}));
