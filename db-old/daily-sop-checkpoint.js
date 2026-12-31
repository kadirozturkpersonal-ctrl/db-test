const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

function writeJsonAtomic(filename, value) {
    const directory = path.dirname(filename);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = `${filename}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try {
            fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temporary, filename);
        renamed = true;
        // Windows does not support opening a directory this way. There the
        // independent, flushed checkpoint copy also covers a lost rename.
        if (process.platform !== 'win32') {
            const fd = fs.openSync(directory, 'r');
            try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        }
    } finally {
        if (!renamed) {
            try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
    }
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function readCopy(filename, date) {
    let raw;
    try { raw = fs.readFileSync(filename, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch (error) {
        if (error instanceof SyntaxError) return { corrupt: true };
        throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { corrupt: true };
    const { integrity, ...value } = parsed;
    const validFormat = value.version === 1 || (value.version === 2 && integrity === digest(value));
    if (!validFormat || !/^\d{4}-\d{2}-\d{2}$/.test(value.date) ||
        typeof value.runId !== 'string' || !value.runId.trim() || !Number.isFinite(Date.parse(value.startedAt)) ||
        !Array.isArray(value.results) || value.results.some(row => !row || !/^\d{1,8}\/\d{2}$/.test(row.applicationNumber) ||
            !['found', 'no_info'].includes(row.type) || (row.changed != null && typeof row.changed !== 'boolean')) ||
        new Set(value.results.map(row => row.applicationNumber)).size !== value.results.length) return { corrupt: true };
    return value.date === date ? { value: parsed } : {};
}

function readCheckpoint(filename, date, { quarantine = false, onCorrupt = () => {} } = {}) {
    if (!filename) return null;
    for (const copy of [filename, `${filename}.bak`]) {
        const result = readCopy(copy, date);
        if (result.corrupt) {
            // Preserve the original bytes for diagnosis. Only the owning
            // scanner quarantines files; failure reporting is read-only.
            if (quarantine) fs.renameSync(copy, `${copy}.corrupt-${randomUUID()}`);
            onCorrupt(copy === filename ? 'primary' : 'backup');
        }
        if (result.value) return result.value;
    }
    return null;
}

function writeCheckpoint(filename, value) {
    const previous = readCopy(filename, value.date).value;
    // Never rotate a zero-filled, foreign-day or malformed file over a good backup.
    if (previous && previous.runId === value.runId) writeJsonAtomic(`${filename}.bak`, previous);
    const payload = { ...value, version: 2 };
    writeJsonAtomic(filename, { ...payload, integrity: digest(payload) });
}

module.exports = { writeJsonAtomic, readCheckpoint, writeCheckpoint };
