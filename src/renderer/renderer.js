'use strict';

const api = window.sorterApi;

const ACTIVE = new Set(['pending', 'skipped']);
const MAX_SUGGESTIONS = 8;
const MAX_RECENT = 9;
const MAX_FOLDER_THUMBS = 80;

const state = {
    root: null,
    items: [],
    index: -1,
    subfolders: [],
    recent: [],
    history: [],
    canUndo: false,
    busy: false,
    previewToken: 0,
    suggestions: [],
    highlighted: -1,
    validationToken: 0,
    // true dopo che l'utente ha digitato nel campo per l'elemento corrente: da lì frecce e Canc modificano il testo
    destEdited: false,
    nameProblem: null,
};

const $ = (id) => document.getElementById(id);
const el = {
    welcome: $('welcome'),
    workspace: $('workspace'),
    done: $('done'),
    rootPath: $('root-path'),
    progressText: $('progress-text'),
    progressFill: $('progress-fill'),
    itemIcon: $('item-icon'),
    itemName: $('item-name'),
    itemMeta: $('item-meta'),
    preview: $('preview'),
    destInput: $('dest-input'),
    suggestions: $('suggestions'),
    destHint: $('dest-hint'),
    recent: $('recent'),
    history: $('history'),
    btnMove: $('btn-move'),
    btnPrev: $('btn-prev'),
    btnSkip: $('btn-skip'),
    btnTrash: $('btn-trash'),
    btnUndo: $('btn-undo'),
    btnReveal: $('btn-reveal'),
    doneSummary: $('done-summary'),
    btnReviewSkipped: $('btn-review-skipped'),
    btnDoneUndo: $('btn-done-undo'),
    conflict: $('conflict'),
    conflictText: $('conflict-text'),
    toasts: $('toasts'),
};

function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key === 'className') {
            node.className = value;
        } else if (key === 'text') {
            node.textContent = value;
        } else {
            node.setAttribute(key, value);
        }
    }
    for (const child of children) {
        if (child !== null && child !== undefined) {
            node.append(child);
        }
    }
    return node;
}

function formatSize(bytes) {
    if (bytes === null || bytes === undefined) {
        return '';
    }
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatDate(ms) {
    return new Date(ms).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
}

function sameName(a, b) {
    return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const FILE_OUTLINE = ['M6 3h8l4 4v14H6z', 'M14 3v4h4'];
const ICON_PATHS = {
    folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
    image: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 2-2 5 5', 'M15 8.5a1.5 1.5 0 1 0 0 .01'],
    video: ['M3 6h13v12H3z', 'M16 10l5-3v10l-5-3'],
    audio: ['M9 18V6l10-2v12', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0', 'M19 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0'],
    pdf: [...FILE_OUTLINE, 'M9 12h6', 'M9 15h6', 'M9 18h3'],
    text: [...FILE_OUTLINE, 'M9 13h6', 'M9 17h6'],
    file: FILE_OUTLINE,
    other: ['M4 8l8-4 8 4v8l-8 4-8-4z', 'M4 8l8 4 8-4', 'M12 12v8'],
    'broken-link': ['M9 15l-1.5 1.5a3 3 0 0 1-4.2-4.2L6 9.5', 'M15 9l1.5-1.5a3 3 0 0 1 4.2 4.2L18 14.5', 'M4 4l16 16'],
};

function icon(kind) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ICON_PATHS[kind] || ICON_PATHS.file) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', d);
        svg.append(path);
    }
    return svg;
}

function toast(message, type = 'info') {
    const node = h('div', { className: `toast ${type}`, text: message });
    el.toasts.append(node);
    setTimeout(() => node.classList.add('leaving'), type === 'error' ? 6000 : 3000);
    setTimeout(() => node.remove(), type === 'error' ? 6400 : 3400);
}

function showScreen(name) {
    el.welcome.classList.toggle('hidden', name !== 'welcome');
    el.workspace.classList.toggle('hidden', name !== 'workspace');
    el.done.classList.toggle('hidden', name !== 'done');
}

function current() {
    return state.items[state.index] || null;
}

