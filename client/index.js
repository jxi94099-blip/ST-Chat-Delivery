import { anchorAt, archiveDefaults, attachmentStem, floorLabel, makeDelivery, newFloorRanges, nextFloors, renameAttachments, selectFloors } from './archive.mjs';
import { isDiscordId, parsePostLink, postLink, sendDiscord, validateRequest, webhookId } from './discord.mjs';
import { archiveKey, bare, checkVpsConnection, context, currentScope, hostJson, id, listArchives, loadArchive, newId, pluginPath, requireVpsHttps, scopeKey } from './host.mjs';
import { emptyRecord, openLedger, recordFailure, recordSuccess, saveRecord, shouldRetryVpsReceipt } from './ledger.mjs';

function make(tag, label) {
    const node = document.createElement(tag);
    if (label) node.textContent = label;
    return node;
}

function formatControls(prefix = '') {
    return `<label>发送内容<select data-cd="${prefix}role"><option value="all">User 和角色</option><option value="user">仅 User</option><option value="assistant">仅角色</option></select></label>
    <label>正文格式<select data-cd="${prefix}format"><option value="txt">TXT</option><option value="html">HTML</option></select></label>
    <label>隐藏标签块<input data-cd="${prefix}tags" placeholder="用逗号分隔标签名" spellcheck="false"></label>`;
}

function attachmentControls(prefix = '') {
    return `<label class="cd-check"><input type="checkbox" data-cd="${prefix}merge-user"> 把 User 楼层并入章节</label>
    <label class="cd-check"><input type="checkbox" data-cd="${prefix}attach"> 同时附上完整酒馆存档（JSONL）</label>`;
}

