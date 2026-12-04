const { contextBridge, ipcRenderer } = require('electron');

// Only what the Seller Hub login helper pop-up needs.
contextBridge.exposeInMainWorld('loginHelper', {
  getState: () => ipcRenderer.invoke('login-helper:get-state'),
  revealPassword: () => ipcRenderer.invoke('login-helper:reveal'),
  copy: (field) => ipcRenderer.invoke('login-helper:copy', field === 'password' ? 'password' : 'login_id'),
  close: () => ipcRenderer.invoke('login-helper:close')
});
