'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sorterApi', {
    chooseFolder: () => ipcRenderer.invoke('folder:choose'),
    reload: () => ipcRenderer.invoke('folder:reload'),
    preview: (name) => ipcRenderer.invoke('item:preview', name),
    move: (name, folderName, onConflict) => ipcRenderer.invoke('item:move', name, folderName, onConflict),
    trash: (name) => ipcRenderer.invoke('item:trash', name),
    undo: () => ipcRenderer.invoke('op:undo'),
    showInFolder: (name) => ipcRenderer.invoke('item:showInFolder', name),
    showJournal: () => ipcRenderer.invoke('journal:show'),
    validateName: (name) => ipcRenderer.invoke('name:validate', name),
});
