import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendDiscord, validateRequest } from '../client/discord.mjs';

export const info = { id: 'chat-delivery', name: '聊天记录投递', version: '0.1.1', description: 'Discord 聊天存档投递与队列' };

const jobPattern = /^[a-f0-9]{32}$/;
const profilePattern = /^[a-f0-9]{64}$/;
const interrupted = { state: 'unknown', error: '服务端在发送过程中退出。请去 Discord 核对投递结果。' };
let stopQueue;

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
        await rename(staging, file);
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
    let worker;
    let stopping = false;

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
            try {
                const job = await readJob(file);
                if (job?.state !== 'queued') continue;
                await writeJob(file, { state: 'sending' });
                let result;
                try {
                    result = await deliver(job.request);
                } catch {
                    result = interrupted;
                }
                await writeJob(file, result);
            } catch {
                console.error('[聊天记录投递] 读取或保存任务失败。');
            }
        }
    }

    function route(method, path, action) {
        router[method](path, async (request, response) => {
            response.set('Cache-Control', 'no-store');
            const root = request.user?.directories?.root;
            if (typeof root !== 'string' || !root) return response.status(401).json({ error: '请先登录酒馆。' });
            const profile = createHash('sha256').update(root).digest('hex');
            try {
                return await action(request, response, join(storage, profile));
            } catch {
                return response.status(500).json({ error: '无法读写 VPS 投递队列。' });
            }
        });
    }

    route('get', '/health', (_, response) => response.json({ version: info.version, queue: true }));
    route('post', '/jobs', async (request, response, folder) => {
        const { id, delivery } = request.body ?? {};
        if (typeof id !== 'string' || !jobPattern.test(id)) return response.status(400).json({ error: '投递任务 ID 无效。' });
        try {
            validateRequest(delivery);
        } catch (error) {
            return response.status(400).json({ error: error.message });
        }
        const file = join(folder, `${id}.json`);
        if (accepting.has(file)) return response.status(409).json({ error: '服务端正在接收此任务。' });
        accepting.add(file);
        try {
            if (!await readJob(file)) {
                await mkdir(folder, { recursive: true, mode: 0o700 });
                await writeJob(file, { state: 'queued', request: delivery });
                toSend.add(file);
                start();
            }
            return response.status(202).json({ id });
        } finally {
            accepting.delete(file);
        }
    });

    route('get', '/jobs/:id', async (request, response, folder) => {
        const id = request.params.id;
        if (!jobPattern.test(id)) return response.status(400).json({ error: '投递任务 ID 无效。' });
        const file = join(folder, `${id}.json`);
        const job = await readJob(file);
        if (!job) return response.status(404).json({ error: 'VPS 没有这项任务。' });
        return response.json({ state: job.state, receipt: job.receipt, guildId: job.guildId, error: job.error });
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
            if (job?.state === 'sending') await writeJob(file, interrupted);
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
