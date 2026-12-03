import { useParams } from 'react-router-dom';
import { isSafeDynamicRouteParam } from '../pairing/pendingDeepLink';
import { ChatPage } from './ChatPage';
import { ChatSessionPicker } from './ChatSessionPicker';

/**
 * Route entry for `/chat` and `/sessions/:sessionId`.
 * Exported name `ChatPlaceholderPage` is preserved to keep zero conflicts with `web/src/App.tsx`.
 */
export function ChatPlaceholderPage() {
  const { sessionId } = useParams();

  if (sessionId && isSafeDynamicRouteParam(sessionId)) {
    return <ChatPage sessionId={sessionId} />;
  }

  return <ChatSessionPicker />;
}
