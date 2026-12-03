import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import {
  createWebPlatformBridge,
  resetPlatformBridge,
  setPlatformBridge,
  type PlatformBridge,
  type SystemInsets,
} from '../bridge';

const ORIGINAL_INNER_WIDTH = window.innerWidth;
const ORIGINAL_INNER_HEIGHT = window.innerHeight;
const ORIGINAL_OUTER_HEIGHT = window.outerHeight;
const ORIGINAL_VISUAL_VIEWPORT = window.visualViewport;

function setWindowMetrics(metrics: {
  innerWidth?: number;
  innerHeight?: number;
  outerHeight?: number;
}) {
  if (metrics.innerWidth !== undefined) {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: metrics.innerWidth,
    });
  }
  if (metrics.innerHeight !== undefined) {
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: metrics.innerHeight,
    });
  }
  if (metrics.outerHeight !== undefined) {
    Object.defineProperty(window, 'outerHeight', {
      configurable: true,
      writable: true,
      value: metrics.outerHeight,
    });
  }
}

function createFakeVisualViewport(initialHeight: number) {
  const target = new EventTarget();
  let height = initialHeight;
  let offsetTop = 0;

  const viewport = {
    get height() {
      return height;
    },
    get offsetTop() {
      return offsetTop;
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };

  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: viewport,
  });

  return {
    update(nextHeight: number, nextOffsetTop = 0) {
      height = nextHeight;
      offsetTop = nextOffsetTop;
      target.dispatchEvent(new Event('resize'));
    },
  };
}

function mountShellWithMockInsets(platform: PlatformBridge['platform'] = 'web') {
  const base = createWebPlatformBridge();
  let insetHandler: ((insets: SystemInsets) => void) | null = null;
  const bridge: PlatformBridge = {
    ...base,
    platform,
    system: {
      ...base.system,
      onInsetsChange(handler) {
        insetHandler = handler;
        handler({ top: 0, bottom: 0, left: 0, right: 0, keyboardHeight: 0 });
        return () => {
          insetHandler = null;
        };
      },
    },
  };
  setPlatformBridge(bridge);
  window.history.replaceState(null, '', '/#/sessions');
  const view = render(<App />);
  const emitInsets = (keyboardHeight: number) => {
    act(() => {
      insetHandler?.({ top: 0, bottom: 0, left: 0, right: 0, keyboardHeight });
    });
  };
  return { view, emitInsets };
}

describe('AppShell keyboard avoidance', () => {
  let focusedInput: HTMLInputElement | null = null;

  beforeEach(() => {
    setWindowMetrics({ innerWidth: 390, innerHeight: 844, outerHeight: 844 });
  });

  afterEach(() => {
    focusedInput?.remove();
    focusedInput = null;
    cleanup();
    resetPlatformBridge();
    document.documentElement.style.removeProperty('--ao-keyboard-height');
    setWindowMetrics({
      innerWidth: ORIGINAL_INNER_WIDTH,
      innerHeight: ORIGINAL_INNER_HEIGHT,
      outerHeight: ORIGINAL_OUTER_HEIGHT,
    });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: ORIGINAL_VISUAL_VIEWPORT,
    });
  });

  function attachAndFocusInput(): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    act(() => {
      input.focus();
    });
    focusedInput = input;
    return input;
  }

  it('hides the bottom navigation while the keyboard is open and restores it on close even if input remains focused', async () => {
    const { emitInsets } = mountShellWithMockInsets('web');

    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    const input = attachAndFocusInput();
    expect(document.activeElement).toBe(input);

    emitInsets(320);
    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
    });
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe(
      '320px',
    );

    // Dismissing the soft keyboard while keeping focus on the input must restore
    // the bottom navigation immediately and reset the lift to 0px.
    emitInsets(0);
    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    });
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe('0px');
    expect(document.activeElement).toBe(input);
  });

  it('P2-03: does not treat portrait-to-landscape rotation with a focused input as a soft keyboard and rebuilds the lift baseline', async () => {
    const { emitInsets } = mountShellWithMockInsets('web');
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeInTheDocument();

    attachAndFocusInput();

    // Rotate from portrait (390x844) to landscape (844x390) with no IME open.
    act(() => {
      setWindowMetrics({ innerWidth: 844, innerHeight: 390, outerHeight: 390 });
      window.dispatchEvent(new Event('orientationchange'));
      window.dispatchEvent(new Event('resize'));
    });

    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    const shell = document.querySelector('[data-keyboard-open]');
    expect(shell).toHaveAttribute('data-keyboard-open', 'false');
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe('0px');

    // A real keyboard opening AFTER rotation must compute lift against the new
    // 390px landscape baseline (220px lift), not subtract a stale 844-390=454px shrink.
    emitInsets(220);
    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
    });
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe(
      '220px',
    );
  });

  it('P2-03: does not misclassify horizontal or vertical split-screen resizes as a keyboard while an input is focused', async () => {
    const { emitInsets } = mountShellWithMockInsets('web');
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeInTheDocument();

    attachAndFocusInput();

    // 1. Horizontal split-screen (width shrinks from 390 -> 260, height 844 -> 620).
    act(() => {
      setWindowMetrics({ innerWidth: 260, innerHeight: 620, outerHeight: 620 });
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    expect(document.querySelector('[data-keyboard-open]')).toHaveAttribute(
      'data-keyboard-open',
      'false',
    );

    // 2. Vertical split-screen (same width 260, both innerHeight & outerHeight shrink 620 -> 380).
    act(() => {
      setWindowMetrics({ innerWidth: 260, innerHeight: 380, outerHeight: 380 });
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    expect(document.querySelector('[data-keyboard-open]')).toHaveAttribute(
      'data-keyboard-open',
      'false',
    );

    // Real IME later opens inside split-screen: lift reflects the real keyboard height.
    emitInsets(210);
    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
    });
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe(
      '210px',
    );
  });

  it('P2-03: trusts authoritative Harmony native keyboardHeight=0 during split-screen height shrink with focused input', async () => {
    const { emitInsets } = mountShellWithMockInsets('harmony');
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeInTheDocument();

    attachAndFocusInput();

    // Even if ArkWeb reports a pure innerHeight drop with unchanged width/outerHeight
    // during HarmonyOS split-screen, native keyboardHeight=0 is authoritative.
    act(() => {
      setWindowMetrics({ innerWidth: 390, innerHeight: 440, outerHeight: 844 });
      window.dispatchEvent(new Event('resize'));
    });
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    expect(document.querySelector('[data-keyboard-open]')).toHaveAttribute(
      'data-keyboard-open',
      'false',
    );

    // Opening the real native keyboard lifts cleanly from the rebuilt 440px baseline.
    emitInsets(260);
    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
    });
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe(
      '260px',
    );

    // Closing native keyboard while input remains focused restores bottom navigation.
    emitInsets(0);
    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    });
  });

  it('P2-03: handles visualViewport IME open and close while input stays focused', async () => {
    const fakeVv = createFakeVisualViewport(844);
    mountShellWithMockInsets('web');
    expect(await screen.findByRole('navigation', { name: '主导航' })).toBeInTheDocument();

    attachAndFocusInput();

    act(() => {
      fakeVv.update(520);
    });
    await waitFor(() => {
      expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
    });
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe(
      '324px',
    );

    // Visual viewport restores when IME closes while the input still holds focus.
    act(() => {
      fakeVv.update(844);
    });
    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    });
    expect(document.documentElement.style.getPropertyValue('--ao-keyboard-height')).toBe('0px');
  });
});