function mount() {
    const ctx = context();
    const menu = document.querySelector('#extensionsMenu');
    if (!ctx || !menu) return false;
    if (document.getElementById(id)) return true;
    const ledger = openLedger(ctx);
    const dialog = make('dialog');
    dialog.id = id;
    dialog.setAttribute('aria-labelledby', `${id}-title`);
    dialog.innerHTML = `
<header><h2 id="${id}-title">聊天记录投递</h2><button type="button" data-cd="close" aria-label="关闭">关闭</button></header>
<p data-cd="status" class="cd-status" role="status" aria-live="polite"></p>
<details class="cd-block" data-cd="connection"><summary>Discord 连接</summary>
  <div class="cd-grid"><label>发送方式<select data-cd="mode"><option value="browser">浏览器直连</option><option value="vps">VPS 转发</option></select></label>
  <label>论坛 Webhook<input type="password" data-cd="webhook" autocomplete="off" spellcheck="false" placeholder="https://discord.com/api/webhooks/…"></label>
  <label>论坛标签 ID（可选）<input data-cd="tag-id" inputmode="numeric" maxlength="20" placeholder="用于首次建帖"></label></div>
  <p class="cd-note">每份存档首次投递时在这个论坛建帖。</p><button type="button" data-cd="save-connection">保存连接</button>
</details>
<section class="cd-block"><div class="cd-line"><h3 data-cd="scope">存档</h3><button type="button" data-cd="refresh">刷新</button><button type="button" data-cd="all">全选</button></div>
  <div data-cd="archives" class="cd-archives"></div>
</section>
<fieldset class="cd-block" data-cd="options"><legend>本次投递</legend>
  <div class="cd-grid">
    <label>楼层<input data-cd="floors" placeholder="全部，或 1,3,10-20" aria-describedby="${id}-floor-note"></label>
    ${formatControls()}
  </div>
  <p class="cd-note" id="${id}-floor-note">第一条消息算第 1 楼。批量投递按同样的范围逐份检查。</p>
  ${attachmentControls()}
  <button type="button" data-cd="preview">生成预览</button>
</fieldset>
<section class="cd-block" data-cd="draft" hidden><h3>待投递内容</h3>
  <p class="cd-note">附件文件名可留空。填写后，正文和 JSONL 使用同一名称，各自保留扩展名。</p>
  <div data-cd="draft-list"></div><button type="button" data-cd="send">投递到 Discord</button>
</section>
<section class="cd-block" data-cd="automatic" aria-labelledby="${id}-automatic-title" hidden><h3 id="${id}-automatic-title">自动续更</h3><p data-cd="auto-description"></p>
  <div class="cd-grid"><label class="cd-check"><input type="checkbox" data-cd="auto"> 启用自动续更</label>
  <label>累计新增楼数<input type="number" min="1" max="1000000" step="1" value="20" data-cd="threshold"></label>
  <label>续更文件名前缀<input data-cd="auto-name" placeholder="留空使用存档名" spellcheck="false"></label>
  ${formatControls('auto-')}</div>
  ${attachmentControls('auto-')}
  <button type="button" data-cd="save-auto">保存续更设置</button>
  <p class="cd-note">以上格式和筛选只用于此存档的自动续更。</p>
</section>`;
    document.body.append(dialog);
    const refs = Object.fromEntries([...dialog.querySelectorAll('[data-cd]')].map(node => [node.dataset.cd, node]));
    const setStatus = text => { refs.status.textContent = text; };
    let scope;
    let files = [];
    let selected = new Set();
    let draft = [];
    let working = false;
    let refreshAfterWork = false;
    let vpsCheckedUntil = 0;

    function clearDraft() {
        draft = [];
        refs.draft.hidden = true;
        refs['draft-list'].replaceChildren();
    }

    async function task(action, visible = true) {
        if (working) {
            if (action === refresh) refreshAfterWork = true;
            return;
        }
        working = true;
        dialog.setAttribute('aria-busy', 'true');
        try {
            if (navigator.locks) await navigator.locks.request(ledger.key, { ifAvailable: !visible }, lock => lock && action());
            else await action();
        } catch (error) {
            if (visible) setStatus(error.message || '操作失败。');
        } finally {
            working = false;
            dialog.removeAttribute('aria-busy');
            if (refreshAfterWork) {
                refreshAfterWork = false;
                if (dialog.open) queueMicrotask(() => void task(refresh));
            }
        }
    }

    function options(prefix = '') {
        return { format: refs[`${prefix}format`].value, role: refs[`${prefix}role`].value,
            tags: refs[`${prefix}tags`].value.trim(), attach: refs[`${prefix}attach`].checked, mergeUser: refs[`${prefix}merge-user`].checked };
    }

    function fillOptions(value, prefix = '') {
        const config = { ...archiveDefaults, ...value };
        refs[`${prefix}format`].value = config.format;
        refs[`${prefix}role`].value = config.role;
        refs[`${prefix}tags`].value = config.tags;
        refs[`${prefix}attach`].checked = config.attach;
        refs[`${prefix}merge-user`].checked = config.mergeUser;
    }

    function availableRecord(state, key) {
        const record = state.records[key];
        return record && !record.moved ? record : emptyRecord();
    }

    function move(state, oldKey, newKey) {
        if (oldKey === newKey || state.records[newKey]?.receipt || state.records[newKey]?.pending) return;
        const old = state.records[oldKey];
        if (!old || old.moved) return;
        saveRecord(state, newKey, old);
        saveRecord(state, oldKey, { moved: true });
        ledger.write(state);
    }

    function recordFor(state, scope, file, integrity) {
        const key = archiveKey(scope, file);
        if (!state.records[key] && integrity) {
            const matches = Object.entries(state.records).filter(([oldKey, record]) => {
                const [kind, owner, oldFile] = JSON.parse(oldKey);
                return kind === scope.kind && owner === scope.owner && record.integrity === integrity && !files.includes(oldFile);
            });
            if (matches.length === 1) move(state, matches[0][0], key);
        }
        return availableRecord(state, key);
    }

    function receiptLink(receipt, text = '打开帖子') {
        const url = postLink(receipt);
        if (!url) return null;
        const link = make('a', text);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        return link;
    }

    function drawArchives() {
        const state = ledger.read();
        refs.archives.replaceChildren();
        refs.all.disabled = !files.length;
        refs.all.textContent = selected.size >= files.length && files.length ? '取消全选' : '全选';
        refs.preview.disabled = !selected.size;
        if (!scope || !files.length) refs.archives.append(make('p', '打开角色或群聊后选择存档。'));
        for (const file of files) {
            const key = archiveKey(scope, file);
            const row = make('div');
            row.className = 'cd-archive';
            const label = make('label');
            const checkbox = make('input');
            checkbox.type = 'checkbox';
            checkbox.checked = selected.has(file);
            checkbox.addEventListener('change', () => {
                if (checkbox.checked) selected.add(file);
                else selected.delete(file);
                clearDraft();
                refs.all.textContent = selected.size === files.length ? '取消全选' : '全选';
                refs.preview.disabled = !selected.size;
                drawAuto();
            });
            label.append(checkbox, make('span', file === scope.current ? `${file}（当前）` : file));
            row.append(label);
            const record = availableRecord(state, key);
            const info = make('div');
            info.className = 'cd-note cd-line';
            if (record.pending) {
                const pending = record.pending;
                info.append(make('span', pending.notice || (pending.mode === 'vps' ? '等待 VPS 回执' : '正在确认发送结果')));
                if (pending.check) {
                    const check = make('button', '核对发送结果');
                    check.type = 'button';
                    check.addEventListener('click', () => void task(() => review(key)));
                    info.append(check);
                }
            } else if (record.failure) info.append(make('span', `${record.failure}${record.auto && record.retryAt ? ` 下次检查 ${new Date(record.retryAt).toLocaleTimeString()}。` : ''}`));
            else if (record.receipt) info.append(make('span', `已发 ${floorLabel(record.coverage)} 楼${record.auto ? ` · 每 ${record.auto.threshold} 楼续更` : ''}`));
            else info.append(make('span', '未投递'));
            const link = receiptLink(record.receipt);
            if (link) info.append(link);
            row.append(info);
            refs.archives.append(row);
        }
        drawAuto();
    }

    function drawAuto() {
        const file = [...selected][0];
        const key = scope && file && selected.size === 1 ? archiveKey(scope, file) : '';
        const record = key ? availableRecord(ledger.read(), key) : null;
        refs.automatic.hidden = !record?.receipt;
        if (!record?.receipt) {
            delete refs.automatic.dataset.key;
            return;
        }
        const saved = JSON.stringify(record.auto ?? null);
        if (refs.automatic.dataset.key === key && refs.automatic.dataset.saved === saved) return;
        refs.automatic.dataset.key = key;
        refs.automatic.dataset.saved = saved;
        refs['auto-description'].textContent = file;
        refs.auto.checked = Boolean(record.auto);
        refs.threshold.value = record.auto?.threshold ?? 20;
        refs['auto-name'].value = record.auto?.attachmentName ?? '';
        fillOptions(record.auto?.options ?? options(), 'auto-');
    }

    async function refresh() {
        const previous = scopeKey(scope);
        scope = currentScope();
        const captured = scopeKey(scope);
        files = [];
        clearDraft();
        if (!scope) {
            selected.clear();
            refs.scope.textContent = '存档';
            drawArchives();
            return;
        }
        refs.scope.textContent = `${scope.name || '当前聊天'}的存档`;
        setStatus('正在读取酒馆存档…');
        files = await listArchives(scope);
        if (captured !== scopeKey(currentScope())) {
            scope = null;
            files = [];
            drawArchives();
            setStatus('当前聊天已切换，请刷新存档列表。');
            return;
        }
        const currentSaved = files.includes(scope.current);
        selected = previous === captured ? new Set([...selected].filter(file => files.includes(file))) : new Set(currentSaved ? [scope.current] : []);
        drawArchives();
        setStatus(scope.current && !currentSaved ? '当前聊天尚未有可导出的存档。保存聊天后再刷新列表。' : '');
    }

    function drawDraft() {
        refs['draft-list'].replaceChildren();
        for (const item of draft) {
            const details = make('details');
            const summary = make('summary');
            summary.textContent = draftLabel(item);
            details.append(summary);
            const row = make('div');
            row.className = 'cd-preview-item';
            row.append(details);
            if (!item.error) {
                if (item.reset) details.append(make('p', '已发楼层位置发生变化。本次发送成功后从所选范围重新记录续更进度。'));
                const link = receiptLink(item.record.receipt, '目标帖子');
                if (link) details.append(link);
                const body = item.delivery.files[0];
                if (body.name.endsWith('.html')) {
                    const frame = make('iframe');
                    frame.setAttribute('sandbox', '');
                    frame.title = `${item.file}的 HTML 预览`;
                    details.addEventListener('toggle', () => { if (details.open && !frame.hasAttribute('srcdoc')) frame.srcdoc = body.text; });
                    details.append(frame);
                } else details.append(make('pre', body.text));
                const field = make('label', '附件文件名');
                field.className = 'cd-filename';
                const input = make('input');
                input.type = 'text';
                input.spellcheck = false;
                input.placeholder = '留空使用默认名称';
                input.setAttribute('aria-label', `${item.file}的附件文件名`);
                const notice = make('p');
                notice.className = 'cd-note';
                notice.setAttribute('role', 'status');
                let renameTimer;
                item.updateFilename = () => {
                    clearTimeout(renameTimer);
                    if (item.nameValue === input.value) return;
                    item.nameValue = input.value;
                    try {
                        item.delivery = renameAttachments(item.originalDelivery, input.value);
                        item.duplicate = !item.reset && item.record.signatures.includes(item.delivery.signature);
                        input.removeAttribute('aria-invalid');
                        item.nameError = '';
                        summary.textContent = draftLabel(item);
                    } catch (error) {
                        item.nameError = error.message;
                        input.setAttribute('aria-invalid', 'true');
                    }
                    notice.textContent = item.nameError;
                    notice.hidden = !item.nameError;
                    refs.send.disabled = draft.some(value => value.nameError) || !draft.some(value => !value.error && !value.duplicate);
                };
                input.addEventListener('input', () => {
                    clearTimeout(renameTimer);
                    renameTimer = setTimeout(() => { if (row.isConnected) item.updateFilename(); }, 180);
                });
                input.addEventListener('change', item.updateFilename);
                field.append(input);
                notice.hidden = true;
                row.append(field, notice);
            }
            refs['draft-list'].append(row);
        }
        refs.draft.hidden = !draft.length;
        refs.send.disabled = !draft.some(item => !item.error && !item.duplicate);
    }

    function draftLabel(item) {
        if (item.error) return `${item.file} · ${item.error}`;
        const attachments = item.delivery.files.map(file => file.name).join(' + ');
        return `${item.file} · ${item.delivery.chapters} 章 · ${attachments}${item.duplicate ? ' · 相同附件已投递' : ''}`;
    }

    async function preview() {
        if (!scope || scopeKey(scope) !== scopeKey(currentScope())) throw new Error('当前聊天已切换，请刷新存档列表。');
        const config = options();
        const floors = refs.floors.value;
        const chosen = [...selected];
        clearDraft();
        setStatus('正在生成预览…');
        const items = [];
        for (const file of chosen) {
            try {
                const archive = await loadArchive(scope, file);
                const key = archiveKey(scope, file);
                const record = recordFor(ledger.read(), scope, file, archive.integrity);
                if (record.pending) throw new Error('上一笔投递待确认。');
                const ranges = selectFloors(floors, archive.messages.length);
                const delivery = makeDelivery(file, archive, ranges, config);
                if (!delivery) throw new Error('所选范围经过筛选后没有正文。');
                const reset = Boolean(record.anchor && anchorAt(archive, record.anchor.floor)?.value !== record.anchor.value);
                items.push({ file, key, record, integrity: archive.integrity, reset,
                    duplicate: !reset && record.signatures.includes(delivery.signature), delivery, originalDelivery: delivery, nameValue: '' });
            } catch (error) {
                items.push({ file, error: error.message });
            }
        }
        if (scopeKey(scope) !== scopeKey(currentScope()) || chosen.length !== selected.size || chosen.some(file => !selected.has(file)) ||
            floors !== refs.floors.value || JSON.stringify(config) !== JSON.stringify(options())) {
            throw new Error('选项已变化，请重新生成预览。');
        }
        draft = items;
        drawDraft();
        drawArchives();
        setStatus('发送前可展开预览。勾选 JSONL 时，附件包含整份存档。');
    }

    function applyResult(key, jobId, result) {
        const state = ledger.read();
        const record = availableRecord(state, key);
        const pending = record.pending;
        if (!pending || pending.id !== jobId) return;
        if (result.state === 'sent') saveRecord(state, key, recordSuccess(record, result.receipt));
        else if (result.state === 'failed') saveRecord(state, key, recordFailure(record, result));
        else if (result.state === 'unknown') {
            saveRecord(state, key, { ...record, pending: { ...pending, guildId: result.guildId ?? pending.guildId,
                check: true, pollUnavailable: result.pollUnavailable, notice: result.error } });
        } else return;
        ledger.write(state);
    }

    async function verifyVps(force = false) {
        requireVpsHttps();
        if (!force && Date.now() < vpsCheckedUntil) return;
        const health = await checkVpsConnection();
        if (!health.archiveDedup) throw new Error('请把聊天记录投递 VPS 服务端更新到 0.1.2，再重启酒馆后端。');
        vpsCheckedUntil = Date.now() + 30000;
    }

    async function deliver(item) {
        const state = ledger.read();
        const record = availableRecord(state, item.key);
        if (record.pending) throw new Error('上一笔投递待确认。');
        if (record.changed !== item.record.changed) throw new Error('投递记录已变化，请重新加载后再试。');
        const { mode, webhook, tagId } = state.config;
        const hook = webhookId(webhook);
        if (record.receipt && record.receipt.webhookId !== hook) throw new Error('请切回绑定此帖子的论坛 Webhook。');
        const draft = item.delivery;
        const request = {
            webhook, tagId: tagId || undefined, threadId: record.receipt?.threadId, guildId: record.receipt?.guildId,
            title: item.file, summary: `${draft.label} 楼 · ${draft.chapters} 章${draft.files.length > 1 ? ' · 附完整酒馆存档' : ''}`, files: draft.files,
        };
        validateRequest(request);
        if (mode === 'vps') await verifyVps();
        const pending = {
            id: newId(), mode, hook, signature: draft.signature, ranges: draft.ranges, anchor: draft.anchor,
            since: Date.now(), reset: item.reset,
        };
        saveRecord(state, item.key, { ...record, pending, integrity: item.integrity, failure: undefined });
        ledger.write(state);
        if (mode === 'vps') {
            try {
                const accepted = await hostJson(`${pluginPath}/jobs`, { id: pending.id, archiveId: item.key, delivery: request });
                if (!/^[a-f0-9]{32}$/.test(accepted.id ?? '')) return 'pending';
                if (accepted.id !== pending.id) {
                    const latest = ledger.read();
                    const queued = availableRecord(latest, item.key);
                    if (queued.pending?.id === pending.id) {
                        saveRecord(latest, item.key, { ...queued, pending: { ...queued.pending, id: accepted.id } });
                        ledger.write(latest);
                    }
                }
            } catch (error) {
                if (['archive-busy', 'archive-review', 'archive-target'].includes(error.code)) {
                    applyResult(item.key, pending.id, { state: 'failed', retryable: error.code === 'archive-busy', error: error.message });
                    return 'failed';
                }
                if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 409) {
                    applyResult(item.key, pending.id, { state: 'failed', error: error.status === 404 ? '酒馆没有加载聊天记录投递 VPS 插件。' : error.message });
                    return 'failed';
                }
                return 'pending';
            }
            return 'queued';
        }
        const result = await sendDiscord(request);
        applyResult(item.key, pending.id, result);
        return result.state;
    }

    async function sendDraft() {
        if (scopeKey(scope) !== scopeKey(currentScope())) throw new Error('当前聊天已切换，请重新预览。');
        for (const item of draft) item.updateFilename?.();
        if (draft.some(item => item.nameError)) throw new Error('请检查附件文件名。');
        const items = draft.filter(item => !item.error && !item.duplicate);
        if (!items.length) return;
        clearDraft();
        const counts = { sent: 0, queued: 0, failed: 0, pending: 0, unknown: 0 };
        const failures = [];
        for (const [index, item] of items.entries()) {
            setStatus(`正在投递 ${index + 1} / ${items.length} · ${item.file}`);
            try {
                counts[await deliver(item)]++;
            } catch (error) {
                counts.failed++;
                failures.push(`${item.file}：${error.message}`);
            }
            drawArchives();
        }
        setStatus(`成功 ${counts.sent} 项 · VPS 已入队 ${counts.queued} 项 · 待确认 ${counts.pending + counts.unknown} 项 · 失败 ${counts.failed} 项${failures.length ? `。${failures.join('；')}` : ''}`);
        if (counts.queued || counts.pending) schedule();
    }

    async function checkPending() {
        const state = ledger.read();
        const results = [];
        for (const [key, { pending }] of Object.entries(state.records)) {
            if (!pending || (pending.check && !pending.pollUnavailable)) continue;
            if (pending.mode === 'vps') {
                try {
                    const result = await hostJson(`${pluginPath}/jobs/${pending.id}`);
                    if (!['sent', 'failed', 'unknown', 'queued', 'sending'].includes(result.state) ||
                        (result.state === 'sent' && !receiptLink(result.receipt))) {
                        throw new Error('VPS 返回的投递回执无效。');
                    }
                    if (['sent', 'failed', 'unknown'].includes(result.state)) {
                        applyResult(key, pending.id, result);
                        results.push(result.state);
                    } else if (pending.pollUnavailable && ['queued', 'sending'].includes(result.state)) {
                        const latest = ledger.read();
                        const record = availableRecord(latest, key);
                        if (record.pending?.id === pending.id) {
                            saveRecord(latest, key, { ...record, pending: { ...record.pending, check: false, pollUnavailable: false, notice: undefined } });
                            ledger.write(latest);
                            if (dialog.open) drawArchives();
                        }
                    }
                } catch (error) {
                    if (!pending.pollUnavailable && !shouldRetryVpsReceipt(pending, error)) {
                        applyResult(key, pending.id, { state: 'unknown', pollUnavailable: true, error: '暂时查不到 VPS 回执。请先去 Discord 核对。' });
                        results.push('unknown');
                    }
                }
            } else if (Date.now() - pending.since > 120000) {
                applyResult(key, pending.id, { state: 'unknown', error: '浏览器退出前未收到回执。请去 Discord 核对。' });
                results.push('unknown');
            }
        }
        if (results.length && dialog.open) {
            drawArchives();
            const total = state => results.filter(value => value === state).length;
            setStatus(`回执已更新 · 成功 ${total('sent')} 项 · 待核对 ${total('unknown')} 项 · 失败 ${total('failed')} 项`);
        }
    }

    function review(key) {
        const state = ledger.read();
        const record = availableRecord(state, key);
        const pending = record.pending;
        if (!pending?.check) return;
        const panel = make('dialog');
        panel.className = 'cd-review';
        const h = make('h3', '核对 Discord 发送结果');
        h.id = `${id}-review-title`;
        panel.setAttribute('aria-labelledby', h.id);
        const label = make('label', record.receipt ? '确认未发送时可解除待核对。' : '如果已建帖，请粘贴该帖子或消息的链接。');
        const input = make('input');
        input.type = 'url';
        input.placeholder = 'https://discord.com/channels/…';
        input.hidden = Boolean(record.receipt);
        label.append(input);
        const buttons = make('div');
        buttons.className = 'cd-line';
        const close = make('button', '取消');
        const missed = make('button', '确认未发送');
        const found = make('button', '确认已发送');
        const status = make('p');
        status.setAttribute('role', 'status');
        for (const button of [close, missed, found]) button.type = 'button';
        close.addEventListener('click', () => panel.close());
        function resolve(sent) {
            void task(async () => {
                try {
                    const receipt = !sent ? null : record.receipt ?? { ...parsePostLink(input.value), webhookId: pending.hook };
                    if (receipt && pending.guildId && receipt.guildId !== pending.guildId) throw new Error('链接属于另一个 Discord 服务器。');
                    let result = receipt ? { state: 'sent', receipt } : { state: 'failed', error: '已确认未发送，可以重新投递。' };
                    if (pending.mode === 'vps') {
                        try {
                            const confirmed = await hostJson(`${pluginPath}/jobs/${pending.id}/review`, { sent, receipt });
                            if (confirmed.state !== 'failed' && !(confirmed.state === 'sent' && receiptLink(confirmed.receipt))) {
                                throw Object.assign(new Error('VPS 未返回有效的核对结果。'), { status: 200 });
                            }
                            result = confirmed;
                        } catch (error) {
                            const missing = error.code === 'job-not-found';
                            const unavailable = pending.pollUnavailable && (!error.status || error.status === 200 || error.status === 404 || error.status >= 500);
                            if (!missing && !unavailable) throw error;
                        }
                    }
                    applyResult(key, pending.id, result);
                    panel.close();
                    drawArchives();
                    setStatus(result.state === 'sent' ? '投递进度已更新。' : '已解除待核对。');
                } catch (error) {
                    status.textContent = error.message;
                }
            });
        }
        found.addEventListener('click', () => resolve(true));
        missed.addEventListener('click', () => resolve(false));
        const link = receiptLink(record.receipt);
        buttons.append(close, missed, found);
        panel.append(h, label);
        if (link) panel.append(link);
        panel.append(status, buttons);
        panel.addEventListener('close', () => panel.remove(), { once: true });
        document.body.append(panel);
        panel.showModal();
    }

    async function saveConnection() {
        const webhook = refs.webhook.value.trim();
        webhookId(webhook);
        const mode = refs.mode.value;
        const tagId = refs['tag-id'].value.trim();
        if (tagId && !isDiscordId(tagId)) throw new Error('请输入 Discord 论坛标签的数字 ID。');
        if (mode === 'vps') await verifyVps(true);
        const state = ledger.read();
        state.config = { mode, webhook, tagId };
        ledger.write(state);
        setStatus(mode === 'vps' ? 'VPS 连接已保存。' : '浏览器直连设置已保存。');
    }

    function saveAuto() {
        if (!scope || selected.size !== 1 || scopeKey(scope) !== scopeKey(currentScope())) throw new Error('请选择一份已投递的存档。');
        const file = [...selected][0];
        const key = archiveKey(scope, file);
        const state = ledger.read();
        const record = availableRecord(state, key);
        if (!record.receipt) throw new Error('请先手动投递一次。');
        const threshold = Number(refs.threshold.value);
        if (refs.auto.checked && (!Number.isInteger(threshold) || threshold < 1 || threshold > 1000000)) throw new Error('请填写 1 至 1000000 之间的楼数。');
        const config = options('auto-');
        const attachmentName = refs['auto-name'].value.trim();
        if (refs.auto.checked) attachmentStem(attachmentName);
        const auto = refs.auto.checked ? { threshold, options: config, attachmentName } : undefined;
        saveRecord(state, key, { ...record, auto, failure: undefined, retryAt: undefined, retryCount: undefined });
        ledger.write(state);
        drawArchives();
        setStatus(auto ? `已开启自动续更，累计新增 ${threshold} 楼后投递。` : '已关闭此存档的自动续更。');
    }

    let generating = false;
    let autoTimer;

    function isGenerating() {
        // The host can exit a slash command without emitting GENERATION_ENDED. Its stop control reflects the actual UI state.
        const stop = document.getElementById('mes_stop');
        return stop ? document.body.dataset.generating === 'true' || stop.getClientRects().length > 0 : generating;
    }

    async function autoTick() {
        await checkPending();
        if (isGenerating()) return;
        const active = currentScope();
        if (!active?.current) return;
        const key = scopeKey(active);
        const state = ledger.read();
        const record = availableRecord(state, key);
        if (!record.auto || !record.receipt || record.pending || !state.config.webhook) return;
        if (record.failure && (!record.retryAt || Date.now() < record.retryAt)) return;
        const count = context()?.chat?.length;
        if (Number.isSafeInteger(count) && count >= (record.anchor?.floor ?? 0) && !newFloorRanges(count, record).length) return;
        try {
            const archive = await loadArchive(active, active.current);
            if (isGenerating() || scopeKey(currentScope()) !== key) return;
            const ranges = nextFloors(archive, record);
            if (!ranges.length) return;
            const generated = makeDelivery(active.current, archive, ranges, record.auto.options);
            if (generated) {
                const delivery = renameAttachments(generated, record.auto.attachmentName ?? '', true);
                await deliver({ file: active.current, key, record, integrity: archive.integrity, delivery });
                if (dialog.open) drawArchives();
            }
        } catch (error) {
            // A transient failure to read the saved chat can be retried on the next tick.
            if (error.status || error instanceof TypeError || error.name === 'TimeoutError') return;
            const latest = ledger.read();
            const record = availableRecord(latest, key);
            saveRecord(latest, key, { ...record, failure: error.message });
            ledger.write(latest);
        }
    }

    const schedule = () => {
        clearTimeout(autoTimer);
        autoTimer = setTimeout(() => void task(autoTick, false), 1800);
    };

    const launcherItem = make('div');
    launcherItem.className = 'list-group-item flex-container flexGap5';
    launcherItem.setAttribute('role', 'listitem');
    const launch = make('button', '聊天记录投递');
    launch.type = 'button';
    launch.className = 'cd-launch';
    launch.addEventListener('click', () => {
        if (dialog.open) return;
        const { config } = ledger.read();
        refs.mode.value = config.mode;
        refs.webhook.value = config.webhook;
        refs['tag-id'].value = config.tagId ?? '';
        refs.connection.open = !config.webhook;
        dialog.showModal();
        void task(refresh);
    });
    launcherItem.append(launch);
    menu.append(launcherItem);
    refs.close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { clearDraft(); refs.webhook.value = ''; schedule(); });
    refs.refresh.addEventListener('click', () => void task(refresh));
    refs['save-connection'].addEventListener('click', () => void task(saveConnection));
    refs.preview.addEventListener('click', () => void task(preview));
    refs.send.addEventListener('click', () => void task(sendDraft));
    refs['save-auto'].addEventListener('click', () => void task(saveAuto));
    refs.all.addEventListener('click', () => {
        selected = new Set(selected.size === files.length ? [] : files);
        clearDraft();
        drawArchives();
    });
    refs.options.addEventListener('input', clearDraft);
    fillOptions(archiveDefaults);
    const events = ctx.eventTypes ?? ctx.event_types ?? {};
    const listen = (name, fn) => { if (events[name]) ctx.eventSource?.on(events[name], fn); };
    listen('CHAT_CHANGED', () => {
        clearDraft();
        if (dialog.open) void task(refresh);
        schedule();
    });
    listen('CHAT_RENAMED', ({ avatarId, groupId, oldFileName, newFileName }) => {
        const owner = groupId ? { kind: 'group', owner: String(groupId) } : { kind: 'solo', owner: avatarId };
        const rename = () => move(ledger.read(), archiveKey(owner, bare(oldFileName)), archiveKey(owner, bare(newFileName)));
        if (navigator.locks) void navigator.locks.request(ledger.key, rename).catch(() => {});
        else rename();
    });
    listen(events.GENERATION_AFTER_COMMANDS ? 'GENERATION_AFTER_COMMANDS' : 'GENERATION_STARTED', (_type, _options, dryRun) => {
        if (!dryRun) generating = true;
    });
    for (const name of ['GENERATION_ENDED', 'GENERATION_STOPPED', 'GROUP_WRAPPER_FINISHED']) listen(name, () => { generating = false; schedule(); });
    for (const name of ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_UPDATED']) listen(name, schedule);
    setInterval(() => void task(autoTick, false), 12000);
    schedule();
    return true;
}

function install() {
    if (mount()) return;
    const observer = new MutationObserver(() => { if (mount()) observer.disconnect(); });
    observer.observe(document.body, { childList: true, subtree: true });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
else install();
