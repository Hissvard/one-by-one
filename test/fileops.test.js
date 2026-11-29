'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Sorter, folderNameProblem } = require('../src/main/fileops');

let root;
let trashDir;
let sorter;

async function write(rel, content = 'x') {
    const p = path.join(root, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content);
}

async function read(rel) {
    return fs.readFile(path.join(root, rel), 'utf8');
}

async function exists(rel) {
    try {
        await fs.lstat(path.join(root, rel));
        return true;
    } catch {
        return false;
    }
}

beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'sorter-test-'));
    root = path.join(base, 'root');
    trashDir = path.join(base, 'trash');
    await fs.mkdir(root);
    await fs.mkdir(trashDir);
    sorter = await Sorter.open(root, {
        journalPath: path.join(base, 'journal.log'),
        trashFn: async (p) => fs.rename(p, path.join(trashDir, path.basename(p))),
    });
    root = sorter.getRoot();
});

afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
});

test('sposta un file in una nuova sottocartella creandola', async () => {
    await write('a.txt', 'contenuto');
    const res = await sorter.move('a.txt', 'Documenti');
    assert.equal(res.conflict, false);
    assert.equal(res.createdFolder, true);
    assert.equal(await read('Documenti/a.txt'), 'contenuto');
    assert.equal(await exists('a.txt'), false);
});

test('riusa una sottocartella esistente ignorando maiuscole/minuscole su Windows', { skip: process.platform !== 'win32' }, async () => {
    await write('a.txt');
    await fs.mkdir(path.join(root, 'Foto'));
    const res = await sorter.move('a.txt', 'foto');
    assert.equal(res.folder, 'Foto');
    assert.equal(res.createdFolder, false);
    assert.ok(await exists('Foto/a.txt'));
});

test('non sovrascrive mai: in conflitto si ferma e non tocca nulla', async () => {
    await write('a.txt', 'nuovo');
    await write('Foto/a.txt', 'vecchio');
    const res = await sorter.move('a.txt', 'Foto');
    assert.equal(res.conflict, true);
    assert.equal(res.suggestedName, 'a (2).txt');
    assert.equal(await read('a.txt'), 'nuovo');
    assert.equal(await read('Foto/a.txt'), 'vecchio');
});

test('in conflitto con rename mantiene entrambi i file', async () => {
    await write('a.txt', 'nuovo');
    await write('Foto/a.txt', 'vecchio');
    await write('Foto/a (2).txt', 'altro');
    const res = await sorter.move('a.txt', 'Foto', { onConflict: 'rename' });
    assert.equal(res.destName, 'a (3).txt');
    assert.equal(await read('Foto/a.txt'), 'vecchio');
    assert.equal(await read('Foto/a (2).txt'), 'altro');
    assert.equal(await read('Foto/a (3).txt'), 'nuovo');
});

test('conflitto anche tra cartelle', async () => {
    await write('Progetto/x.txt', '1');
    await write('Archivio/Progetto/y.txt', '2');
    const res = await sorter.move('Progetto', 'Archivio');
    assert.equal(res.conflict, true);
    assert.equal(res.suggestedName, 'Progetto (2)');
    assert.ok(await exists('Progetto/x.txt'));
    assert.ok(await exists('Archivio/Progetto/y.txt'));
});

test('rifiuta di spostare una cartella dentro sé stessa', async () => {
    await write('Foto/a.jpg');
    await assert.rejects(sorter.move('Foto', 'Foto'), { code: 'SELF_TARGET' });
    await assert.rejects(sorter.move('Foto', 'FOTO'), (e) => e.code === 'SELF_TARGET' || e.code === 'NOT_A_FOLDER' || process.platform !== 'win32');
    assert.ok(await exists('Foto/a.jpg'));
});

test('rifiuta una destinazione che è un file', async () => {
    await write('a.txt');
    await write('Foto', 'sono un file');
    await assert.rejects(sorter.move('a.txt', 'Foto'), { code: 'NOT_A_FOLDER' });
    assert.ok(await exists('a.txt'));
    assert.equal(await read('Foto'), 'sono un file');
});

test('rifiuta nomi di cartella pericolosi o non validi', async () => {
    await write('a.txt');
    for (const bad of ['..', '.', '../fuori', 'a/b', 'a\\b', 'C:\\x', 'con', 'NUL.txt', 'fine.', ' spazio', 'x?', '']) {
        await assert.rejects(sorter.move('a.txt', bad), { code: 'INVALID_NAME' }, `nome "${bad}" accettato`);
    }
    assert.ok(await exists('a.txt'));
    assert.equal((await fs.readdir(root)).length, 1);
});

