const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("vibecadDesktop", {
  ready: () => ipcRenderer.send("viewer-ready"),
  onOpenSettings: (cb) => ipcRenderer.on("open-settings", () => cb()),
});
