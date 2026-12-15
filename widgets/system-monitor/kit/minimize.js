// #149: the "minimize to the taskbar" button of a theme header (engine 1.1.7+, window.widget.window.minimize).
// A theme puts <button type="button" data-widget-minimize hidden>−</button> in its header and loads this file. The
// button shows only while the window has a taskbar button (the widget manager setting), so that a minimized window can
// always be found again; an older engine without minimize keeps it hidden.
(() => {
  const win = window.widget?.window;
  const buttons = [...document.querySelectorAll('[data-widget-minimize]')];
  if (!buttons.length || typeof win?.minimize !== 'function') return;
  const label = /^en(?:-|$)/i.test(navigator.language) ? 'Minimize to the taskbar' : '작업표시줄로 내리기';
  const show = (state) => {
    for (const b of buttons) {
      b.hidden = !state?.taskbar;
      b.style.display = state?.taskbar ? '' : 'none'; // also where the theme's CSS sets a display
    }
  };
  for (const b of buttons) {
    b.title = label;
    b.setAttribute('aria-label', label);
    b.addEventListener('click', () => win.minimize());
  }
  show(null);
  win.getState().then(show, () => {});
  win.onTaskbarChange?.(show);
})();
