const tagName = '[A-Za-z\\p{L}_][\\p{L}\\p{N}_.:-]*';

export const archiveDefaults = { format: 'txt', attach: false, role: 'all', tags: '', mergeUser: false };

export function readArchive(jsonl) {
    const rows = jsonl.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    if (!rows.length || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error('存档为空或无法读取。');
    }
    const first = rows[0];
    const hasHeader = ('chat_metadata' in first || 'user_name' in first || 'character_name' in first) && !('mes' in first);
    const records = hasHeader ? rows.slice(1) : rows;
    return {
        jsonl,
        integrity: hasHeader ? first.chat_metadata?.integrity : undefined,
        messages: records.map((record, index) => ({
            floor: index + 1,
            role: record.is_system ? 'system' : record.is_user ? 'user' : 'assistant',
            text: typeof record.mes === 'string' ? record.mes : '',
            stamp: typeof record.send_date === 'string' || typeof record.send_date === 'number' ? record.send_date : null,
        })),
    };
}

export function mergeRanges(ranges) {
    const merged = [];
    for (const [first, last] of [...ranges].sort((a, b) => a[0] - b[0])) {
        const previous = merged.at(-1);
        if (previous && first <= previous[1] + 1) previous[1] = Math.max(previous[1], last);
        else merged.push([first, last]);
    }
    return merged;
}

export function selectFloors(input, total) {
    if (!total) return [];
    if (!input.trim()) return [[1, total]];
    const ranges = input.trim().replace(/\s*([-～~至])\s*/g, '-').split(/[,，、;；\s]+/).map(token => {
        const match = /^(\d+)(?:-(\d+|末))?$/.exec(token);
        if (!match) throw new Error('楼层格式无效。请输入如 1,3,10-20 或 10-末。');
        const first = Number(match[1]);
        const last = match[2] === '末' ? total : Number(match[2] ?? first);
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || first > last || last > total) {
            throw new Error(`楼层必须在 1 至 ${total} 之间。`);
        }
        return [first, last];
    });
    return mergeRanges(ranges);
}

export function newFloorRanges(total, record) {
    if (!record.auto || !record.coverage?.length) return [];
    const ranges = [];
    let cursor = record.coverage[0][0];
    for (const [first, last] of record.coverage) {
        if (cursor < first && cursor <= total) ranges.push([cursor, Math.min(first - 1, total)]);
        cursor = Math.max(cursor, last + 1);
    }
    if (cursor <= total) ranges.push([cursor, total]);
    const count = ranges.reduce((sum, [first, last]) => sum + last - first + 1, 0);
    return count >= record.auto.threshold ? ranges : [];
}

export function nextFloors(archive, record) {
    if (record.anchor && anchorAt(archive, record.anchor.floor)?.value !== record.anchor.value) {
        throw new Error('存档的已发楼层位置发生变化。请核对后手动处理。');
    }
    return newFloorRanges(archive.messages.length, record);
}

export function fingerprint(value) {
    // Used only to detect accidental repeats and moved floors, never as authentication.
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let index = 0; index < value.length; index++) {
        const unit = value.charCodeAt(index);
        first = Math.imul(first ^ unit, 0x01000193);
        second = Math.imul(second ^ unit, 0x85ebca6b);
    }
    return `${value.length}:${first >>> 0}:${second >>> 0}`;
}

export function anchorAt(archive, floor) {
    const message = archive.messages[floor - 1];
    if (!message) return null;
    return { floor, value: fingerprint(JSON.stringify([message.role, message.stamp ?? message.text])) };
}

function hiddenTags(input) {
    const names = input.split(/[,，、\s]+/).map(value => value.replace(/^<|>$/g, '').toLowerCase()).filter(Boolean);
    if (names.some(name => !new RegExp(`^${tagName}$`, 'u').test(name))) throw new Error('请用逗号分隔要隐藏的标签名。');
    return new Set(names);
}

