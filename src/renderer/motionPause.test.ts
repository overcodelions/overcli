// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pauseMotionWhenAway } from './motionPause';

const paused = () => document.documentElement.classList.contains('motion-paused');
let stop: (() => void) | undefined;

function setWindow(focused: boolean, hidden = false) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
}

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
});

describe('pauseMotionWhenAway', () => {
  it('pauses on blur and resumes on focus', () => {
    setWindow(true);
    stop = pauseMotionWhenAway();
    expect(paused()).toBe(false);
    setWindow(false);
    window.dispatchEvent(new Event('blur'));
    expect(paused()).toBe(true);
    setWindow(true);
    window.dispatchEvent(new Event('focus'));
    expect(paused()).toBe(false);
  });

  it('starts paused in a window opened in the background', () => {
    setWindow(false);
    stop = pauseMotionWhenAway();
    expect(paused()).toBe(true);
  });

  it('pauses when the window is hidden', () => {
    setWindow(true);
    stop = pauseMotionWhenAway();
    setWindow(true, true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(paused()).toBe(true);
  });

  it('keeps moving when focus goes into an iframe of the same window', () => {
    setWindow(true);
    stop = pauseMotionWhenAway();
    window.dispatchEvent(new Event('blur'));
    expect(paused()).toBe(false);
  });

  it('stops listening and clears the class when undone', () => {
    setWindow(false);
    pauseMotionWhenAway()();
    expect(paused()).toBe(false);
    window.dispatchEvent(new Event('blur'));
    expect(paused()).toBe(false);
  });
});
