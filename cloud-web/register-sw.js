'use strict';

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(error => {
    console.warn('MY DESK 无法初始化应用外壳缓存。', error);
  });
}