function cleanText(text, hidden) {
    const markers = new RegExp(`<!--[\\s\\S]*?(?:-->|$)|<(/?)(${tagName})(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*?>`, 'gu');
    const stack = [];
    let result = '';
    let cursor = 0;
    for (const match of text.matchAll(markers)) {
        const [token, closing, rawName] = match;
        const name = rawName?.toLowerCase();
        if (!name || hidden.has(name)) {
            if (!stack.length) result += text.slice(cursor, match.index);
            cursor = match.index + token.length;
            if (!name || /\/\s*>$/.test(token)) continue;
            if (!closing) stack.push(name);
            else if (stack.at(-1) === name) stack.pop();
        }
    }
    if (!stack.length) result += text.slice(cursor);
    return result.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const htmlEscapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => value.replace(/[&<>"']/g, char => htmlEscapes[char]);

export function floorLabel(ranges) {
    return ranges.map(([first, last]) => first === last ? String(first) : `${first}–${last}`).join('、');
}

function fileStem(name) {
    return Array.from(name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim()).slice(0, 72).join('') || '聊天记录';
}

export function attachmentStem(input) {
    const trimmed = input.trim();
    if (!trimmed) return '';
    const stem = trimmed.replace(/\.(txt|html|jsonl)$/i, '');
    if (!stem || /[<>:"/\\|?*\u0000-\u001f\u007f]|[. ]$/.test(stem) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(stem)) {
        throw new Error('文件名不能包含 / \\ : * ? " < > |、以点或空格结尾，或使用系统保留名称。');
    }
    if (Array.from(stem).length > 72) throw new Error('文件名最多 72 个字符。');
    return stem;
}

export function renameAttachments(delivery, input, keepRange = false) {
    const stem = attachmentStem(input);
    if (!stem) return delivery;
    const files = delivery.files.map(file => ({
        ...file,
        name: stem + (keepRange ? file.name.slice(delivery.stem.length) : file.name.slice(file.name.lastIndexOf('.'))),
    }));
    return { ...delivery, files, signature: fingerprint(JSON.stringify(files)) };
}

export function makeDelivery(title, archive, ranges, options) {
    const hidden = hiddenTags(options.tags);
    const chapters = [];
    for (const [first, last] of ranges) {
        let users = [];
        for (let floor = first; floor <= last; floor++) {
            const message = archive.messages[floor - 1];
            if (message.role === 'system' || (options.role !== 'all' && message.role !== options.role)) continue;
            const text = cleanText(message.text, hidden);
            if (!text) continue;
            if (options.mergeUser && options.role === 'all' && message.role === 'user') {
                users.push({ floor, text });
                continue;
            }
            chapters.push({ floor: users[0]?.floor ?? floor, text: [...users.map(user => user.text), text].join('\n\n') });
            users = [];
        }
        chapters.push(...users);
    }
    if (!chapters.length) return null;
    const label = floorLabel(ranges);
    const chapterName = chapter => `第 ${chapter.floor} 章`;
    const text = `${title}\n${'═'.repeat(32)}\n\n${chapters.map(chapter => `${chapterName(chapter)}\n\n${chapter.text}`).join('\n\n')}\n`;
    const body = options.format === 'html' ? `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark}body{font:1.05rem/1.85 Georgia,"Noto Serif SC",serif;margin:0}main{max-width:44rem;margin:auto;padding:clamp(1rem,6vw,3.5rem)}h1,h2{line-height:1.35}nav{border-block:1px solid;padding-block:1rem}nav ol{columns:2;list-style:none;padding:0}article{margin-block:2.5rem}.text{white-space:pre-wrap;overflow-wrap:anywhere}@media(max-width:30rem){nav ol{columns:1}}
</style></head><body><main><h1>${escapeHtml(title)}</h1>
<nav aria-label="章节目录"><strong>目录</strong><ol>${chapters.map(chapter => `<li><a href="#chapter-${chapter.floor}">${chapterName(chapter)}</a></li>`).join('')}</ol></nav>
${chapters.map(chapter => `<article id="chapter-${chapter.floor}"><h2>${chapterName(chapter)}</h2><div class="text">${escapeHtml(chapter.text)}</div></article>`).join('\n')}
</main></body></html>` : text;
    const stem = fileStem(title);
    const floorSuffix = ranges.length === 1 ? label : `${ranges[0][0]}–${ranges.at(-1)[1]}_选段`;
    const files = [{ name: `${stem}_${floorSuffix}.${options.format}`, text: body }];
    if (options.attach) files.push({ name: `${stem}_完整存档_${archive.messages.length}楼.jsonl`, text: archive.jsonl });
    return { text, files, stem, chapters: chapters.length, label, signature: fingerprint(JSON.stringify(files)), ranges, anchor: anchorAt(archive, ranges.at(-1)[1]) };
}
