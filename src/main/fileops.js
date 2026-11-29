'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// Windows e macOS (default) hanno file system case-insensitive: "Foto" e "foto" sono la stessa cartella
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const INVALID_CHARS = /[<>:"/\\|?*\x00-\x1F]/;
const RESERVED_NAMES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const MAX_NAME_LENGTH = 255;
// Antivirus, indicizzatore o l'anteprima appena chiusa possono tenere il file aperto per qualche istante
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const BUSY_RETRIES = 10;
const BUSY_DELAY_MS = 150;

class SorterError extends Error {
    code;

    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

function comparableName(name) {
    const normalized = name.normalize('NFC');
    return CASE_INSENSITIVE ? normalized.toLowerCase() : normalized;
}

function sameName(a, b) {
    return comparableName(a) === comparableName(b);
}

function isInside(parent, child) {
    const rel = path.relative(parent, child);
    return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}

function isSameOrInside(parent, child) {
    return path.relative(parent, child) === '' || isInside(parent, child);
}

/**
 * Restituisce il messaggio d'errore se il nome non è utilizzabile come cartella, altrimenti null.
 */
function folderNameProblem(name) {
    if (typeof name !== 'string' || name.length === 0) {
        return 'The folder name is empty';
    }
    if (name !== name.trim()) {
        return 'The name cannot start or end with a space';
    }
    if (name === '.' || name === '..') {
        return 'Invalid folder name';
    }
    if (INVALID_CHARS.test(name)) {
        return 'The name cannot contain the characters < > : " / \\ | ? *';
    }
    if (name.endsWith('.')) {
        return 'The name cannot end with a period';
    }
    if (RESERVED_NAMES.test(name)) {
        return `"${name}" is a name reserved by Windows`;
    }
    if (name.length > MAX_NAME_LENGTH) {
        return 'The name is too long';
    }
    return null;
}

async function pathExists(p) {
    try {
        await fs.lstat(p);
        return true;
    } catch (e) {
        if (e.code === 'ENOENT') {
            return false;
        }
        throw e;
    }
}

async function withBusyRetry(fn) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn();
        } catch (e) {
            if (!BUSY_CODES.has(e.code) || attempt >= BUSY_RETRIES) {
                throw e;
            }
            await new Promise((resolve) => setTimeout(resolve, BUSY_DELAY_MS));
        }
    }
}

