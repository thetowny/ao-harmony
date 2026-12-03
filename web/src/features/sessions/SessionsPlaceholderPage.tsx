import { useLocation, useParams } from 'react-router-dom';
import { ProjectsBoardPage } from './ProjectsBoardPage';
import { SessionToastProvider } from './SessionToast';
import { SessionsBoardPage } from './SessionsBoardPage';
import { SpawnSessionPage } from './SpawnSessionPage';

/**
 * M1-2A Route Entry:
 * Dispatches `/sessions`, `/projects`, `/projects/:projectId`, and `/spawn`
 * while preserving the `SessionsPlaceholderPage` export consumed by `App.tsx`.
 */
export function SessionsPlaceholderPage() {
  const location = useLocation();
  const { projectId } = useParams<{ projectId?: string }>();
  const path = location.pathname;

  let content = <SessionsBoardPage />;

  if (path === '/spawn' || path.startsWith('/spawn/')) {
    content = <SpawnSessionPage />;
  } else if (path === '/projects' || path === '/projects/') {
    content = <ProjectsBoardPage />;
  } else if (path.startsWith('/projects/') && projectId) {
    let decodedProjectId = projectId;
    try {
      decodedProjectId = decodeURIComponent(projectId);
    } catch {
      decodedProjectId = projectId;
    }
    content = <SessionsBoardPage lockedProjectId={decodedProjectId} />;
  }

  return <SessionToastProvider>{content}</SessionToastProvider>;
}
