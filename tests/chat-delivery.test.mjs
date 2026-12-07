import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { anchorAt, archiveDefaults, makeDelivery, newFloorRanges, nextFloors, readArchive, renameAttachments, selectFloors } from '../client/archive.mjs';
import { sendDiscord, validateRequest } from '../client/discord.mjs';
import { archiveKey, checkVpsConnection, currentScope, listArchives, loadArchive, requireVpsHttps } from '../client/host.mjs';
import { emptyRecord, recordFailure, recordSuccess, shouldRetryVpsReceipt } from '../client/ledger.mjs';
import { createQueue } from '../server/index.mjs';

const user = mes => ({ is_user: true, mes });
const role = mes => ({ is_user: false, mes });
const source = (...messages) => [{ chat_metadata: { integrity: 'sample' } }, ...messages].map(JSON.stringify).join('\n');
const settings = patch => ({ ...archiveDefaults, ...patch });
const guildId = '100000000000000001';
const threadId = '100000000000000002';
const messageId = '100000000000000003';
const hookId = '100000000000000004';
const webhook = `https://discord.com/api/webhooks/${hookId}/${'x'.repeat(40)}`;
const request = { webhook, title: '海上航行', summary: '1–2 楼', files: [{ name: '海上航行.html', text: '<p>海面</p>' }, { name: '海上航行.jsonl', text: source(role('海面')) }] };

test('HTML/TXT share filtering, preserve source floor numbers and attach the untouched archive', () => {
    const jsonl = source(user('先系绳子'), role('甲板<秘密>藏起来<秘密>第二层</秘密>别发</秘密>。<!--注释--> <img src=x onerror=alert(1)>'),
        { is_system: true, is_user: false, mes: '系统提示' }, user('下一楼'), role('第二段'));
    const archive = readArchive(jsonl);
    const ranges = selectFloors('1 - 4', archive.messages.length);
    const delivery = makeDelivery('<标题>', archive, ranges, settings({ format: 'html', attach: true, tags: '<秘密>', mergeUser: true }));
    assert.equal(delivery.chapters, 2);
    assert.deepEqual(delivery.files.map(file => file.name.split('.').at(-1)), ['html', 'jsonl']);
    assert.equal(delivery.files[1].text, jsonl);
    assert.match(delivery.files[0].text, /href="#chapter-1"/);
    assert.match(delivery.files[0].text, /&lt;标题&gt;/);
    assert.match(delivery.files[0].text, /先系绳子\n\n甲板。 &lt;img/);
    assert.match(delivery.files[0].text, /第 4 章/);
    assert.doesNotMatch(delivery.files[0].text, /藏起来|第二层|别发|注释|系统提示|<img/);
    const textOnly = makeDelivery('存档', archive, ranges, settings({ role: 'user', mergeUser: true }));
    assert.equal(textOnly.chapters, 2);
    assert.equal(textOnly.files.length, 1);
    assert.doesNotMatch(textOnly.text, /甲板/);
    assert.equal(makeDelivery('存档', archive, [[3, 3]], settings()), null);
    assert.throws(() => selectFloors('1,9', archive.messages.length), /楼层/);
});

test('续更 uses confirmed floors, fills gaps and detects a shifted anchor', () => {
    const archive = readArchive(source(...Array.from({ length: 8 }, (_, i) => role(`正文 ${i + 1}`))));
    const delivery = makeDelivery('存档', archive, [[2, 3], [6, 6]], settings());
    const pending = { ...delivery, id: 'sample' };
    const original = { ...emptyRecord(), auto: { threshold: 4 }, pending };
    const sent = recordSuccess(original, { guildId, threadId, messageId });
    assert.deepEqual(nextFloors(archive, sent), [[4, 5], [7, 8]]);
    assert.deepEqual(newFloorRanges(6, sent), []);
    assert.deepEqual(newFloorRanges(8, sent), [[4, 5], [7, 8]]);
    assert.deepEqual(nextFloors(archive, { ...sent, auto: { threshold: 5 } }), []);
    const changed = readArchive(source(...Array.from({ length: 8 }, (_, i) => role(`楼层已变化 ${i}`))));
    assert.throws(() => nextFloors(changed, sent), /已发楼层/);
    const recovered = recordSuccess({ ...sent, pending: { ranges: [[4, 5]], signature: 'new', reset: true, anchor: anchorAt(changed, 5) } }, sent.receipt);
    assert.deepEqual(recovered.coverage, [[4, 5]]);
    assert.equal(recovered.anchor.floor, 5);
});

