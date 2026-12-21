const { contextBridge, ipcRenderer } = require('electron');

const subscribe = (channel) => (callback) => {
  const listener = (_event, message) => callback(message);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.off(channel, listener);
};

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
  workspace: {
    invoke: (operation, args, token) => ipcRenderer.invoke('git-workflow:workspace', { type: 'invoke', operation, args, token }),
    prepare: (operation, args) => ipcRenderer.invoke('git-workflow:workspace', { type: 'prepare', operation, args }),
    onEvents: subscribe('git-workflow:workspace-events'),
    onTerminalData: subscribe('git-workflow:terminal-data'),
    onLogLines: subscribe('git-workflow:log-lines'),
  },
  ready: () => ipcRenderer.send('git-workflow:ready'),
  terminalFocus: (focused) => ipcRenderer.send('git-workflow:terminal-focus', focused === true),
  platform: process.platform,
});