function setBusy(busy) {
    state.busy = busy;
    document.body.classList.toggle('busy', busy);
    updateControls();
}

async function chooseFolder() {
    if (state.busy) {
        return;
    }
    releasePreview();
    const res = await api.chooseFolder();
    if (!res.ok) {
        toast(res.error.message, 'error');
        if (current()) {
            showCurrent();
        }
        return;
    }
    if (!res.data) {
        if (current()) {
            showCurrent();
        }
        return;
    }
    loadFolder(res.data);
}

function loadFolder(data) {
    state.root = data.root;
    state.items = data.items.map((item) => ({ ...item, status: 'pending', destination: null }));
    state.subfolders = data.subfolders;
    state.canUndo = data.canUndo;
    state.recent = [];
    state.history = [];
    state.index = -1;
    el.destInput.value = '';
    el.rootPath.textContent = data.root;
    el.rootPath.title = data.root;
    renderHistory();
    renderRecent();
    goToNextActive(-1);
}

function goToNextActive(from) {
    const next = state.items.findIndex((item, i) => i > from && ACTIVE.has(item.status));
    if (next === -1) {
        showDone();
        return;
    }
    goTo(next);
}

function goToPrevActive() {
    for (let i = state.index - 1; i >= 0; i--) {
        if (ACTIVE.has(state.items[i].status)) {
            goTo(i);
            return;
        }
    }
    toast('There are no previous items to review');
}

/**
 * Il campo destinazione mantiene l'ultimo valore: selezionato, così digitando lo si sostituisce
 * e con Invio si ripete lo spostamento nella stessa cartella.
 */
function goTo(index) {
    state.index = index;
    state.destEdited = false;
    showScreen('workspace');
    onDestInput();
    showCurrent();
    el.destInput.focus();
    el.destInput.select();
}

function showDone() {
    releasePreview();
    state.index = -1;
    const count = (status) => state.items.filter((item) => item.status === status).length;
    const skipped = count('skipped') + count('pending');
    const parts = [
        `${count('moved')} moved`,
        `${count('trashed')} sent to Recycle Bin`,
        `${skipped} skipped`,
    ];
    if (count('missing')) {
        parts.push(`${count('missing')} no longer present`);
    }
    el.doneSummary.textContent = `${state.items.length} items: ${parts.join(', ')}.`;
    el.btnReviewSkipped.classList.toggle('hidden', skipped === 0);
    el.btnDoneUndo.classList.toggle('hidden', !state.canUndo);
    showScreen('done');
    updateProgress();
}

function updateProgress() {
    const total = state.items.length;
    const processed = state.items.filter((item) => !ACTIVE.has(item.status)).length;
    const position = state.index >= 0 ? `${state.index + 1} of ${total}` : `${total} items`;
    el.progressText.textContent = `${position} (${processed} sorted)`;
    el.progressFill.style.width = total ? `${(processed / total) * 100}%` : '0';
}

/**
 * Ferma media e iframe: su Windows un file aperto dall'anteprima non può essere spostato né eliminato.
 */
function releasePreview() {
    state.previewToken++;
    for (const media of el.preview.querySelectorAll('video, audio')) {
        media.pause();
        media.removeAttribute('src');
        media.load();
    }
    for (const node of el.preview.querySelectorAll('img, iframe')) {
        node.removeAttribute('src');
    }
    el.preview.replaceChildren();
}

async function showCurrent() {
    const item = current();
    if (!item) {
        return;
    }
    releasePreview();
    const token = state.previewToken;
    updateProgress();
    updateControls();

    el.itemIcon.replaceChildren(icon(item.isDir ? 'folder' : 'file'));
    el.itemName.textContent = item.name;
    el.itemName.title = item.name;
    el.itemMeta.textContent = item.status === 'skipped' ? 'Previously skipped' : '';
    el.preview.append(h('div', { className: 'preview-loading', text: 'Loading preview...' }));

    const res = await api.preview(item.name);
    if (token !== state.previewToken) {
        return;
    }
    el.preview.replaceChildren();
    if (!res.ok) {
        if (res.error.code === 'NOT_FOUND') {
            item.status = 'missing';
            toast(res.error.message, 'error');
            goToNextActive(state.index);
            return;
        }
        el.preview.append(h('div', { className: 'preview-empty', text: `Preview unavailable: ${res.error.message}` }));
        return;
    }
    renderPreview(res.data);
}