test('custom file names use the selected extensions and automatic deliveries retain the range', () => {
    const jsonl = source(user('风停了。'), role('她走出船舱。'));
    const archive = readArchive(jsonl);
    const generated = makeDelivery('原存档名', archive, [[2, 2]], settings({ format: 'html', attach: true }));
    const named = renameAttachments(generated, ' 海岛日记.txt ');
    assert.deepEqual(named.files.map(file => file.name), ['海岛日记.html', '海岛日记.jsonl']);
    assert.equal(named.files[0].text, generated.files[0].text);
    assert.equal(named.files[1].text, jsonl);
    assert.notEqual(named.signature, generated.signature);
    assert.equal(renameAttachments(generated, ''), generated);
    assert.deepEqual(renameAttachments(generated, '海岛日记', true).files.map(file => file.name), ['海岛日记_2.html', '海岛日记_完整存档_2楼.jsonl']);
    for (const bad of ['海岛/日记', '海岛日记.', 'CON.txt', '.html', '海'.repeat(73)]) {
        assert.throws(() => renameAttachments(generated, bad), /文件名/);
    }
});

test('酒馆 adapter keeps archive scope and uses current helper without changing the raw backup', async () => {
    const ctx = { groupId: 'group-1', groups: [{ id: 'group-1', name: '海岛队', chat_id: '现场', chats: ['历史.jsonl', '现场'] }] };
    const group = currentScope(ctx);
    assert.deepEqual(await listArchives(group, ctx), ['现场', '历史']);
    const jsonl = JSON.stringify({ mes: '海岛', is_user: false });
    const api = async (path, options) => {
        assert.equal(path, '/api/chats/export');
        assert.equal(options.method, 'POST');
        const body = JSON.parse(options.body);
        assert.equal(body.format, 'jsonl');
        assert.equal(body.is_group, true);
        return Response.json({ result: jsonl });
    };
    const helper = { getChatMessages: () => [{ message: '海岛', role: 'assistant', message_id: 0 }] };
    assert.equal((await loadArchive(group, '现场', { ctx, fetcher: api, helper })).jsonl, jsonl);
    const solo = currentScope({ characterId: 0, characters: [{ avatar: '海岛.png', chat: '现场' }] });
    assert.notEqual(archiveKey(solo, '现场'), archiveKey(group, '现场'));
    assert.deepEqual(await listArchives(solo, {}, async (path, body) => {
        assert.equal(path, '/api/characters/chats');
        assert.equal(body.avatar_url, '海岛.png');
        return [{ file_id: '旧档' }, { file_name: '现场.jsonl' }];
    }), ['现场', '旧档']);
    assert.deepEqual(await listArchives(solo, {}, async () => [{ file_id: '旧档' }]), ['旧档']);
    assert.deepEqual(await listArchives(group, { ...ctx, chat: [] }, async (path, body) => {
        assert.equal(path, '/api/chats/group/get');
        assert.deepEqual(body, { id: '现场' });
        return [];
    }), ['历史']);
    await assert.rejects(() => loadArchive(group, '现场', { ctx, fetcher: async () => new Response(null, { status: 404 }) }), /请先保存/);
});

test('Luker NDJSON export can be previewed and reattached without rewriting the file', async () => {
    const jsonl = `${source(user('启航。'), { ...role('潮水退了。'), swipes: ['潮水退了。', '涨潮了。'], swipe_id: 0 })}\n`;
    const ctx = { characterId: 0, characters: [{ avatar: '海岛.png', chat: '当前档' }] };
    const scope = currentScope(ctx);
    const fetcher = async (path, options) => {
        assert.equal(path, '/api/chats/export');
        const body = JSON.parse(options.body);
        assert.equal(body.file, '历史档.jsonl');
        assert.equal(body.avatar_url, '海岛.png');
        assert.equal(body.is_group, false);
        return new Response(jsonl, { headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': 'attachment; filename="archive.jsonl"',
        } });
    };
    const archive = await loadArchive(scope, '历史档', { ctx, fetcher });
    assert.equal(archive.integrity, 'sample');
    assert.equal(archive.messages.length, 2);
    const delivery = makeDelivery('历史档', archive, [[2, 2]], settings({ attach: true }));
    assert.match(delivery.files[0].text, /潮水退了。/);
    assert.doesNotMatch(delivery.files[0].text, /启航。|涨潮了。/);
    assert.equal(delivery.files[1].text, jsonl);
    const htmlResponse = async () => new Response('<!doctype html><title>Login</title>', { headers: { 'Content-Type': 'text/html' } });
    await assert.rejects(() => loadArchive(scope, '历史档', { ctx, fetcher: htmlResponse }), /返回了网页/);
});

