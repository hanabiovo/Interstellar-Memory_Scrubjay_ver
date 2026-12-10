import { clone } from './model.js';

function friendlySourceName(source) {
    if (source === '1_memory') return '酒馆原生总结 (1_memory)';
    if (source === 'baibai_book_memory') return '柏宝书记忆';
    if (source === 'baibai_book_memory_history') return '柏宝书历史';
    if (source === 'baibai_book_memory_state') return '柏宝书状态';
    return source;
}

// Read standard extension prompt slots (including SillyTavern native Summarize 1_memory) and BaiBaiBook API v1.
export async function readExternalMemory(context, handle, bai = globalThis.STBaiBaiBook) {
    const result = [];
    for (const [source, prompt] of Object.entries(context.extensionPrompts ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        if (!prompt || typeof prompt.value !== 'string' || !prompt.value.trim()
            || ![0, 1, 2].includes(prompt.position)) continue;
        if (typeof prompt.filter === 'function' && !await prompt.filter()) continue;
        const text = typeof context.substituteParams === 'function' ? context.substituteParams(prompt.value) : prompt.value;
        if (typeof text === 'string' && text.trim()) {
            result.push({
                source,
                label: friendlySourceName(source),
                text,
                position: prompt.position,
                depth: prompt.depth ?? null,
                role: prompt.role ?? null,
            });
        }
    }
    const hasHistory = result.some(item => ['baibai_book_memory', 'baibai_book_memory_history'].includes(item.source));
    const hasState = result.some(item => ['baibai_book_memory', 'baibai_book_memory_state'].includes(item.source));
    if (bai?.apiVersion === 1 && typeof bai.getSnapshot === 'function' && (!hasHistory || !hasState)) {
        try {
            const snapshot = await bai.getSnapshot();
            if (snapshot?.chat?.id === handle.chatId && (snapshot.chat.groupId || null) === (handle.groupId || null)) {
                if (!hasHistory && typeof bai.getHistory === 'function') {
                    const history = await bai.getHistory({ before: handle.chat.length });
                    if (history?.relativeText || history?.text) {
                        result.push({
                            source: 'baibai_public_history',
                            label: '柏宝书公开历史',
                            text: history.relativeText || history.text,
                            coverage: clone(history.coverage ?? null),
                        });
                    }
                }
                if (!hasState) {
                    result.push({
                        source: 'baibai_public_state',
                        label: '柏宝书公开状态',
                        text: JSON.stringify(snapshot),
                        coverage: clone(snapshot.coverage ?? null),
                    });
                }
            }
        } catch { /* ignore unavailable third-party API */ }
    }
    return result;
}
