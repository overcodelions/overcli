// Stops looping animations in a window nobody is looking at.
//
// A pulse that never ends keeps the window drawing every frame, and macOS
// compositing it, for as long as something runs, even behind other apps.
// `html.motion-paused` freezes the loops; the list of what counts as one is
// in styles.css. One-shot animations are left alone on purpose: a toast
// paused on its first frame would stay invisible.
//
// The status pill never calls this. It is made to be read while another app
// has focus, and never has focus itself.

const CLASS = 'motion-paused';

/// Keeps the class in step with the window's focus. Returns the undo.
export function pauseMotionWhenAway(): () => void {
  // `hasFocus`, not the event's name: focus moving into a preview iframe
  // blurs the window while the user is still in it.
  const apply = () => {
    document.documentElement.classList.toggle(CLASS, document.hidden || !document.hasFocus());
  };
  apply();
  window.addEventListener('focus', apply);
  window.addEventListener('blur', apply);
  document.addEventListener('visibilitychange', apply);
  return () => {
    window.removeEventListener('focus', apply);
    window.removeEventListener('blur', apply);
    document.removeEventListener('visibilitychange', apply);
    document.documentElement.classList.remove(CLASS);
  };
}
