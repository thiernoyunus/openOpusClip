const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('openOpusTelemetry', Object.freeze({
  getContext: () => ipcRenderer.invoke('open-opus-telemetry:get-context'),
  captureFeedback: (feedback) => ipcRenderer.invoke('open-opus-telemetry:capture-feedback', feedback),
}));

contextBridge.exposeInMainWorld('openOpusYouTube', Object.freeze({
  getStatus: () => ipcRenderer.invoke('open-opus-youtube:get-status'),
  signIn: () => ipcRenderer.invoke('open-opus-youtube:sign-in'),
  signOut: () => ipcRenderer.invoke('open-opus-youtube:sign-out'),
}));

// Takes a File the user picked or dropped, never a path: the page cannot name
// files itself. Resolves to a one-time token, or null to upload normally.
contextBridge.exposeInMainWorld('openOpusFiles', Object.freeze({
  handOver: async (file) => {
    const filePath = webUtils.getPathForFile(file);
    return filePath ? ipcRenderer.invoke('open-opus-files:hand-over', filePath) : null;
  },
}));
