'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { naturalCompare } = require('./fileops');

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.avif', '.ico', '.jfif']);
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.mkv']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.oga', '.flac', '.m4a', '.aac', '.opus', '.weba']);
const PDF_EXT = new Set(['.pdf']);
const TEXT_EXT = new Set([
    '.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.xml', '.yml', '.yaml', '.ini', '.cfg', '.conf',
    '.toml', '.env', '.html', '.htm', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
    '.php', '.py', '.rb', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs', '.go', '.rs', '.swift', '.sql',
    '.sh', '.bat', '.cmd', '.ps1', '.twig', '.vue', '.svelte', '.srt', '.vtt', '.nfo', '.rtf', '.tex', '.gitignore',
]);
const TEXT_PREVIEW_BYTES = 128 * 1024;
const FOLDER_PREVIEW_LIMIT = 500;

function kindOf(name) {
    const ext = path.extname(name).toLowerCase();
    if (IMAGE_EXT.has(ext)) {
        return 'image';
    }
    if (VIDEO_EXT.has(ext)) {
        return 'video';
    }
    if (AUDIO_EXT.has(ext)) {
        return 'audio';
    }
    if (PDF_EXT.has(ext)) {
        return 'pdf';
    }
    if (TEXT_EXT.has(ext)) {
        return 'text';
    }
    return 'other';
}

/**
 * URL del protocollo interno sorter:// (vedi main.js): accetta solo percorsi relativi alla radice.
 */
function previewUrl(relPath, stat) {
    const encoded = relPath.split(path.sep).map(encodeURIComponent).join('/');
    return `sorter://preview/${encoded}?v=${Math.round(stat.mtimeMs)}`;
}

async function readTextHead(filePath, forceText) {
    const handle = await fs.open(filePath, 'r');
    try {
        const buffer = Buffer.alloc(TEXT_PREVIEW_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, TEXT_PREVIEW_BYTES, 0);
        const bytes = buffer.subarray(0, bytesRead);
        if (bytes.includes(0) && !forceText) {
            return null;
        }
        try {
            // Taglio a fine buffer: un carattere multibyte troncato non deve far scartare il file
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
        } catch {
            if (!forceText) {
                return null;
            }
            return new TextDecoder('windows-1252').decode(bytes);
        }
    } finally {
        await handle.close();
    }
}

async function folderPreview(root, dirPath) {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? naturalCompare(a.name, b.name) : a.isDirectory() ? -1 : 1));

    const dirCount = entries.filter((e) => e.isDirectory()).length;
    const shown = await Promise.all(entries.slice(0, FOLDER_PREVIEW_LIMIT).map(async (entry) => {
        const entryPath = path.join(dirPath, entry.name);
        const info = { name: entry.name, isDir: entry.isDirectory(), size: null, kind: entry.isDirectory() ? 'folder' : kindOf(entry.name) };
        try {
            const stat = await fs.stat(entryPath);
            info.size = stat.isDirectory() ? null : stat.size;
            if (info.kind === 'image') {
                info.url = previewUrl(path.relative(root, entryPath), stat);
            }
        } catch {
            info.broken = true;
        }
        return info;
    }));

    return {
        kind: 'folder',
        entries: shown,
        total: entries.length,
        dirCount,
        fileCount: entries.length - dirCount,
        truncated: entries.length > FOLDER_PREVIEW_LIMIT,
    };
}

async function buildPreview(root, item, getFileIcon) {
    let stat;
    try {
        stat = await fs.stat(item.path);
    } catch {
        return { kind: 'broken-link', meta: { name: item.name, isLink: true } };
    }
    const meta = {
        name: item.name,
        isDir: stat.isDirectory(),
        isLink: item.stat.isSymbolicLink(),
        size: stat.isDirectory() ? null : stat.size,
        mtime: stat.mtimeMs,
        ext: path.extname(item.name).toLowerCase(),
    };

    if (stat.isDirectory()) {
        return { ...(await folderPreview(root, item.path)), meta };
    }

    const kind = kindOf(item.name);
    if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
        return { kind, meta, url: previewUrl(item.name, stat) };
    }

    const text = await readTextHead(item.path, kind === 'text');
    if (text !== null) {
        return { kind: 'text', meta, text, truncated: stat.size > TEXT_PREVIEW_BYTES };
    }

    let icon = null;
    try {
        icon = (await getFileIcon(item.path)).toDataURL();
    } catch {
        // L'icona è solo decorativa
    }
    return { kind: 'other', meta, icon };
}

module.exports = { buildPreview };