function renderMeta(preview) {
    const meta = preview.meta;
    const parts = [];
    if (meta.isLink) {
        parts.push('Link');
    }
    if (preview.kind === 'folder') {
        parts.push(`Folder: ${preview.dirCount} folders, ${preview.fileCount} files`);
    } else if (meta.size !== undefined && meta.size !== null) {
        parts.push(formatSize(meta.size));
    }
    if (meta.mtime) {
        parts.push(`modified ${formatDate(meta.mtime)}`);
    }
    if (current()?.status === 'skipped') {
        parts.push('previously skipped');
    }
    el.itemMeta.textContent = parts.join(' - ');
    el.itemIcon.replaceChildren(icon(preview.kind));
}

function renderPreview(preview) {
    renderMeta(preview);
    switch (preview.kind) {
        case 'folder':
            renderFolder(preview);
            break;
        case 'image': {
            const img = h('img', { className: 'media', src: preview.url, alt: '' });
            img.addEventListener('load', () => {
                el.itemMeta.textContent += ` - ${img.naturalWidth}x${img.naturalHeight}`;
            }, { once: true });
            img.addEventListener('error', () => {
                el.preview.replaceChildren(h('div', { className: 'preview-empty', text: 'Unsupported image format' }));
            }, { once: true });
            el.preview.append(h('div', { className: 'media-wrap checker' }, img));
            break;
        }
        case 'video': {
            const video = h('video', { className: 'media', src: preview.url, controls: '', autoplay: '', loop: '' });
            video.muted = true;
            video.addEventListener('error', () => {
                el.preview.replaceChildren(h('div', { className: 'preview-empty', text: 'Video format not supported by the preview' }));
            }, { once: true });
            el.preview.append(h('div', { className: 'media-wrap' }, video));
            break;
        }
        case 'audio':
            el.preview.append(h('div', { className: 'media-wrap audio' },
                h('div', { className: 'big-icon' }, icon('audio')),
                h('audio', { src: preview.url, controls: '' })));
            break;
        case 'pdf':
            el.preview.append(h('iframe', { className: 'pdf', src: preview.url }));
            break;
        case 'text':
            el.preview.append(h('pre', { className: 'text', text: preview.text }));
            if (preview.truncated) {
                el.preview.append(h('div', { className: 'truncated', text: 'Only the beginning of the file is shown' }));
            }
            break;
        case 'broken-link':
            el.preview.append(h('div', { className: 'preview-empty', text: 'Broken link: the target does not exist' }));
            break;
        default: {
            const fileIcon = preview.icon ? h('img', { className: 'file-icon', src: preview.icon, alt: '' }) : h('div', { className: 'big-icon' }, icon('other'));
            el.preview.append(h('div', { className: 'preview-empty' },
                fileIcon,
                h('div', { text: `No preview for ${preview.meta.ext ? preview.meta.ext + ' files' : 'files without extension'}` })));
        }
    }
}

function renderFolder(preview) {
    if (preview.total === 0) {
        el.preview.append(h('div', { className: 'preview-empty', text: 'The folder is empty' }));
        return;
    }
    const grid = h('div', { className: 'folder-grid' });
    let thumbs = 0;
    for (const entry of preview.entries) {
        let visual;
        if (entry.url && thumbs < MAX_FOLDER_THUMBS) {
            thumbs++;
            visual = h('img', { className: 'thumb', src: entry.url, loading: 'lazy', decoding: 'async', alt: '' });
        } else {
            visual = h('div', { className: 'thumb icon' }, icon(entry.kind));
        }
        grid.append(h('div', { className: 'folder-entry', title: entry.name },
            visual,
            h('div', { className: 'entry-name', text: entry.name }),
            h('div', { className: 'entry-size', text: entry.isDir ? 'folder' : formatSize(entry.size) })));
    }
    el.preview.append(grid);
    if (preview.truncated) {
        el.preview.append(h('div', { className: 'truncated', text: `Showing ${preview.entries.length} of ${preview.total} items` }));
    }
}

