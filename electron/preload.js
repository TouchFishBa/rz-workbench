'use strict';
/** 安全桥接：只暴露白名单方法，渲染进程不接触 Node / fs / child_process */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workbench', {
  invoke: (method, ...args) => ipcRenderer.invoke('wb:invoke', method, ...args),
  on: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('wb:event', listener);
    return () => ipcRenderer.removeListener('wb:event', listener);
  },
});