test('Discord uses forum creation first and returns both attachments to the same thread on续更', async () => {
    const calls = [];
    const fetcher = async (url, options) => {
        calls.push({ url: new URL(url), options });
        return Response.json(options.method === 'POST' ? { id: messageId, channel_id: threadId } : { guild_id: guildId });
    };
    const tagId = '100000000000000005';
    const first = await sendDiscord({ ...request, tagId }, { fetcher });
    assert.deepEqual(first, { state: 'sent', receipt: { guildId, threadId, messageId, webhookId: hookId } });
    const upload = calls[1];
    const { thread_name, allowed_mentions, applied_tags } = JSON.parse(upload.options.body.get('payload_json'));
    assert.equal(thread_name, request.title);
    assert.deepEqual(allowed_mentions.parse, []);
    assert.deepEqual(applied_tags, [tagId]);
    assert.equal(upload.url.searchParams.get('wait'), 'true');
    assert.equal(upload.options.body.get('files[0]').name, request.files[0].name);
    assert.equal(await upload.options.body.get('files[1]').text(), request.files[1].text);
    await sendDiscord({ ...request, guildId, threadId, tagId }, { fetcher });
    assert.equal(calls[2].url.searchParams.get('thread_id'), threadId);
    assert.equal(JSON.parse(calls[2].options.body.get('payload_json')).thread_name, undefined);
    assert.equal(JSON.parse(calls[2].options.body.get('payload_json')).applied_tags, undefined);
    assert.throws(() => validateRequest({ ...request, webhook: webhook.replace('discord.com', 'example.test') }), /Webhook/);
});

test('temporary Discord failures back off only when Discord could not have accepted the upload', async () => {
    const unavailable = await sendDiscord(request, { fetcher: async () => new Response(null, { status: 503 }) });
    const first = recordFailure(emptyRecord(), unavailable, 100000);
    assert.equal(first.retryAt, 130000);
    const rateLimited = await sendDiscord({ ...request, guildId, threadId }, {
        fetcher: async () => Response.json({ retry_after: 90 }, { status: 429 }),
    });
    assert.equal(recordFailure(first, rateLimited, 130000).retryAt, 220000);
    const tagRequired = await sendDiscord({ ...request, guildId }, {
        fetcher: async () => Response.json({ code: 40067 }, { status: 400 }),
    });
    assert.match(tagRequired.error, /论坛标签 ID/);
    assert.equal(recordFailure(first, tagRequired).retryAt, undefined);
});

test('remote VPS pages require HTTPS and unavailable receipts reach manual review', () => {
    requireVpsHttps(new URL('https://tavern.example/'));
    for (const hostname of ['localhost', '127.0.0.1', '[::1]']) requireVpsHttps(new URL(`http://${hostname}:8000/`));
    assert.throws(() => requireVpsHttps(new URL('http://tavern.example/')), /HTTPS/);
    const pending = { since: 5000 };
    assert.equal(shouldRetryVpsReceipt(pending, { status: 404, code: 'job-not-found' }, 34999), true);
    assert.equal(shouldRetryVpsReceipt(pending, { status: 404, code: 'job-not-found' }, 35000), false);
    for (const error of [{ status: 404 }, { status: 200 }, new Error('timeout')]) {
        assert.equal(shouldRetryVpsReceipt(pending, error, 124999), true);
        assert.equal(shouldRetryVpsReceipt(pending, error, 125000), false);
    }
});

test('Discord retries explicit rate limits but never retries a potentially accepted upload', async () => {
    let posts = 0;
    const result = await sendDiscord({ ...request, guildId, threadId }, {
        sleep: async () => {},
        fetcher: async () => {
            posts++;
            if (posts === 1) return Response.json({ retry_after: 0.1 }, { status: 429 });
            throw new TypeError('connection dropped after send');
        },
    });
    assert.equal(posts, 2);
    assert.equal(result.state, 'unknown');
});

