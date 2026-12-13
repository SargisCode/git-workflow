const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gitWorkflow', {
  invoke: (method, args) => ipcRenderer.invoke('git-workflow:invoke', method, args),
  onCommand: (callback) => {
    const listener = (_event, command) => callback(command);
    ipcRenderer.on('git-workflow:command', listener);
    return () => ipcRenderer.off('git-workflow:command', listener);
  },
  onOperation: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('git-workflow:operation', listener);
    return () => ipcRenderer.off('git-workflow:operation', listener);
  },
  ready: () => ipcRenderer.send('git-workflow:ready'),
  platform: process.platform,
});