function candidateFolders() {
    const item = current();
    return state.subfolders.filter((name) => !(item && item.isDir && sameName(name, item.name)));
}

function onDestInput() {
    const query = el.destInput.value.trim();
    const lower = query.toLowerCase();
    if (query && state.destEdited) {
        const matches = candidateFolders().filter((name) => name.toLowerCase().includes(lower));
        matches.sort((a, b) => {
            const pa = a.toLowerCase().startsWith(lower) ? 0 : 1;
            const pb = b.toLowerCase().startsWith(lower) ? 0 : 1;
            return pa - pb || a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
        });
        state.suggestions = matches.slice(0, MAX_SUGGESTIONS);
    } else {
        state.suggestions = [];
    }
    state.highlighted = -1;
    renderSuggestions();
    validateDestination(query);
}

async function validateDestination(query) {
    const token = ++state.validationToken;
    state.nameProblem = query ? 'pending' : null;
    renderHint();
    if (!query) {
        return;
    }
    const res = await api.validateName(query);
    if (token !== state.validationToken) {
        return;
    }
    state.nameProblem = res.ok ? res.data : res.error.message;
    renderHint();
}

function targetName() {
    if (state.highlighted >= 0) {
        return state.suggestions[state.highlighted];
    }
    return el.destInput.value.trim();
}

function existingFolder(name) {
    return state.subfolders.find((folder) => sameName(folder, name)) || null;
}

function renderHint() {
    const target = targetName();
    const item = current();
    el.destHint.className = 'hint';
    let valid = false;
    if (!target) {
        el.destHint.textContent = 'Type a name: it will be created if it does not exist.';
    } else if (item && sameName(target, item.name)) {
        el.destHint.textContent = item.isDir ? 'A folder cannot be moved into itself' : 'A file with this name already exists';
        el.destHint.classList.add('error');
    } else if (state.highlighted < 0 && state.nameProblem === 'pending') {
        el.destHint.textContent = '...';
    } else if (state.highlighted < 0 && state.nameProblem) {
        el.destHint.textContent = state.nameProblem;
        el.destHint.classList.add('error');
    } else if (existingFolder(target)) {
        el.destHint.replaceChildren('Into ', h('strong', { text: existingFolder(target) }));
        el.destHint.classList.add('ok');
        valid = true;
    } else {
        el.destHint.replaceChildren('New folder will be created: ', h('strong', { text: target }));
        if (state.suggestions.length) {
            el.destHint.append(h('span', { className: 'muted', text: ` (Tab for "${state.suggestions[0]}")` }));
        }
        el.destHint.classList.add('new');
        valid = true;
    }
    el.btnMove.disabled = !valid || state.busy || !item;
}

function renderSuggestions() {
    el.suggestions.replaceChildren();
    if (!state.suggestions.length) {
        el.suggestions.classList.add('hidden');
        return;
    }
    state.suggestions.forEach((name, i) => {
        const li = h('li', { className: i === state.highlighted ? 'active' : '', role: 'option' }, icon('folder'), name);
        li.addEventListener('mousedown', (event) => {
            event.preventDefault();
            el.destInput.value = name;
            onDestInput();
        });
        el.suggestions.append(li);
    });
    el.suggestions.classList.remove('hidden');
}

function moveHighlight(delta) {
    if (!state.suggestions.length) {
        return;
    }
    const count = state.suggestions.length;
    state.highlighted = state.highlighted < 0 ? (delta > 0 ? 0 : count - 1) : (state.highlighted + delta + count) % count;
    renderSuggestions();
    renderHint();
}

