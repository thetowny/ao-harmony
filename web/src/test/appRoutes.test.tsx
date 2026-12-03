import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';

function openApp(path: string) {
  window.history.replaceState(null, '', `/#${path}`);
  render(<App />);
  return within(screen.getByRole('main'));
}

afterEach(cleanup);

describe('M2 route integration', () => {
  const terminal = '配对一台 AO 主机后，即可打开会话终端和 Shell。';
  it.each([
    ['/terminal', terminal],
    ['/sessions/demo-1/terminal', terminal],
    ['/sessions/demo-1/files', '工作区'],
    ['/sessions/demo-1/diff', '工作区'],
    ['/prs', '拉取请求'],
    ['/prs/17', '拉取请求'],
    ['/reviews', 'AO 原生代码审查'],
    ['/sessions/demo-1/reviews', 'AO 原生代码审查'],
    ['/artifacts', '产物与媒体预览'],
    ['/sessions/demo-1/artifacts', '产物与媒体预览'],
    ['/settings', '应用与主机设置'],
    ['/sessions/demo-1/settings', '请先连接 AO 主机'],
    ['/usage', '用量与费用统计'],
    ['/notifications', '通知中心'],
  ])('mounts the feature at %s', async (path, text) => {
    const page = openApp(path);
    expect(await page.findByText(text)).toBeVisible();
    expect(window.location.hash).toBe(`#${path}`);
  });

  it('keeps all seven tabs in the current session and highlights the selected page', async () => {
    const base = '/sessions/demo%201';
    const page = openApp(`${base}/files`);
    await page.findByText('工作区');
    const nav = within(screen.getByRole('navigation', { name: '会话导航' }));
    expect(nav.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(
      ['', '/terminal', '/files', '/diff', '/reviews', '/artifacts', '/settings'].map(suffix => `#${base}${suffix}`),
    );
    expect(nav.getByRole('link', { current: 'page' })).toHaveTextContent('文件');
    fireEvent.click(nav.getByRole('link', { name: '对话' }));
    await page.findByText('未连接到主机');
    expect(nav.getByRole('link', { current: 'page' })).toHaveTextContent('对话');
  });

  it('opens More from the bottom bar and follows a global shortcut', async () => {
    const page = openApp('/sessions');
    const dialog = screen.getByRole('dialog', { hidden: true }) as HTMLDialogElement;
    // jsdom has no native modal implementation.
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const menu = within(screen.getByRole('dialog', { name: '更多' }));
    expect(menu.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([
      '#/terminal', '#/prs', '#/reviews', '#/artifacts', '#/usage', '#/notifications', '#/settings', '#/hosts',
    ]);
    fireEvent.click(menu.getByRole('link', { name: '用量统计' }));
    await page.findByText('用量与费用统计');
    await waitFor(() => expect(dialog.open).toBe(false));
    expect(screen.queryByRole('navigation', { name: '会话导航' })).toBeNull();
  });
});
