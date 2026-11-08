'use strict';
/** 内联图标集：统一 20×20 线性图标，继承 currentColor */
(function () {
  // 显式尺寸，避免无尺寸的 inline SVG 在 flex 容器中被拉伸到 300×150。
  // fill / stroke 必须写成内联 style：CSS 里的 `svg { fill: none }` 会覆盖同名“表现属性”，
  // 之前正是它把实心的播放/停止图标强行渲染成空心描边（看起来像缺角的三角）。
  const s = (inner, solid) => `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" style="fill:${solid ? 'currentColor' : 'none'};stroke:${solid ? 'none' : 'currentColor'}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
  window.ICONS = {
    play: s('<path d="M6.6 4.2 16.1 10 6.6 15.8z"/>', true),
    stop: s('<rect x="5.5" y="5.5" width="9" height="9" rx="1.5"/>', true),
    restart: s('<path d="M16.2 8.4A6.4 6.4 0 1 0 16 12"/><path d="M16.4 4.4v4.2h-4.2"/>'),
    edit: s('<path d="M12.8 4.6 15.4 7.2M4 16l.9-3.4 8-8a1.6 1.6 0 0 1 2.3 0l1.2 1.2a1.6 1.6 0 0 1 0 2.3l-8 8z"/>'),
    // 13px 下 3 条内竖线会粘成一团，这里只保留盖、提手与桶身轮廓
    trash: s('<path d="M4.5 6.1h11M8.2 6.1V4.4h3.6v1.7M6.1 6.1l.6 9.8h6.6l.6-9.8"/>'),
    plus: s('<path d="M10 4.5v11M4.5 10h11"/>'),
    folder: s('<path d="M2.8 6.2a1.4 1.4 0 0 1 1.4-1.4h3.2l1.6 1.8h6.8a1.4 1.4 0 0 1 1.4 1.4v6.4a1.4 1.4 0 0 1-1.4 1.4H4.2a1.4 1.4 0 0 1-1.4-1.4z"/>'),
    sun: s('<circle cx="10" cy="10" r="3.4"/><path d="M10 2.2v1.6M10 16.2v1.6M2.2 10h1.6M16.2 10h1.6M4.5 4.5l1.1 1.1M14.4 14.4l1.1 1.1M15.5 4.5l-1.1 1.1M5.6 14.4l-1.1 1.1"/>'),
    moon: s('<path d="M16 12.4A6.7 6.7 0 0 1 7.6 4a6.8 6.8 0 1 0 8.4 8.4z"/>'),
    more: s('<circle cx="5" cy="10" r="1.2"/><circle cx="10" cy="10" r="1.2"/><circle cx="15" cy="10" r="1.2"/>', true),
    search: s('<circle cx="9" cy="9" r="5.6"/><path d="m13.2 13.2 4 4"/>'),
    check: s('<path d="m4.5 10.5 3.4 3.4 7.6-8"/>'),
    alert: s('<path d="M10 3 1.8 17h16.4z"/><path d="M10 8v4M10 14.4v.2"/>'),
    terminal: s('<rect x="2.5" y="3.5" width="15" height="13" rx="1.6"/><path d="m6 8 2.4 2L6 12M10.5 12.5h3.5"/>'),
    close: s('<path d="M5 5l10 10M15 5 5 15"/>'),
    arrowRight: s('<path d="M4 10h11M11 6l4 4-4 4"/>'),
    refresh: s('<path d="M16.2 8.4A6.4 6.4 0 1 0 16 12"/><path d="M16.4 4.4v4.2h-4.2"/>'),
    dots: s('<path d="M6 4v12M10 4v12M14 4v12"/>'),
  };
})();
