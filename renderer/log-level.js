'use strict';
/**
 * 别名 shim：判级真相源已下沉到 core/modules/loglevel.js（Node / 浏览器同构）。
 * 本文件只为旧引用（legacy.html / window.WBLogLevel / 旧测试）保留兼容入口。
 */
(function (root) {
  const api = (root.WBCore && root.WBCore.LogLevel)
    || (typeof require === 'function' ? require('../core/modules/loglevel.js') : null);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WBLogLevel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);