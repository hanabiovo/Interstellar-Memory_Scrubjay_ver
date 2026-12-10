import { migratePromptSettings } from './prompts.js';

export const KEY = 'interstellar_memory';
export const SCHEMA_VERSION = 1;
export const ANCHOR_TAG = '星间锚定';

export const clone = value => structuredClone(value);
export const uuid = () => globalThis.crypto.randomUUID();

export function stable(value) {
    if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
            .map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
}

export async function digest(value) {
    const bytes = new TextEncoder().encode(typeof value === 'string' ? value : stable(value));
    const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export function tag(message) { return message?.extra?.[KEY]; }
export function isSummary(message) { return tag(message)?.kind === 'summary'; }
export function isStory(message) {
    return !isSummary(message)
        && message?.is_system !== true
        && typeof message?.mes === 'string'
        && message.mes.trim().length > 0
        && !message.extra?.tool_invocations?.length
        && !message.extra?.[KEY]?.notification;
}

export function ensureIds(chat) {
    const seen = new Set();
    for (const message of chat) {
        message.extra ??= {};
        message.extra[KEY] ??= {};
        let id = message.extra[KEY].id;
        if (!id || seen.has(id)) id = message.extra[KEY].id = uuid();
        seen.add(id);
    }
}

export function projection(message) {
    return {
        id: tag(message)?.id,
        mes: message.mes,
        name: message.name,
        user: !!message.is_user,
        swipe: message.swipe_id ?? null,
    };
}

export async function contentHash(message) { return digest(projection(message)); }

export async function chatHash(chat) {
    return digest(chat.map(message => ({ ...projection(message), hidden: !!message.is_system })));
}

export function blankMemory() {
    return { schemaVersion: 1, revision: 0, raw: '', document: null };
}

export function blankState() {
    return {
        schemaVersion: 1,
        activeId: null,
        revision: 0,
        stageCount: 0,
        grace: null,
        lastOperation: null,
        settings: {},
        error: '',
        autoAttempt: null,
    };
}

export function stateOf(context) {
    const state = context.chatMetadata[KEY] ??= blankState();
    if (state.schemaVersion !== SCHEMA_VERSION) {
        state.schemaVersion = SCHEMA_VERSION;
    }
    // Clear legacy blocking pending locks smoothly when upgrading from upstream 0.3.0.
    if (state.pending) {
        delete state.pending;
    }
    if (!Number.isSafeInteger(state.stageCount) || state.stageCount < 0) {
        state.stageCount = 0;
    }
    return state;
}

export function visibleSummaries(chat) {
    return chat.filter(message => !message.is_system && isSummary(message) && tag(message)?.status !== 'aborted');
}

export function activeOf(chat, state) {
    if (state?.activeId) {
        const found = chat.find(message => tag(message)?.id === state.activeId && isSummary(message) && !message.is_system && tag(message)?.status !== 'aborted');
        if (found) return found;
    }
    const visible = visibleSummaries(chat);
    return visible.length ? visible[visible.length - 1] : null;
}

export function memoryOf(chat, state) {
    const message = activeOf(chat, state);
    if (!message) return blankMemory();
    const saved = tag(message)?.memory;
    return {
        schemaVersion: 1,
        revision: saved?.revision ?? state?.revision ?? 0,
        mode: saved?.mode ?? tag(message)?.mode ?? 'full',
        raw: stripAnchorBlock(message.mes ?? saved?.raw ?? ''),
        document: saved?.document ?? null,
    };
}

export function coveredMessageIds(chat) {
    const covered = new Set();
    for (const summary of visibleSummaries(chat)) {
        const map = tag(summary)?.coverage ?? {};
        for (const id of Object.keys(map)) covered.add(id);
    }
    return covered;
}

export async function checkSummaryStaleness(chat, summaryMessage) {
    const data = tag(summaryMessage);
    const coverage = data?.coverage ?? {};
    const entries = Object.entries(coverage);
    if (!entries.length) {
        return { stale: false, changedIds: [], changedIndices: [], deletedIds: [], summary: '' };
    }
    const byId = new Map();
    chat.forEach((message, index) => {
        const id = tag(message)?.id;
        if (id) byId.set(id, { message, index });
    });
    const changedIds = [];
    const changedIndices = [];
    const deletedIds = [];
    for (const [id, expectedHash] of entries) {
        const entry = byId.get(id);
        if (!entry) {
            deletedIds.push(id);
            continue;
        }
        const currentHash = await contentHash(entry.message);
        if (currentHash !== expectedHash) {
            changedIds.push(id);
            changedIndices.push(entry.index);
        }
    }
    const stale = changedIds.length > 0 || deletedIds.length > 0;
    const parts = [];
    if (changedIndices.length) parts.push('源楼层已变更（#' + changedIndices.slice(0, 6).join(', #') + (changedIndices.length > 6 ? ' 等' : '') + '）');
    if (deletedIds.length) parts.push('源楼层已删减（' + deletedIds.length + ' 条）');
    return { stale, changedIds, changedIndices, deletedIds, summary: parts.join('；') };
}

export function stripAnchorBlock(text) {
    if (typeof text !== 'string') return '';
    const pattern = new RegExp('\\n*<' + ANCHOR_TAG + '>[\\s\\S]*?<\\/' + ANCHOR_TAG + '>\\s*$', 'g');
    return text.replace(pattern, '').trimEnd();
}

export function normalizeAnchors(anchors = [], lockedText = '') {
    const items = [];
    if (Array.isArray(anchors)) {
        for (const item of anchors) {
            if (!item) continue;
            const text = typeof item === 'string' ? item.trim() : String(item.text ?? '').trim();
            if (!text) continue;
            items.push({
                id: typeof item === 'object' && item.id ? String(item.id) : uuid(),
                text,
                sourceIndex: typeof item === 'object' && Number.isSafeInteger(item.sourceIndex) ? item.sourceIndex : null,
                createdAt: typeof item === 'object' && item.createdAt ? String(item.createdAt) : new Date().toISOString(),
            });
        }
    }
    return { items, extraLocked: typeof lockedText === 'string' ? lockedText.trim() : '' };
}

export function renderAnchorBlock(anchors = [], lockedText = '') {
    const { items, extraLocked } = normalizeAnchors(anchors, lockedText);
    const lines = items.map(item => '- ' + item.text);
    if (extraLocked) {
        for (const line of extraLocked.split(/\r?\n/)) {
            const clean = line.trim();
            if (clean) lines.push(clean.startsWith('-') ? clean : '- ' + clean);
        }
    }
    if (!lines.length) return '';
    return '<' + ANCHOR_TAG + '>\n' + lines.join('\n') + '\n</' + ANCHOR_TAG + '>';
}

export function attachAnchorBlock(summaryText, anchors = [], lockedText = '') {
    const clean = stripAnchorBlock(summaryText);
    const block = renderAnchorBlock(anchors, lockedText);
    return block ? clean + '\n\n' + block : clean;
}

export const DEFAULTS = Object.freeze({
    summaryMode: 'full',          // 'full' | 'staged'
    rangeMode: 'all',             // 'all' | 'count'
    rangeCount: 40,
    autoApply: false,             // false: preview & edit before applying; true: silent apply
    graceCount: 4,                // retain latest N covered story messages for continuity (0 = hide all)
    autoEnabled: false,
    autoByMessages: true,
    autoMessages: 60,
    autoByTokens: true,
    autoTokens: 50000,
    autoLogic: 'or',              // 'or' | 'and'
    archiveTokens: 32000,
    responseTokens: 65536,
    contextLimit: 0,
    usePromptRegex: true,
    includeExternalMemory: true,
    detectManualSummaries: true,
    enableBuiltInTheme: true,
    // Secondary API routing
    secondaryApiEnabled: false,
    secondaryApiUrl: '',
    secondaryApiKey: '',
    secondaryApiModel: '',
    summaryRoute: 'primary',      // 'primary' | 'secondary'
    extractRoute: 'secondary',    // 'secondary' | 'primary'
    // Anchors & supplemental materials
    anchors: [],
    lockedText: '',
    archiveNotes: '',
    foreshadowing: '',
    relevantSettings: '',
    // Customizable prompts (empty = built-in defaults)
    fullPrompt: '',
    stagedPrompt: '',
    archivePrompt: '',
    extractPrompt: '',
});

export function settingsOf(state) {
    const migrated = migratePromptSettings(state?.settings ?? {});
    const merged = { ...DEFAULTS, ...migrated };
    merged.anchors = normalizeAnchors(merged.anchors, '').items;
    return merged;
}

export function validateSettings(value) {
    const next = { ...DEFAULTS, ...value };
    if (!['full', 'staged'].includes(next.summaryMode)) throw new Error('总结模式必须是 full 或 staged。');
    if (!['all', 'count'].includes(next.rangeMode)) throw new Error('总结范围模式无效。');
    if (!['primary', 'secondary'].includes(next.summaryRoute)) throw new Error('总结模型路由无效。');
    if (!['primary', 'secondary'].includes(next.extractRoute)) throw new Error('记忆提取路由无效。');
    if (!['or', 'and'].includes(next.autoLogic)) throw new Error('自动触发条件关系必须是 or 或 and。');
    for (const key of ['rangeCount', 'autoMessages', 'autoTokens', 'responseTokens']) {
        if (!Number.isSafeInteger(next[key]) || next[key] <= 0) throw new Error(key + ' 必须为正整数。');
    }
    for (const key of ['graceCount', 'archiveTokens', 'contextLimit']) {
        if (!Number.isSafeInteger(next[key]) || next[key] < 0) throw new Error(key + ' 必须为非负整数。');
    }
    for (const key of ['autoApply', 'autoEnabled', 'autoByMessages', 'autoByTokens', 'usePromptRegex', 'includeExternalMemory', 'detectManualSummaries', 'enableBuiltInTheme', 'secondaryApiEnabled']) {
        if (typeof next[key] !== 'boolean') throw new Error(key + ' 必须是布尔开关。');
    }
    for (const key of ['secondaryApiUrl', 'secondaryApiKey', 'secondaryApiModel', 'lockedText', 'archiveNotes', 'foreshadowing', 'relevantSettings', 'fullPrompt', 'stagedPrompt', 'archivePrompt', 'extractPrompt']) {
        if (typeof next[key] !== 'string') throw new Error(key + ' 必须是文本。');
    }
    next.anchors = normalizeAnchors(next.anchors, '').items;
    return next;
}

export function shouldAuto(settings, count, tokens) {
    if (!settings.autoEnabled) return false;
    const byMsg = !!settings.autoByMessages;
    const byTok = !!settings.autoByTokens;
    if (!byMsg && !byTok) return false;
    const msgHit = count >= settings.autoMessages;
    const tokHit = tokens >= settings.autoTokens;
    if (byMsg && byTok) {
        return settings.autoLogic === 'and' ? (msgHit && tokHit) : (msgHit || tokHit);
    }
    return byMsg ? msgHit : tokHit;
}

export function hiddenPlan(chat, covered, summaryIdsToHide, activeId, graceCount = 4) {
    const story = chat.filter(m => isStory(m) && Object.hasOwn(covered, tag(m)?.id));
    const keepCount = Math.max(0, Number.isSafeInteger(graceCount) ? graceCount : 4);
    const retained = keepCount > 0 ? story.slice(-keepCount).map(m => tag(m).id) : [];
    const keep = new Set(retained);
    const older = new Set(summaryIdsToHide ?? []);
    const hide = chat.filter(m => !m.is_system && tag(m)?.id !== activeId && (
        (isStory(m) && Object.hasOwn(covered, tag(m)?.id) && !keep.has(tag(m).id))
        || older.has(tag(m)?.id)
    )).map(m => tag(m).id);
    return { retained, hide };
}

export function graceProgress(chat, grace) {
    if (!grace) return 0;
    const position = chat.findIndex(m => tag(m)?.id === grace.summaryId && isSummary(m) && !m.is_system);
    if (position < 0) return -1;
    return chat.slice(position + 1).filter(isStory).length;
}

export function setHidden(chat, ids, hidden) {
    const byId = new Map(chat.map(m => [tag(m)?.id, m]));
    for (const id of ids) {
        const message = byId.get(id);
        if (message) message.is_system = hidden;
    }
}
