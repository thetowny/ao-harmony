import type { AOHttpClient } from './httpClient';
import type { ProjectDetail, ProjectSummary } from './types';

export async function listProjects(client: AOHttpClient): Promise<ProjectSummary[]> {
  const res = await client.request<{ projects?: ProjectSummary[] }>({
    method: 'GET',
    path: '/api/v1/projects',
  });
  return Array.isArray(res?.projects) ? res.projects : [];
}

export async function getProject(
  client: AOHttpClient,
  projectId: string,
): Promise<ProjectDetail> {
  const res = await client.request<{ project: ProjectDetail }>({
    method: 'GET',
    path: `/api/v1/projects/${encodeURIComponent(projectId)}`,
  });
  return res.project;
}
