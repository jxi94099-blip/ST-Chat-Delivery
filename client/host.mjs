import { readArchive } from './archive.mjs';

export const id = 'chat-delivery';
export const pluginPath = `/api/plugins/${id}`;
export const context = () => globalThis.SillyTavern?.getContext?.() ?? globalThis.Luker?.getContext?.();
export const bare = file => String(file ?? '').replace(/\.jsonl$/i, '');
export const archiveKey = (scope, file) => JSON.stringify([scope.kind, scope.owner, bare(file)]);

export function newId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function currentScope(ctx = context()) {
    if (!ctx) return null;
    if (ctx.groupId != null && ctx.groupId !== '') {
        const group = ctx.groups?.find(item => String(item.id) === String(ctx.groupId));
        if (!group) return null;
        return { kind: 'group', owner: String(group.id), name: group.name, current: bare(group.chat_id ?? ctx.chatId), files: group.chats ?? [] };
    }
    const character = ctx.characters?.[ctx.characterId];
    if (!character?.avatar) return null;
    return { kind: 'solo', owner: character.avatar, name: character.name, current: bare(ctx.getCurrentChatId?.() ?? ctx.chatId ?? character.chat), characterId: ctx.characterId };
}

export function scopeKey(scope) {
    return scope ? archiveKey(scope, scope.current) : '';
}

export async function hostJson(path, body, fetcher = fetch) {
    const response = await fetcher(path, {
        method: body === undefined ? 'GET' : 'POST', headers: context()?.getRequestHeaders?.() ?? { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(18000), redirect: 'error',
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data === null) {
        const error = new Error(path.startsWith(pluginPath) && data?.error ? data.error : `酒馆接口响应异常（HTTP ${response.status}）。`);
        error.status = response.status;
        throw error;
    }
    return data;
}

export async function checkVpsConnection(request = hostJson) {
    let health;
    try {
        health = await request(`${pluginPath}/health`);
    } catch (error) {
        if (error.status === 404) {
            throw new Error('当前酒馆未加载「聊天记录投递」VPS 服务端（404）。请在「服务端插件」安装或更新 ST-Chat-Delivery，开启 enableServerPlugins 并重启酒馆后端。', { cause: error });
        }
        if (error.status === 401 || error.status === 403) {
            throw new Error(`酒馆拒绝连接 VPS 服务端（${error.status}）。请重新登录当前酒馆后重试。`, { cause: error });
        }
        throw error;
    }
    if (health?.queue !== true) throw new Error('VPS 插件缺少投递队列接口。请更新服务端插件并重启酒馆后端。');
    return health;
}

export async function listArchives(scope, ctx = context(), request = hostJson) {
    // The helper reads the active chat. Historical lists use Luker's public method or ST's Manage Chat Files route.
    const listed = scope.kind === 'group' ? scope.files : typeof ctx?.getPastCharacterChats === 'function'
        ? await ctx.getPastCharacterChats(scope.characterId)
        : await request('/api/characters/chats', { avatar_url: scope.owner, simple: true });
    if (!Array.isArray(listed)) throw new Error('酒馆未返回存档列表。');
    const files = listed.map(item => bare(typeof item === 'object' && item !== null ? item.file_name ?? item.file_id ?? Object.keys(item)[0] : item));
    return [...new Set([scope.current, ...files].filter(Boolean))];
}

export async function loadArchive(scope, file, { request = hostJson, helper = globalThis.TavernHelper, ctx = context() } = {}) {
    // The host export keeps recoverable metadata and works without switching active chats.
    const exported = await request('/api/chats/export', {
        is_group: scope.kind === 'group', avatar_url: scope.kind === 'solo' ? scope.owner : undefined,
        file: `${file}.jsonl`, exportfilename: `${file}.jsonl`, format: 'jsonl',
    });
    if (typeof exported.result !== 'string') throw new Error('酒馆未返回可导入的 JSONL。');
    const archive = readArchive(exported.result);
    if (archiveKey(scope, file) !== scopeKey(currentScope(ctx)) || typeof helper?.getChatMessages !== 'function') return archive;
    try {
        const live = await helper.getChatMessages('0-{{lastMessageId}}');
        // Keep the preview, attachment and auto cursor on the same saved revision, even during a swipe or edit.
        if (live.length === archive.messages.length && live.every((entry, index) => entry.message === archive.messages[index].text && entry.message_id === index)) {
            archive.messages = archive.messages.map((message, index) => ({ ...message, text: live[index].message, role: live[index].role }));
        }
    } catch { /* Some hosts provide no helper for the current chat. */ }
    return archive;
}
