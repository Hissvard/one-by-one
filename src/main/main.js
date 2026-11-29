'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Sorter, SorterError, folderNameProblem, isInside } = require('./fileops');
const { buildPreview } = require('./preview');

const ERROR_MESSAGES = {
    EBUSY: 'The item is in use by another program',
    EPERM: 'Operation not permitted: the item may be in use or protected',
    EACCES: 'Insufficient permissions',
    ENOENT: 'The item no longer exists',
    EXDEV: 'The destination is on another drive: move not supported',
    ENOTEMPTY: 'The destination is not empty',
    ENAMETOOLONG: 'The resulting path is too long',
};

let mainWindow = null;
let sorter = null;
let operationQueue = Promise.resolve();

protocol.registerSchemesAsPrivileged([
    { scheme: 'sorter', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
]);

function exclusive(fn) {
    const result = operationQueue.then(fn);
    operationQueue = result.catch(() => {});
    return result;
}

function toErrorPayload(e) {
    if (e instanceof SorterError) {
        return { code: e.code, message: e.message };
    }
    const base = ERROR_MESSAGES[e.code];
    return {
        code: e.code || 'UNKNOWN',
        message: base ? `${base} (${e.code})` : e.message || String(e),
    };
}

function handle(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
        // Limitiamo l'invocazione delle operazioni alla finestra principale per questioni di sicurezza
        if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) {
            return { ok: false, error: { code: 'FORBIDDEN', message: 'Unauthorized request' } };
        }
        try {
            return { ok: true, data: await fn(...args) };
        } catch (e) {
            if (!(e instanceof SorterError)) {
                console.error(`[${channel}]`, e);
            }
            return { ok: false, error: toErrorPayload(e) };
        }
    });
}

function requireSorter() {
    if (!sorter) {
        throw new SorterError('NO_FOLDER', 'No folder is open');
    }
    return sorter;
}

async function folderState() {
    const s = requireSorter();
    return {
        root: s.getRoot(),
        items: await s.listItems(),
        subfolders: await s.listSubfolders(),
        canUndo: s.canUndo(),
    };
}

function registerIpc() {
    handle('folder:choose', async () => {
        const result = await dialog.showOpenDialog(mainWindow, {
            title: 'Choose the folder to sort',
            properties: ['openDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) {
            return null;
        }
        return exclusive(async () => {
            sorter = await Sorter.open(result.filePaths[0], {
                journalPath: path.join(app.getPath('userData'), 'journal.log'),
                trashFn: (p) => shell.trashItem(p),
            });
            return folderState();
        });
    });

    handle('folder:reload', () => exclusive(folderState));

    handle('item:preview', async (name) => {
        const s = requireSorter();
        const item = await s.resolveItem(name);
        return buildPreview(s.getRoot(), item, (p) => app.getFileIcon(p, { size: 'large' }));
    });

    handle('item:move', (name, folderName, onConflict) => exclusive(async () => {
        const s = requireSorter();
        const result = await s.move(name, folderName, { onConflict: onConflict === 'rename' ? 'rename' : 'ask' });
        return { ...result, subfolders: await s.listSubfolders(), canUndo: s.canUndo() };
    }));

    handle('item:trash', (name) => exclusive(async () => {
        const s = requireSorter();
        const result = await s.trash(name);
        return { ...result, subfolders: await s.listSubfolders(), canUndo: s.canUndo() };
    }));

    handle('op:undo', () => exclusive(async () => {
        const s = requireSorter();
        const result = await s.undo();
        return { ...result, subfolders: await s.listSubfolders(), canUndo: s.canUndo() };
    }));

    handle('item:showInFolder', async (name) => {
        const item = await requireSorter().resolveItem(name);
        shell.showItemInFolder(item.path);
    });

    handle('journal:show', async () => {
        shell.showItemInFolder(path.join(app.getPath('userData'), 'journal.log'));
    });

    handle('name:validate', async (name) => folderNameProblem(name));
}

/**
 * sorter://preview/<percorso relativo> serve i file per l'anteprima, esclusivamente dall'interno della radice.
 */
function registerPreviewProtocol() {
    protocol.handle('sorter', (request) => {
        const url = new URL(request.url);
        if (!sorter || url.host !== 'preview') {
            return new Response('Not found', { status: 404 });
        }
        let rel;
        try {
            rel = decodeURIComponent(url.pathname.replace(/^\//, ''));
        } catch {
            return new Response('Bad request', { status: 400 });
        }
        const target = path.resolve(sorter.getRoot(), rel);
        if (rel.includes('\0') || !isInside(sorter.getRoot(), target)) {
            return new Response('Forbidden', { status: 403 });
        }
        return net.fetch(pathToFileURL(target).toString(), {
            headers: request.headers,
            bypassCustomProtocolHandlers: true,
        });
    });
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 960,
        minHeight: 620,
        title: 'One by One',
        backgroundColor: '#232220',
        icon: path.join(__dirname, '..', 'assets', 'icon.png'),
        show: false,
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            plugins: true,
            spellcheck: false,
        },
    });
    mainWindow.once('ready-to-show', () => mainWindow.show());
    mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.on('closed', () => {
        mainWindow = null;
    });
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerPreviewProtocol();
    registerIpc();
    createWindow();
});

app.on('window-all-closed', () => {
    app.quit();
});
