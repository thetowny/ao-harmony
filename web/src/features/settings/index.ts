import { createElement } from 'react';
import { useParams } from 'react-router-dom';
import { AppSettingsPage } from './AppSettingsPage';
import { SessionSettingsPanel } from './SessionSettingsPanel';

export interface SettingsFeatureEntryProps {
  sessionId?: string;
}

/**
 * M2-C Model/Agent/Account Switcher & App Settings entry point.
 * Compatible with both `/settings` and `/sessions/:sessionId/settings`.
 */
export function SettingsFeatureEntry({ sessionId }: SettingsFeatureEntryProps = {}) {
  const params = useParams<{ sessionId?: string }>();
  const resolvedSessionId = sessionId || params.sessionId;
  if (resolvedSessionId) {
    return createElement(SessionSettingsPanel, { key: resolvedSessionId, sessionId: resolvedSessionId });
  }
  return createElement(AppSettingsPage);
}

export { AppSettingsPage } from './AppSettingsPage';
export { SessionSettingsPanel, type SessionSettingsPanelProps } from './SessionSettingsPanel';
export {
  DEFAULT_APP_PREFERENCES,
  PERMISSION_MODE_CATALOG,
  applyAppPreferencesToDocument,
  loadLocalAppPreferences,
  saveLocalAppPreferences,
  type AgentAccountView,
  type AgentReadinessItem,
  type DaemonSettingsResponse,
  type FontSizeScale,
  type LocalAppPreferences,
  type QuickTunnelPollOption,
} from './settingsApi';
