import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isDiscordId, sendDiscord, validateRequest, webhookId } from '../client/discord.mjs';

export const info = { id: 'chat-delivery', name: '聊天记录投递', version: '0.1.2', description: 'Discord 聊天存档投递与队列' };

const jobPattern = /^[a-f0-9]{32}$/;
const profilePattern = /^[a-f0-9]{64}$/;
const interrupted = { state: 'unknown', error: '服务端在发送过程中退出。请去 Discord 核对投递结果。' };
let stopQueue;
const hash = value => createHash('sha256').update(value).digest('hex');

async function readJob(file) {
    try {
        return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
    }
}

async function writeJob(file, job) {
    const staging = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(staging, JSON.stringify(job), { mode: 0o600 });
        for (let attempt = 0; ; attempt++) {
            try {
                await rename(staging, file);
                break;
            } catch (error) {
                // On Windows an overlapping file read can briefly block replacement.
                if (attempt === 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
                await delay(25 * 2 ** attempt);
            }
        }
    } finally {
        await rm(staging, { force: true });
    }
}

export async function init(router) {
    // Luker passes a host context as its second argument, including a storage API.
    stopQueue = await createQueue(router);
}

export async function createQueue(router, {
    storage = fileURLToPath(new URL('./data/', import.meta.url)),
    deliver = sendDiscord,
} = {}) {
    await mkdir(storage, { recursive: true, mode: 0o700 });
    const toSend = new Set();
    const accepting = new Set();
    const archives = new Map();
    let worker;
    let runningFile;
    let stopping = false;

    function archiveState(folder, digest) {
        if (!digest) return null;
        const key = join(folder, digest);
        if (!archives.has(key)) archives.set(key, { sent: new Map() });
        return archives.get(key);
    }

    function remember(file, job) {
        const meta = job.meta;
        const archive = archiveState(dirname(file), meta?.archive);
        if (!archive) return;
        const id = basename(file, '.json');
        const entry = { id, at: meta.at, signature: meta.signature, hookId: meta.hookId, threadId: meta.threadId };
        if (job.state === 'sent') {
            if (meta.at >= (archive.boundAt ?? 0)) {
                archive.receipt = job.receipt;
                archive.boundAt = meta.at;
            }
            if (meta.at >= (archive.sent.get(meta.signature)?.at ?? 0)) archive.sent.set(meta.signature, entry);
            if (archive.sent.size > 60) {
                const oldest = [...archive.sent.values()].reduce((a, b) => a.at <= b.at ? a : b);
                archive.sent.delete(oldest.signature);
            }
        }
        if (job.state === 'queued' || job.state === 'sending' || job.state === 'unknown') {
            if (meta.at >= (archive.active?.at ?? 0)) archive.active = { ...entry, state: job.state };
        } else if (archive.active?.id === id) archive.active = undefined;
    }

    async function save(file, job) {
        await writeJob(file, job);
        remember(file, job);
    }

    function resultBody(job) {
        return { state: job.state, receipt: job.receipt, guildId: job.guildId ?? job.meta?.guildId,
            error: job.error, retryable: job.retryable, retryAfterMs: job.retryAfterMs };
    }

    async function readReceiptJob(file) {
        const wasRunning = runningFile === file;
        const job = await readJob(file);
        return job?.state === 'sending' && !wasRunning && runningFile !== file ? { ...job, ...interrupted } : job;
    }

    async function resolveJob(folder, id) {
        let file = join(folder, `${id}.json`);
        let job = await readReceiptJob(file);
        if (jobPattern.test(job?.duplicateOf ?? '')) {
            file = join(folder, `${job.duplicateOf}.json`);
            job = await readReceiptJob(file);
        }
        return { file, job };
    }

    function start() {
        if (worker || stopping) return;
        worker = drain().finally(() => {
            worker = null;
            if (toSend.size) start();
        });
    }

    async function drain() {
        while (toSend.size && !stopping) {
            const file = toSend.values().next().value;
            toSend.delete(file);
            runningFile = file;
            try {
                const job = await readJob(file);
                if (job?.state !== 'queued') continue;
                await save(file, { state: 'sending', meta: job.meta });
                let result;
                try {
                    result = await deliver(job.request);
                } catch {
                    result = interrupted;
                }
                await save(file, { ...result, meta: job.meta });
            } catch (error) {
                console.error('[聊天记录投递] 读取或保存任务失败。', error.code ?? error.name);
            } finally {
                runningFile = undefined;
            }
        }
    }

    function route(method, path, action) {
        router[method](path, async (request, response) => {
            response.set('Cache-Control', 'no-store');
            const root = request.user?.directories?.root;
            if (typeof root !== 'string' || !root) return response.status(401).json({ error: '请先登录酒馆。' });
            const profile = hash(root);
            try {
                return await action(request, response, join(storage, profile));
            } catch {
                return response.status(500).json({ error: '无法读写 VPS 投递队列。' });
            }
        });
    }

    route('get', '/health', (_, response) => response.json({ version: info.version, queue: true, archiveDedup: true }));
    route('post', '/jobs', async (request, response, folder) => {
        const { id, delivery, archiveId } = request.body ?? {};
        if (typeof id !== 'string' || !jobPattern.test(id)) return response.status(400).json({ error: '投递任务 ID 无效。' });
        if (archiveId !== undefined && (typeof archiveId !== 'string' || !archiveId.trim() || archiveId.length > 2048)) {
            return response.status(400).json({ error: '聊天存档 ID 无效。' });
        }
        try {
            validateRequest(delivery);
        } catch (error) {
            return response.status(400).json({ error: error.message });
        }
        const file = join(folder, `${id}.json`);
        const digest = archiveId ? hash(archiveId) : undefined;
        const lock = digest ? join(folder, digest) : file;
        if (accepting.has(lock)) return response.status(409).json({ error: 'VPS 正在接收此存档的投递，请稍后重试。', code: 'archive-busy' });
        accepting.add(lock);
        try {
            const previous = await readJob(file);
            if (previous) return response.status(202).json({ id: previous.duplicateOf ?? id });
            const archive = archiveState(folder, digest);
            const hookId = webhookId(delivery.webhook);
            const signature = digest ? hash(JSON.stringify(delivery.files)) : undefined;
            const bound = archive?.receipt;
            if (bound && (bound.webhookId !== hookId || (delivery.threadId && delivery.threadId !== bound.threadId))) {
                return response.status(409).json({ error: '此存档在 VPS 上已绑定其他 Discord 帖子或 Webhook。请使用原连接。', code: 'archive-target' });
            }
            const confirmed = archive?.sent.get(signature);
            if (confirmed) {
                await writeJob(file, { duplicateOf: confirmed.id });
                return response.status(202).json({ id: confirmed.id });
            }
            if (archive?.active) {
                const active = archive.active;
                if (active.hookId !== hookId || (delivery.threadId && delivery.threadId !== active.threadId && !bound)) {
                    return response.status(409).json({ error: '此存档在 VPS 上已有其他 Discord 连接的待确认任务。', code: 'archive-target' });
                }
                if (active.signature === signature) {
                    await writeJob(file, { duplicateOf: active.id });
                    return response.status(202).json({ id: active.id });
                }
                const needsReview = archive.active.state === 'unknown';
                return response.status(409).json({
                    error: needsReview ? '此存档有待核对的 VPS 投递。请先核对原任务。' : '此存档已有投递在处理中，请稍后重试。',
                    code: needsReview ? 'archive-review' : 'archive-busy',
                });
            }
            const actual = bound ? { ...delivery, threadId: bound.threadId, guildId: bound.guildId } : delivery;
            const meta = { archive: digest, signature, at: Date.now(), hookId, threadId: actual.threadId, guildId: actual.guildId };
            await mkdir(folder, { recursive: true, mode: 0o700 });
            await save(file, { state: 'queued', request: actual, meta });
            toSend.add(file);
            start();
            return response.status(202).json({ id });
        } finally {
            accepting.delete(lock);
        }
    });

    route('get', '/jobs/:id', async (request, response, folder) => {
        const id = request.params.id;
        if (!jobPattern.test(id)) return response.status(400).json({ error: '投递任务 ID 无效。' });
        const { job } = await resolveJob(folder, id);
        if (!job) return response.status(404).json({ error: 'VPS 没有这项任务。', code: 'job-not-found' });
        return response.json(resultBody(job));
    });

    route('post', '/jobs/:id/review', async (request, response, folder) => {
        const id = request.params.id;
        if (!jobPattern.test(id) || typeof request.body?.sent !== 'boolean') return response.status(400).json({ error: '核对结果无效。' });
        let { file, job } = await resolveJob(folder, id);
        if (!job) return response.status(404).json({ error: 'VPS 没有这项任务。', code: 'job-not-found' });
        if (job.state === 'queued' || job.state === 'sending') {
            return response.status(409).json({ error: 'VPS 仍在处理此任务，请等待结果。', code: 'archive-busy' });
        }
        if (job.state !== 'unknown') return response.json(resultBody(job));
        const lock = job.meta?.archive ? join(folder, job.meta.archive) : file;
        if (accepting.has(lock)) return response.status(409).json({ error: 'VPS 正在核对此任务，请稍后重试。', code: 'archive-busy' });
        accepting.add(lock);
        try {
            job = await readReceiptJob(file);
            if (job.state !== 'unknown') return response.json(resultBody(job));
            const meta = job.meta;
            const { sent, receipt } = request.body;
            let result;
            if (sent) {
                const { guildId, threadId, messageId, webhookId } = receipt ?? {};
                const expectedGuild = job.guildId ?? meta?.guildId;
                if (!isDiscordId(guildId) || !isDiscordId(threadId) || !isDiscordId(webhookId) ||
                    (messageId !== undefined && !isDiscordId(messageId)) || (meta?.hookId && meta.hookId !== webhookId) ||
                    (meta?.threadId && meta.threadId !== threadId) || (expectedGuild && expectedGuild !== guildId)) {
                    return response.status(400).json({ error: '请核对 Discord 帖子链接和原来的 Webhook。' });
                }
                result = { state: 'sent', receipt: { guildId, threadId, messageId, webhookId }, meta };
            } else {
                result = { state: 'failed', error: '已确认未发送，可以重新投递。', meta };
            }
            await save(file, result);
            return response.json(resultBody(result));
        } finally {
            accepting.delete(lock);
        }
    });

    for (const profile of await readdir(storage, { withFileTypes: true })) {
        if (!profile.isDirectory() || !profilePattern.test(profile.name)) continue;
        const folder = join(storage, profile.name);
        for (const entry of await readdir(folder, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            const file = join(folder, entry.name);
            if (/^[a-f0-9]{32}\.json\.[a-f0-9-]{36}\.tmp$/.test(entry.name)) {
                await rm(file, { force: true });
                continue;
            }
            if (!entry.name.endsWith('.json') || !jobPattern.test(entry.name.slice(0, -5))) continue;
            const job = await readJob(file).catch(() => null);
            if (job?.state === 'queued') toSend.add(file);
            if (job?.state === 'sending') await save(file, { ...interrupted, meta: job.meta });
            else if (job) remember(file, job);
        }
    }
    if (toSend.size) start();
    return async () => {
        stopping = true;
        await worker;
    };
}

export async function exit() {
    await stopQueue?.();
}