function renderRecent() {
    el.recent.replaceChildren();
    const recent = state.recent.filter((name) => existingFolder(name));
    if (!recent.length) {
        return;
    }
    el.recent.append(h('div', { className: 'recent-title', text: 'Recent destinations' }));
    recent.forEach((name, i) => {
        const chip = h('button', { className: 'chip', title: `Alt+${i + 1}` }, h('kbd', { text: String(i + 1) }), name);
        chip.addEventListener('click', () => moveCurrent(name));
        el.recent.append(chip);
    });
}

function rememberRecent(folder) {
    state.recent = [folder, ...state.recent.filter((name) => !sameName(name, folder))].slice(0, MAX_RECENT);
    renderRecent();
}

async function moveCurrent(folderName, onConflict = 'ask') {
    const item = current();
    if (!item || state.busy || !folderName) {
        return;
    }
    setBusy(true);
    releasePreview();
    try {
        const res = await api.move(item.name, folderName, onConflict);
        if (!res.ok) {
            handleActionError(res.error);
            return;
        }
        const data = res.data;
        state.subfolders = data.subfolders;
        state.canUndo = data.canUndo;
        if (data.conflict) {
            setBusy(false);
            const choice = await askConflict(item.name, data.folder, data.suggestedName);
            if (choice === 'rename') {
                await moveCurrent(folderName, 'rename');
            } else {
                showCurrent();
                el.destInput.focus();
            }
            return;
        }
        item.status = 'moved';
        item.destination = data.folder;
        rememberRecent(data.folder);
        el.destInput.value = data.folder;
        const detail = data.renamed ? ` as "${data.destName}"` : '';
        addHistory(`${item.name} -> ${data.folder}${detail}${data.createdFolder ? ' (new folder)' : ''}`, 'move');
        goToNextActive(state.index);
    } finally {
        if (state.busy) {
            setBusy(false);
        }
    }
}

async function trashCurrent() {
    const item = current();
    if (!item || state.busy) {
        return;
    }
    setBusy(true);
    releasePreview();
    try {
        const res = await api.trash(item.name);
        if (!res.ok) {
            handleActionError(res.error);
            return;
        }
        state.subfolders = res.data.subfolders;
        state.canUndo = res.data.canUndo;
        item.status = 'trashed';
        addHistory(`${item.name} -> Recycle Bin`, 'trash');
        renderRecent();
        goToNextActive(state.index);
    } finally {
        setBusy(false);
    }
}

function skipCurrent() {
    const item = current();
    if (!item || state.busy) {
        return;
    }
    item.status = 'skipped';
    goToNextActive(state.index);
}

async function undoLast() {
    if (state.busy || !state.canUndo) {
        return;
    }
    setBusy(true);
    releasePreview();
    try {
        const res = await api.undo();
        if (!res.ok) {
            toast(res.error.message, 'error');
            const reload = await api.reload();
            if (reload.ok) {
                state.canUndo = reload.data.canUndo;
                state.subfolders = reload.data.subfolders;
            }
            if (current()) {
                showCurrent();
            }
            return;
        }
        state.subfolders = res.data.subfolders;
        state.canUndo = res.data.canUndo;
        const index = state.items.findIndex((item) => item.name === res.data.name && item.status === 'moved');
        addHistory(`Undone: ${res.data.name} moved back`, 'undo');
        renderRecent();
        if (index >= 0) {
            state.items[index].status = 'pending';
            state.items[index].destination = null;
            setBusy(false);
            goTo(index);
        } else if (current()) {
            showCurrent();
        }
    } finally {
        if (state.busy) {
            setBusy(false);
        }
    }
}

function handleActionError(error) {
    toast(error.message, 'error');
    const item = current();
    if (error.code === 'NOT_FOUND' && item) {
        item.status = 'missing';
        goToNextActive(state.index);
        return;
    }
    showCurrent();
    el.destInput.focus();
}

function addHistory(text, type) {
    state.history.unshift({ text, type, at: new Date() });
    renderHistory();
}

function renderHistory() {
    el.history.replaceChildren(...state.history.slice(0, 200).map((entry) => h('li', { className: entry.type },
        h('span', { className: 'time', text: entry.at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) }),
        h('span', { text: entry.text }))));
    if (!state.history.length) {
        el.history.append(h('li', { className: 'muted', text: 'No operations yet' }));
    }
}

