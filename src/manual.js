import { isSummary } from './model.js';
import { parseResult } from './schema.js';

export function scanTaggedSummaries(chat, yaml) {
    const candidates = [];
    for (let index = 0; index < chat.length; index++) {
        const message = chat[index];
        if (message.is_system || isSummary(message) || typeof message.mes !== 'string'
            || message.extra?.tool_invocations?.length) continue;
        if (!/<星间(?:大总结|卷宗)>/.test(message.mes)) continue;
        const isArchive = message.mes.includes('<星间卷宗>');
        const isStaged = !isArchive && /记忆模式\s*[:：]\s*分阶段总结/.test(message.mes);
        const mode = isArchive ? 'archive' : (isStaged ? 'staged' : 'full');
        try {
            const parsed = parseResult(message.mes, mode, yaml);
            candidates.push({
                index,
                mode,
                raw: parsed.raw,
                document: parsed.document,
                warnings: parsed.warnings,
            });
        } catch { /* skip unparseable fragments */ }
    }
    return { candidates };
}
