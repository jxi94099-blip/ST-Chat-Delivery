const discordId = /^\d{17,20}$/;
const api = 'https://discord.com/api/v10/webhooks/';
const fileTypes = { txt: 'text/plain', html: 'text/html', jsonl: 'application/x-ndjson' };
const maxBytes = 25 * 1024 * 1024 - 32 * 1024;

export const isDiscordId = value => typeof value === 'string' && discordId.test(value);

export function webhookId(input) {
    const match = /^https:\/\/discord\.com\/api\/(?:v\d+\/)?webhooks\/(\d{17,20})\/([\w-]{30,150})\/?$/.exec(input.trim());
    if (!match) throw new Error('请输入 Discord 论坛频道的完整 Webhook 地址。');
    return match[1];
}

export function parsePostLink(input) {
    const match = /^https:\/\/discord\.com\/channels\/(\d{17,20})\/(\d{17,20})(?:\/(\d{17,20}))?\/?$/.exec(input.trim());
    if (!match) throw new Error('请粘贴 Discord 帖子或消息的链接。');
    const [, guildId, threadId, messageId] = match;
    return { guildId, threadId, messageId };
}

export function postLink(receipt) {
    return receipt?.guildId && receipt?.threadId ? `https://discord.com/channels/${receipt.guildId}/${receipt.threadId}` : '';
}

export function validateRequest(data) {
    if (!data || typeof data.webhook !== 'string') throw new Error('请配置 Discord Webhook。');
    webhookId(data.webhook);
    if (data.threadId != null && !isDiscordId(data.threadId)) throw new Error('Discord 帖子 ID 无效。');
    if (data.guildId != null && !isDiscordId(data.guildId)) throw new Error('Discord 服务器 ID 无效。');
    if (data.tagId != null && !isDiscordId(data.tagId)) throw new Error('Discord 论坛标签 ID 无效。');
    if (typeof data.title !== 'string' || !data.title.trim() || typeof data.summary !== 'string') throw new Error('投递标题或说明无效。');
    if (!Array.isArray(data.files) || data.files.length < 1 || data.files.length > 2) throw new Error('投递需要一份正文，可选一份 JSONL。');
    let size = 0;
    for (const [index, file] of data.files.entries()) {
        if (!file || typeof file.name !== 'string' || typeof file.text !== 'string' || !file.text ||
            /[\u0000-\u001f/\\]/.test(file.name) || file.name.length > 240 ||
            !(index === 0 ? /\.(txt|html)$/ : /\.jsonl$/).test(file.name)) throw new Error('投递附件无效。');
        size += new Blob([file.text]).size;
    }
    if (size > maxBytes) throw new Error('附件总大小超过单次投递上限。请缩小楼层范围，或单独保存完整存档。');
}

export async function sendDiscord(data, { fetcher = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    validateRequest(data);
    const hookId = webhookId(data.webhook);
    const token = data.webhook.trim().replace(/\/$/, '').split('/').at(-1);
    const endpoint = `${api}${hookId}/${token}`;
    const fetchOptions = { redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' };
    let guildId = data.guildId;
    if (!guildId) {
        try {
            const response = await fetcher(endpoint, { ...fetchOptions, signal: AbortSignal.timeout(15000) });
            if (!response.ok) return { state: 'failed', retryable: response.status >= 500 || [408, 429].includes(response.status),
                error: `无法读取 Discord Webhook（HTTP ${response.status}）。` };
            guildId = (await response.json()).guild_id;
        } catch {
            return { state: 'failed', retryable: true, error: '无法连接 Discord 来验证 Webhook。' };
        }
        if (!isDiscordId(guildId)) return { state: 'failed', error: '此 Webhook 未关联 Discord 服务器。' };
    }
    const query = new URLSearchParams({ wait: 'true' });
    if (data.threadId) query.set('thread_id', data.threadId);
    const payload = { content: data.summary.slice(0, 1800), allowed_mentions: { parse: [] } };
    if (!data.threadId) {
        payload.thread_name = data.title.trim().replace(/[\r\n]+/g, ' ').slice(0, 100);
        if (data.tagId) payload.applied_tags = [data.tagId];
    }
    const form = new FormData();
    form.append('payload_json', JSON.stringify(payload));
    for (const [index, file] of data.files.entries()) {
        const type = fileTypes[file.name.split('.').at(-1)];
        form.append(`files[${index}]`, new Blob([file.text], { type: `${type};charset=utf-8` }), file.name);
    }
    const pending = { state: 'unknown', guildId, error: 'Discord 发送结果未确认。请打开论坛核对后再决定是否重试。' };
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const response = await fetcher(`${endpoint}?${query}`, {
                ...fetchOptions, method: 'POST', body: form, signal: AbortSignal.timeout(45000),
            });
            if (response.status === 429) {
                const retryAfter = Number((await response.json().catch(() => ({}))).retry_after ?? response.headers.get('Retry-After'));
                if (attempt < 2 && retryAfter > 0 && retryAfter <= 30) {
                    await sleep(Math.ceil(retryAfter * 1000));
                    continue;
                }
                return { state: 'failed', retryable: true, retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
                    error: 'Discord 暂时限流，请稍后再试。' };
            }
            if (response.status >= 500 || response.status === 408) return pending;
            if (!response.ok) {
                const code = (await response.json().catch(() => null))?.code;
                if (code === 40067) return { state: 'failed', error: '此 Discord 论坛要求标签。请在「Discord 连接」填写论坛标签 ID。' };
                return { state: 'failed', error: `Discord 拒绝上传（HTTP ${response.status}）。请检查 Webhook、论坛发帖权限和附件大小。` };
            }
            const message = await response.json();
            if (!isDiscordId(message.id) || !isDiscordId(message.channel_id) || (data.threadId && data.threadId !== message.channel_id)) return pending;
            return { state: 'sent', receipt: { guildId, threadId: message.channel_id, messageId: message.id, webhookId: hookId } };
        } catch {
            return pending;
        }
    }
    return pending;
}