test('rifiuta nomi di elemento che escono dalla radice', async () => {
    await write('Foto/a.txt');
    for (const bad of ['../root', '..', 'Foto/a.txt', 'Foto\\a.txt', path.join(root, 'Foto'), '']) {
        await assert.rejects(sorter.move(bad, 'Altro'), { code: 'INVALID_ITEM' }, `elemento "${bad}" accettato`);
        await assert.rejects(sorter.trash(bad), { code: 'INVALID_ITEM' });
    }
    assert.equal(await exists('Altro'), false);
});

test('elemento non più esistente', async () => {
    await assert.rejects(sorter.move('fantasma.txt', 'Altro'), { code: 'NOT_FOUND' });
    assert.equal(await exists('Altro'), false);
});

test('se lo spostamento fallisce la cartella appena creata viene rimossa', async () => {
    await write('a.txt');
    const original = fs.rename;
    fs.rename = async () => {
        const e = new Error('boom');
        e.code = 'EXDEV';
        throw e;
    };
    try {
        await assert.rejects(sorter.move('a.txt', 'Nuova'), { code: 'EXDEV' });
    } finally {
        fs.rename = original;
    }
    assert.equal(await exists('Nuova'), false);
    assert.ok(await exists('a.txt'));
});

test('elimina sposta nel cestino, mai eliminazione definitiva', async () => {
    await write('a.txt', 'dati');
    await sorter.trash('a.txt');
    assert.equal(await exists('a.txt'), false);
    assert.equal(await fs.readFile(path.join(trashDir, 'a.txt'), 'utf8'), 'dati');
});

test('se il cestino fallisce il file resta dov\'è', async () => {
    await write('a.txt', 'dati');
    sorter.trashFn = async () => {
        throw new Error('Cestino non disponibile');
    };
    await assert.rejects(sorter.trash('a.txt'));
    assert.equal(await read('a.txt'), 'dati');
});

test('annulla riporta l\'elemento e rimuove la cartella creata se vuota', async () => {
    await write('a.txt', 'dati');
    await sorter.move('a.txt', 'Nuova');
    const res = await sorter.undo();
    assert.equal(res.name, 'a.txt');
    assert.equal(await read('a.txt'), 'dati');
    assert.equal(await exists('Nuova'), false);
});

test('annulla non rimuove la cartella se nel frattempo contiene altro', async () => {
    await write('a.txt');
    await write('b.txt');
    await sorter.move('a.txt', 'Nuova');
    await sorter.move('b.txt', 'Nuova');
    await sorter.undo();
    await sorter.undo();
    assert.ok(await exists('a.txt'));
    assert.ok(await exists('b.txt'));
    assert.equal(await exists('Nuova'), false);

    await write('c.txt');
    await sorter.move('c.txt', 'Nuova');
    await write('Nuova/estraneo.txt');
    await sorter.undo();
    assert.ok(await exists('Nuova/estraneo.txt'));
});

test('annulla non sovrascrive se la posizione originale è stata occupata', async () => {
    await write('a.txt', 'spostato');
    await sorter.move('a.txt', 'Foto');
    await write('a.txt', 'nuovo arrivato');
    await assert.rejects(sorter.undo(), { code: 'CONFLICT' });
    assert.equal(await read('a.txt'), 'nuovo arrivato');
    assert.equal(await read('Foto/a.txt'), 'spostato');
});

test('annulla senza operazioni', async () => {
    await assert.rejects(sorter.undo(), { code: 'NOTHING_TO_UNDO' });
});

test('journal registra le operazioni', async () => {
    await write('a.txt');
    await write('b.txt');
    await sorter.move('a.txt', 'X');
    await sorter.trash('b.txt');
    await sorter.undo();
    const lines = (await fs.readFile(sorter.getJournalPath(), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines.map((l) => l.action), ['move', 'trash', 'undo-move']);
});

test('listItems e listSubfolders', async () => {
    await write('b10.txt');
    await write('b2.txt');
    await write('Zeta/x');
    await write('alfa/x');
    const items = await sorter.listItems();
    assert.deepEqual(items.map((i) => i.name), ['alfa', 'Zeta', 'b2.txt', 'b10.txt']);
    assert.deepEqual(await sorter.listSubfolders(), ['alfa', 'Zeta']);
});

test('folderNameProblem', () => {
    assert.equal(folderNameProblem('Foto 2024'), null);
    assert.equal(folderNameProblem('Città & Mare'), null);
    assert.notEqual(folderNameProblem('a:b'), null);
    assert.notEqual(folderNameProblem('COM1'), null);
});