function naturalCompare(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Gestisce tutte le operazioni su disco
 */
class Sorter {
    root;
    journalPath;
    trashFn;
    undoStack = [];

    constructor(root, { journalPath = null, trashFn }) {
        if (typeof trashFn !== 'function') {
            throw new Error('trashFn obbligatoria');
        }
        this.root = root;
        this.journalPath = journalPath;
        this.trashFn = trashFn;
    }

    static async open(root, options) {
        const real = await fs.realpath(root);
        const stat = await fs.stat(real);
        if (!stat.isDirectory()) {
            throw new SorterError('NOT_A_FOLDER', 'The selected path is not a folder');
        }
        return new Sorter(real, options);
    }

    async listItems() {
        const entries = await fs.readdir(this.root, { withFileTypes: true });
        const items = entries.map((entry) => ({
            name: entry.name,
            isDir: entry.isDirectory(),
            isLink: entry.isSymbolicLink(),
        }));
        items.sort((a, b) => (a.isDir === b.isDir ? naturalCompare(a.name, b.name) : a.isDir ? -1 : 1));
        return items;
    }

    async listSubfolders() {
        const entries = await fs.readdir(this.root, { withFileTypes: true });
        const names = [];
        for (const entry of entries) {
            if (entry.isDirectory()) {
                names.push(entry.name);
            } else if (entry.isSymbolicLink()) {
                try {
                    if ((await fs.stat(path.join(this.root, entry.name))).isDirectory()) {
                        names.push(entry.name);
                    }
                } catch {
                    // Collegamento interrotto: non è una destinazione valida
                }
            }
        }
        return names.sort(naturalCompare);
    }

    /**
     * Ricostruisce e verifica il percorso di un elemento: deve essere un figlio diretto della radice ed esistere.
     */
    async resolveItem(name) {
        if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || /[/\\\x00]/.test(name)) {
            throw new SorterError('INVALID_ITEM', 'Invalid item name');
        }
        const itemPath = path.join(this.root, name);
        if (path.dirname(itemPath) !== this.root || path.basename(itemPath) !== name) {
            throw new SorterError('INVALID_ITEM', 'Invalid item name');
        }
        try {
            const stat = await fs.lstat(itemPath);
            return { name, path: itemPath, stat };
        } catch (e) {
            if (e.code === 'ENOENT') {
                throw new SorterError('NOT_FOUND', `"${name}" no longer exists in the folder`);
            }
            throw e;
        }
    }

    /**
     * Sposta l'elemento nella sottocartella indicata (creandola se non esiste).
     * onConflict: 'ask'    -> se il nome è già occupato non tocca nulla e restituisce { conflict, suggestedName }
     *             'rename' -> usa il primo nome libero del tipo "nome (2).ext"
     */
    async move(name, folderName, { onConflict = 'ask' } = {}) {
        const item = await this.resolveItem(name);
        const problem = folderNameProblem(folderName);
        if (problem) {
            throw new SorterError('INVALID_NAME', problem);
        }
        if (sameName(item.name, folderName)) {
            throw new SorterError(
                'SELF_TARGET',
                item.stat.isDirectory()
                    ? 'A folder cannot be moved into itself'
                    : `A file named "${item.name}" already exists: it cannot be used as a folder`,
            );
        }

        const { destDir, createdDir } = await this.ensureSubfolder(folderName);
        try {
            if (item.stat.isDirectory()) {
                const realItem = await fs.realpath(item.path);
                const realDest = await fs.realpath(destDir);
                if (isSameOrInside(realItem, realDest)) {
                    throw new SorterError('SELF_TARGET', 'A folder cannot be moved into itself');
                }
            }

            let destName = item.name;
            if (await pathExists(path.join(destDir, destName))) {
                const suggestedName = await this.freeName(destDir, item.name);
                if (onConflict !== 'rename') {
                    return { conflict: true, folder: path.basename(destDir), suggestedName };
                }
                destName = suggestedName;
            }

            const destPath = path.join(destDir, destName);
            // Ricontrollo immediatamente prima del rename: su Windows fs.rename sovrascrive i file esistenti
            if (await pathExists(destPath)) {
                throw new SorterError('CONFLICT', `"${destName}" just appeared in the destination, please retry`);
            }
            await withBusyRetry(() => fs.rename(item.path, destPath));

            if (!(await pathExists(destPath)) || (await pathExists(item.path))) {
                throw new SorterError('VERIFY_FAILED', 'The move could not be verified: please check the folder');
            }

            this.undoStack.push({
                type: 'move',
                itemName: item.name,
                from: item.path,
                to: destPath,
                createdDir,
            });
            await this.journal({ action: 'move', from: item.path, to: destPath, createdDir });

            return {
                conflict: false,
                folder: path.basename(destDir),
                destName,
                createdFolder: createdDir !== null,
                renamed: destName !== item.name,
            };
        } catch (e) {
            await this.removeIfEmpty(createdDir);
            throw e;
        }
    }

    async trash(name) {
        const item = await this.resolveItem(name);
        await withBusyRetry(() => this.trashFn(item.path));
        if (await pathExists(item.path)) {
            throw new SorterError('VERIFY_FAILED', 'The move to the Recycle Bin could not be verified');
        }
        await this.journal({ action: 'trash', path: item.path });
        return { name: item.name };
    }

    async undo() {
        const op = this.undoStack.at(-1);
        if (!op) {
            throw new SorterError('NOTHING_TO_UNDO', 'Nothing to undo');
        }
        if (!(await pathExists(op.to))) {
            this.undoStack.pop();
            throw new SorterError('NOT_FOUND', `"${path.basename(op.to)}" is no longer in "${path.basename(path.dirname(op.to))}"`);
        }
        if (await pathExists(op.from)) {
            throw new SorterError('CONFLICT', `An item named "${op.itemName}" already exists in the original folder`);
        }
        await withBusyRetry(() => fs.rename(op.to, op.from));
        this.undoStack.pop();
        await this.removeIfEmpty(op.createdDir);
        await this.journal({ action: 'undo-move', from: op.to, to: op.from });
        return { name: op.itemName };
    }

    async ensureSubfolder(folderName) {
        const entries = await fs.readdir(this.root, { withFileTypes: true });
        const existing = entries.find((entry) => sameName(entry.name, folderName));
        if (existing) {
            const destDir = path.join(this.root, existing.name);
            await this.assertDirectory(destDir);
            return { destDir, createdDir: null };
        }

        const destDir = path.join(this.root, folderName);
        try {
            await fs.mkdir(destDir);
            return { destDir, createdDir: destDir };
        } catch (e) {
            if (e.code !== 'EEXIST') {
                throw e;
            }
            await this.assertDirectory(destDir);
            return { destDir, createdDir: null };
        }
    }

    async assertDirectory(dir) {
        let stat;
        try {
            stat = await fs.stat(dir);
        } catch {
            throw new SorterError('NOT_A_FOLDER', `"${path.basename(dir)}" is not a reachable folder`);
        }
        if (!stat.isDirectory()) {
            throw new SorterError('NOT_A_FOLDER', `"${path.basename(dir)}" already exists but it is a file, not a folder`);
        }
    }

    async freeName(dir, name) {
        const ext = path.extname(name);
        const base = ext && ext !== name ? name.slice(0, -ext.length) : name;
        const suffix = ext && ext !== name ? ext : '';
        for (let n = 2; n < 10000; n++) {
            const candidate = `${base} (${n})${suffix}`;
            if (!(await pathExists(path.join(dir, candidate)))) {
                return candidate;
            }
        }
        throw new SorterError('CONFLICT', 'Could not find a free name in the destination');
    }

    async removeIfEmpty(dir) {
        if (!dir) {
            return;
        }
        try {
            await fs.rmdir(dir);
        } catch {
            // Non vuota o già rimossa: si lascia com'è
        }
    }

    async journal(entry) {
        if (!this.journalPath) {
            return;
        }
        try {
            await fs.mkdir(path.dirname(this.journalPath), { recursive: true });
            await fs.appendFile(this.journalPath, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
        } catch (e) {
            console.error('Scrittura journal fallita', e);
        }
    }

    canUndo() {
        return this.undoStack.length > 0;
    }

    getRoot() {
        return this.root;
    }

    getJournalPath() {
        return this.journalPath;
    }
}

module.exports = { Sorter, SorterError, folderNameProblem, isInside, sameName, naturalCompare };
