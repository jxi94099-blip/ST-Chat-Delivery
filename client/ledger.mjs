import { mergeRanges } from './archive.mjs';
import { newId } from './host.mjs';

export const emptyRecord = () => ({ coverage: [], signatures: [] });
const settingsKey = 'chat-delivery.v1';

export function openLedger(ctx) {
    const account = ctx.accountStorage;
    const extensions = ctx.extensionSettings;
    const readSetting = key => account?.getItem(key) ?? extensions?.[key];
    const writeSetting = (key, value) => {
        if (account) account.setItem(key, value);
        else if (extensions) {
            extensions[key] = value;
            ctx.saveSettingsDebounced();
        }
    };
    let namespace = readSetting(`${settingsKey}.deviceKey`);
    if (!/^[a-f0-9]{32}$/.test(namespace ?? '')) {
        namespace = newId();
        writeSetting(`${settingsKey}.deviceKey`, namespace);
    }
    const key = `${settingsKey}.${namespace}`;
    const parse = value => value ? JSON.parse(value) : {};
    function read() {
        const remote = parse(readSetting(settingsKey));
        const local = parse(localStorage.getItem(key));
        const records = { ...remote.records };
        for (const [id, record] of Object.entries(local.records ?? {})) {
            if ((records[id]?.changed ?? 0) <= record.changed) records[id] = record;
        }
        return { records, config: local.config ?? { mode: 'browser', webhook: '' } };
    }
    function write(state) {
        // The local journal is synchronous before an irreversible HTTP request. Only receipts and rules sync to the account.
        localStorage.setItem(key, JSON.stringify(state));
        writeSetting(settingsKey, JSON.stringify({ records: state.records }));
    }
    return { read, write, key };
}

export function saveRecord(state, key, record) {
    state.records[key] = { ...record, changed: Math.max(Date.now(), (state.records[key]?.changed ?? 0) + 1) };
}

export function recordFailure(record, result, now = Date.now()) {
    const retryCount = result.retryable ? (record.retryCount ?? 0) + 1 : 0;
    const backoff = Math.min(900000, 30000 * 2 ** Math.min(5, retryCount - 1));
    const discordWait = Math.min(86400000, Math.max(0, Number(result.retryAfterMs) || 0));
    return { ...record, pending: undefined, failure: result.error, retryCount,
        retryAt: retryCount ? now + Math.max(backoff, discordWait) : undefined };
}

export function shouldRetryVpsReceipt(pending, error, now = Date.now()) {
    const missing = error.status === 404 && (error.code === 'job-not-found' || error.message === 'VPS 没有这项任务。');
    return now - pending.since < (missing ? 30000 : 120000);
}

export function recordSuccess(record, receipt) {
    const pending = record.pending;
    const priorCoverage = pending.reset ? [] : record.coverage;
    const preserveAnchor = !pending.reset && (record.anchor?.floor ?? 0) > (pending.anchor?.floor ?? 0);
    return {
        ...record, receipt, coverage: mergeRanges([...priorCoverage, ...pending.ranges]),
        anchor: preserveAnchor ? record.anchor : pending.anchor,
        signatures: [...new Set([...record.signatures, pending.signature])].slice(-60),
        pending: undefined, failure: undefined, retryAt: undefined, retryCount: undefined,
    };
}
