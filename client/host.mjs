import { readArchive } from './archive.mjs';

export const id = 'chat-delivery';
export const pluginPath = `/api/plugins/${id}`;
export const context = () => globalThis.SillyTavern?.getContext?.() ?? globalThis.Luker?.getContext?.();
export const bare = file => String(file ?? '').replace(/\.jsonl$/i, '');
export const archiveKey = (scope, file) => JSON.stringify([scope.kind, scope.owner, bare(file)]);

export function requireVpsHttps(location = globalThis.location) {
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(location?.hostname);
    if (location?.protocol !== 'https:' && !(location?.protocol === 'http:' && loopback)) {
        throw new Error('VPS 转发需要通过 HTTPS 打开酒馆。请切换到酒馆的 HTTPS 地址，再保存或发送。');
    }
}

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

function hostRequest(path, body, fetcher) {
    return fetcher(path, {
        method: body === undefined ? 'GET' : 'POST', headers: context()?.getRequestHeaders?.() ?? { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(18000), redirect: 'error',
    });
}

export async function hostJson(path, body, fetcher = fetch) {
    const response = await hostRequest(path, body, fetcher);
    const data = await response.json().catch(() => null);
    if (!response.ok || data === null) {
        const error = new Error(path.startsWith(pluginPath) && data?.error ? data.error : `酒馆接口响应异常（HTTP ${response.status}）。`);
        error.status = response.status;
        error.code = data?.code;
        throw error;
    }
    return data;
}

async function exportChatJsonl(body, fetcher) {
    const response = await hostRequest('/api/chats/export', body, fetcher);
    const failure = message => Object.assign(new Error(message), { status: response.status });
    if (response.status === 404) throw failure('酒馆找不到这份存档。当前聊天请先保存，或刷新列表确认存档仍在。');
    if (!response.ok) throw failure(`无法导出酒馆存档（HTTP ${response.status}）。`);

    const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    // Luker returns the JSONL attachment directly. SillyTavern and older Luker versions wrap it in JSON.
    if (contentType === 'application/x-ndjson') return response.text();
    if (contentType === 'text/html') throw failure('酒馆返回了网页。请检查登录状态或反向代理的聊天导出路由。');
    const exported = await response.json().catch(() => null);
    if (typeof exported?.result !== 'string') throw failure('酒馆导出接口未返回可导入的 JSONL。');
    return exported.result;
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
    const saved = [...new Set(files.filter(Boolean))];
    if (scope.kind === 'group' && saved.includes(scope.current) && ctx?.chat?.length === 0) {
        // The group registry may include a new chat before its first save. Get returns [] for a missing or empty file.
        const current = await request('/api/chats/group/get', { id: scope.current }).catch(error => error.status === 404 ? [] : null);
        if (Array.isArray(current) && !current.length) return saved.filter(file => file !== scope.current);
    }
    return saved.includes(scope.current) ? [scope.current, ...saved.filter(file => file !== scope.current)] : saved;
}

export async function loadArchive(scope, file, { fetcher = fetch, helper = globalThis.TavernHelper, ctx = context() } = {}) {
    // The host export keeps recoverable metadata and works without switching active chats.
    const jsonl = await exportChatJsonl({
        is_group: scope.kind === 'group', avatar_url: scope.kind === 'solo' ? scope.owner : undefined,
        file: `${file}.jsonl`, exportfilename: `${file}.jsonl`, format: 'jsonl',
    }, fetcher);
    const archive = readArchive(jsonl);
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
