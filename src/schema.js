// Lenient extraction and advisory YAML checks: never discard a useful model summary over minor formatting issues.
export const SUMMARY_TAGS = Object.freeze({
    full: '星间大总结',
    ordinary: '星间大总结',
    staged: '星间大总结',
    archive: '星间卷宗',
});

function stripOuterFence(text) {
    const trimmed = text.trim();
    const fenced = trimmed.match(/^```(?:yaml|yml|text|markdown|md|xml)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
    return fenced ? fenced[1].trim() : trimmed;
}

export function parseResult(raw, mode, yaml) {
    if (typeof raw !== 'string' || !raw.trim()) {
        throw new Error('模型返回结果为空。');
    }
    if (raw.length > 8 * 1024 * 1024) {
        throw new Error('模型返回结果过大。');
    }
    const tag = SUMMARY_TAGS[mode];
    if (!tag) throw new Error('未知总结模式：' + mode);

    const warnings = [];
    const cleaned = stripOuterFence(raw);
    const openToken = '<' + tag + '>';
    const closeToken = '</' + tag + '>';

    let body = '';
    let wrapped = '';
    const start = cleaned.indexOf(openToken);
    const end = start >= 0 ? cleaned.lastIndexOf(closeToken) : -1;

    if (start >= 0 && end > start) {
        body = cleaned.slice(start + openToken.length, end).trim();
        wrapped = openToken + '\n' + body + '\n' + closeToken;
        if (start > 0 || end + closeToken.length < cleaned.length) {
            warnings.push('已自动清理标签外围的多余文本或代码块。');
        }
    } else if (start >= 0) {
        body = cleaned.slice(start + openToken.length).replace(new RegExp('<\\/?' + tag + '>', 'g'), '').trim();
        wrapped = openToken + '\n' + body + '\n' + closeToken;
        warnings.push('模型输出缺少闭合标签，已自动补全。');
    } else {
        // Fallback: if model omitted tags completely, still preserve its content inside the expected tag.
        body = cleaned;
        wrapped = openToken + '\n' + body + '\n' + closeToken;
        warnings.push('模型未输出 <' + tag + '> 标签，已自动包裹保留。');
    }

    if (!body) {
        throw new Error('提取到的总结正文为空。');
    }

    let document = null;
    if (yaml?.parseDocument) {
        try {
            const parsed = yaml.parseDocument(body, { schema: 'core', version: '1.2', strict: false });
            if (parsed.errors?.length) {
                warnings.push('YAML 存在轻微格式瑕疵（已保留原文）：' + String(parsed.errors[0].message).split('\n')[0]);
            } else {
                document = parsed.toJS({ maxAliasCount: 0 });
            }
        } catch (error) {
            warnings.push('YAML 解析提示（已保留原文）：' + String(error.message).split('\n')[0]);
        }
    }

    return { raw: wrapped, body, document, warnings };
}

export function parseExtractedAnchors(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    const cleaned = stripOuterFence(raw);
    // Try JSON array first in case the model returned JSON.
    if (cleaned.startsWith('[')) {
        try {
            const parsed = JSON.parse(cleaned);
            if (Array.isArray(parsed)) {
                return parsed.map(item => String(item ?? '').trim()).filter(Boolean);
            }
        } catch { /* fall back to line parsing */ }
    }
    const lines = cleaned.split(/\r?\n/)
        .map(line => line.trim())
        .map(line => line.replace(/^(?:[-*•·]|\d+[.)、])\s*/, '').trim())
        .filter(line => line.length >= 2 && !/^(无|暂无|没有|none|n\/a|\[\])$/i.test(line));
    return [...new Set(lines)].slice(0, 12);
}