function fakeRouter() {
    const handlers = {};
    const router = { get: (path, fn) => { handlers[`get ${path}`] = fn; }, post: (path, fn) => { handlers[`post ${path}`] = fn; } };
    async function call(route, { root, ...request } = {}) {
        const response = { code: 200, set() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
        await handlers[route]({ user: root ? { directories: { root } } : undefined, ...request }, response);
        return response;
    }
    return { router, call };
}

async function temporaryPluginDirectory(t) {
    const testDirectory = dirname(fileURLToPath(import.meta.url));
    const storage = await mkdtemp(join(testDirectory, '.queue-test-'));
    t.after(async () => {
        assert.equal(dirname(resolve(storage)), testDirectory);
        await rm(storage, { recursive: true, force: true });
    });
    return storage;
}

test('installed plugin registers its health route when Luker passes a host storage API', async t => {
    const root = await temporaryPluginDirectory(t);
    const packagePath = new URL('../package.json', import.meta.url);
    const { main, version } = JSON.parse(await readFile(packagePath, 'utf8'));
    for (const file of [main, 'client/discord.mjs']) {
        const destination = join(root, file);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(new URL(`../${file}`, import.meta.url), destination);
    }
    const plugin = await import(pathToFileURL(join(root, main)));
    const { router, call } = fakeRouter();
    await plugin.init(router, Object.freeze({
        host: { name: 'luker', version: '2.10.0' },
        storage: Object.freeze({ isInitialized: () => true }),
    }));
    try {
        const response = await call('get /health', { root: 'alice' });
        assert.equal(response.code, 200);
        assert.deepEqual(response.body, { version, queue: true, archiveDedup: true });
    } finally {
        await plugin.exit();
    }
});

test('VPS shares a receipt for the same archive and reuses its thread after a restart', async t => {
    const storage = await temporaryPluginDirectory(t);
    const { router, call } = fakeRouter();
    const root = 'alice';
    const ids = ['a', 'b', 'c', 'd', 'e'].map(char => char.repeat(32));
    const archiveId = '["solo","avatar.png","读档"]';
    const receipt = { guildId, threadId, messageId, webhookId: hookId };
    const uploads = [];
    let releaseFirst;
    const paused = new Promise(resolve => { releaseFirst = resolve; });
    const config = { storage, deliver: async delivery => {
        uploads.push(delivery.threadId);
        await paused;
        return { state: 'sent', receipt };
    } };
    const post = (id, delivery = request) => call('post /jobs', { root, body: { id, delivery, archiveId } });
    const get = id => call('get /jobs/:id', { root, params: { id } });
    let stop = await createQueue(router, config);
    try {
        const [first, contender] = await Promise.all([post(ids[0]), post(ids[1])]);
        const second = contender.code === 409 ? await post(ids[1]) : contender;
        assert.equal(first.code, 202);
        assert.equal(second.code, 202);
        assert.equal(second.body.id, first.body.id);
        const wrongWebhook = webhook.replace(hookId, '100000000000000009');
        assert.equal((await post(ids[2], { ...request, webhook: wrongWebhook })).body.code, 'archive-target');
        const next = { ...request, files: [{ name: '续篇.txt', text: '风平浪静' }] };
        assert.equal((await post(ids[3], next)).body.code, 'archive-busy');
        releaseFirst();
        await stop();
        assert.deepEqual((await get(ids[1])).body.receipt, receipt);
        assert.deepEqual(uploads, [undefined]);
        stop = await createQueue(router, config);
        assert.equal((await post(ids[4])).body.id, first.body.id);
        assert.equal((await post(ids[3], next)).body.id, ids[3]);
        await waitForState(get, ids[3], 'sent');
        assert.deepEqual(uploads, [undefined, threadId]);
    } finally {
        releaseFirst();
        await stop();
    }
});

async function waitForState(get, id, state) {
    for (let attempt = 0; attempt < 80; attempt++) {
        const response = await get(id);
        if (response.body?.state === state) return;
        await wait(10);
    }
    assert.equal((await get(id)).body?.state, state);
}

test('VPS review records one outcome for an uncertain delivery and releases its archive', async t => {
    const storage = await temporaryPluginDirectory(t);
    const { router, call } = fakeRouter();
    const root = 'alice';
    const jobId = 'f'.repeat(32);
    const post = (id, delivery = request) => call('post /jobs', { root, body: { id, delivery, archiveId: 'archive' } });
    const get = id => call('get /jobs/:id', { root, params: { id } });
    const review = (body, account = root) => call('post /jobs/:id/review', { root: account, body, params: { id: jobId } });
    const posts = [];
    const receipt = { guildId, threadId, messageId, webhookId: hookId };
    const stop = await createQueue(router, { storage, deliver: async delivery => {
        posts.push(delivery.threadId);
        return posts.length === 1 ? { state: 'unknown', guildId } : { state: 'sent', receipt };
    } });
    try {
        assert.equal((await post(jobId)).code, 202);
        await waitForState(get, jobId, 'unknown');
        assert.equal((await review({ sent: true, receipt }, 'bob')).body.code, 'job-not-found');
        assert.equal((await review({ sent: true, receipt: { ...receipt, guildId: '100000000000000009' } })).code, 400);
        assert.equal((await review({ sent: true, receipt })).body.state, 'sent');
        assert.equal((await review({ sent: false })).body.state, 'sent');
        const nextId = 'e'.repeat(32);
        assert.equal((await post(nextId, { ...request, files: [{ name: '续篇.txt', text: '下一章' }] })).code, 202);
        await waitForState(get, nextId, 'sent');
        assert.deepEqual(posts, [undefined, threadId]);
    } finally {
        await stop();
    }
});

test('VPS connection check distinguishes a missing server plugin from a login failure', async () => {
    const fail = status => async path => {
        assert.equal(path, '/api/plugins/chat-delivery/health');
        throw Object.assign(new Error('API error'), { status });
    };
    await assert.rejects(() => checkVpsConnection(fail(404)), /未加载.*VPS 服务端.*重启/);
    await assert.rejects(() => checkVpsConnection(fail(403)), /重新登录/);
    await assert.rejects(() => checkVpsConnection(async () => ({})), /缺少投递队列接口/);
    assert.deepEqual(await checkVpsConnection(async () => ({ queue: true })), { queue: true });
});

test('VPS persists queue jobs across shutdown, prevents replays and isolates accounts', async t => {
    const storage = await temporaryPluginDirectory(t);
    const firstId = '1'.repeat(32);
    const secondId = '2'.repeat(32);
    const interruptedId = '3'.repeat(32);
    const root = 'alice';
    const { router, call } = fakeRouter();
    const receipt = { threadId, guildId, messageId, webhookId: hookId };
    const uploads = [];
    let unblock;
    let stopQueue;
    const paused = new Promise(resolve => { unblock = resolve; });
    try {
        stopQueue = await createQueue(router, { storage, deliver: async item => { uploads.push(item.title); await paused; return { state: 'sent', receipt }; } });
        assert.equal((await call('get /health')).code, 401);
        assert.equal((await call('post /jobs', { root, body: { id: firstId, delivery: request } })).code, 202);
        assert.equal((await call('post /jobs', { root, body: { id: secondId, delivery: { ...request, title: '续篇' } } })).code, 202);
        assert.equal((await call('get /jobs/:id', { root: 'bob', params: { id: firstId } })).code, 404);
        const stop = stopQueue();
        unblock();
        await stop;
        assert.deepEqual(uploads, [request.title]);
        const profile = (await readdir(storage))[0];
        const saved = await readFile(join(storage, profile, `${firstId}.json`), 'utf8');
        assert.doesNotMatch(saved, /webhooks|海上航行/);
        await writeFile(join(storage, profile, `${interruptedId}.json`), '{"state":"sending"}');
        stopQueue = await createQueue(router, { storage, deliver: async item => { uploads.push(item.title); return { state: 'sent', receipt }; } });
        assert.equal((await call('get /jobs/:id', { root, params: { id: interruptedId } })).body.state, 'unknown');
        await waitForState(id => call('get /jobs/:id', { root, params: { id } }), secondId, 'sent');
        assert.equal((await call('post /jobs', { root, body: { id: firstId, delivery: request } })).code, 202);
        assert.deepEqual(uploads, [request.title, '续篇']);
    } finally {
        unblock();
        await stopQueue?.();
    }
});