function updateControls() {
    const hasItem = !!current();
    el.btnSkip.disabled = state.busy || !hasItem;
    el.btnPrev.disabled = state.busy || !hasItem;
    el.btnTrash.disabled = state.busy || !hasItem;
    el.btnReveal.disabled = state.busy || !hasItem;
    el.btnUndo.disabled = state.busy || !state.canUndo;
    renderHint();
}

function openDialog(dialog, focusButton) {
    return new Promise((resolve) => {
        dialog.returnValue = 'cancel';
        dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
        dialog.showModal();
        focusButton.focus();
    });
}

async function askConflict(name, folder, suggestedName) {
    el.conflictText.replaceChildren(
        h('strong', { text: folder }), ' already contains ', h('strong', { text: name }),
        '. You can move it as ', h('strong', { text: suggestedName }), ' without touching the existing one.');
    return openDialog(el.conflict, $('conflict-ok'));
}

$('btn-choose').addEventListener('click', chooseFolder);
$('btn-change').addEventListener('click', chooseFolder);
$('btn-done-change').addEventListener('click', chooseFolder);
$('btn-journal').addEventListener('click', () => api.showJournal());
el.btnMove.addEventListener('click', () => moveCurrent(targetName()));
el.btnSkip.addEventListener('click', skipCurrent);
el.btnPrev.addEventListener('click', goToPrevActive);
el.btnTrash.addEventListener('click', trashCurrent);
el.btnUndo.addEventListener('click', undoLast);
el.btnDoneUndo.addEventListener('click', undoLast);
el.btnReveal.addEventListener('click', () => current() && api.showInFolder(current().name));
el.btnReviewSkipped.addEventListener('click', () => goToNextActive(-1));
el.destInput.addEventListener('input', () => {
    state.destEdited = true;
    onDestInput();
});
el.destInput.addEventListener('blur', () => el.suggestions.classList.add('hidden'));
el.destInput.addEventListener('focus', () => renderSuggestions());

el.destInput.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.altKey) {
        return;
    }
    switch (event.key) {
        case 'ArrowDown':
            event.preventDefault();
            moveHighlight(1);
            break;
        case 'ArrowUp':
            event.preventDefault();
            moveHighlight(-1);
            break;
        case 'Tab':
            if (state.suggestions.length) {
                event.preventDefault();
                el.destInput.value = state.suggestions[state.highlighted >= 0 ? state.highlighted : 0];
                onDestInput();
            }
            break;
        case 'Enter':
            event.preventDefault();
            if (!el.btnMove.disabled) {
                moveCurrent(targetName());
            }
            break;
        case 'Escape':
            if (!el.suggestions.classList.contains('hidden')) {
                el.suggestions.classList.add('hidden');
            } else {
                el.destInput.value = '';
                onDestInput();
            }
            break;
    }
});

document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) {
        return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        chooseFolder();
        return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        undoLast();
        return;
    }
    if (el.workspace.classList.contains('hidden')) {
        return;
    }
    // Mentre si sta scrivendo nel campo destinazione frecce e Canc servono a modificare il testo
    const plainKey = !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey
        && (!state.destEdited || el.destInput.value === '');
    if (plainKey && event.key === 'ArrowRight') {
        event.preventDefault();
        skipCurrent();
    } else if (plainKey && event.key === 'ArrowLeft') {
        event.preventDefault();
        goToPrevActive();
    } else if (plainKey && event.key === 'Delete') {
        event.preventDefault();
        // Tenere premuto Canc non deve svuotare la cartella nel Cestino a raffica
        if (!event.repeat) {
            trashCurrent();
        }
    } else if (event.altKey && /^[1-9]$/.test(event.key)) {
        const recent = state.recent.filter((name) => existingFolder(name));
        const target = recent[Number(event.key) - 1];
        if (target) {
            event.preventDefault();
            moveCurrent(target);
        }
    }
});

// Trascinare un file nella finestra non deve mai farla navigare verso quel file
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => event.preventDefault());

renderHistory();
