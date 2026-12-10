import { ANCHOR_TAG, stripAnchorBlock } from './model.js';

const el = (tag, text, className = '') => {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
};

function extractBlock(raw, tagName) {
    const open = '<' + tagName + '>';
    const close = '</' + tagName + '>';
    const s = raw.indexOf(open);
    if (s < 0) return null;
    const e = raw.lastIndexOf(close);
    return (e > s ? raw.slice(s + open.length, e) : raw.slice(s + open.length)).trim();
}

function extractAnchors(raw) {
    const body = extractBlock(raw, ANCHOR_TAG);
    if (!body) return [];
    return body.split(/\r?\n/)
        .map(line => line.trim().replace(/^[-*•·]\s*/, '').trim())
        .filter(Boolean);
}

export function detectCardKind(rawMes, modeHint = '') {
    if (typeof rawMes !== 'string') return null;
    if (rawMes.includes('<星间卷宗>')) return 'archive';
    if (rawMes.includes('<星间大总结>')) {
        if (modeHint === 'staged' || /记忆模式\s*[:：]\s*分阶段总结/.test(rawMes)) return 'staged';
        return 'full';
    }
    return null;
}

function renderValue(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return el('div', String(value), 'ism-text');
    }
    if (Array.isArray(value)) {
        if (!value.length) return null;
        if (value.every(item => typeof item !== 'object' || item === null)) {
            const list = el('div', undefined, 'ism-inline-list');
            const clean = value.map(x => String(x ?? '').trim()).filter(Boolean);
            if (!clean.length) return null;
            // Short labels join cleanly with middot; longer sentences render as clean lines
            const isShort = clean.every(s => s.length <= 14);
            if (isShort) {
                list.append(el('span', clean.join(' · '), 'ism-muted-line'));
            } else {
                const ul = el('ul', undefined, 'ism-plain-list');
                for (const s of clean) ul.append(el('li', s));
                list.append(ul);
            }
            return list;
        }
        const wrap = el('div', undefined, 'ism-entries');
        for (const item of value) {
            if (!item || typeof item !== 'object') continue;
            const entry = el('div', undefined, 'ism-entry');
            const pairs = Object.entries(item).filter(([, v]) => v !== null && v !== undefined && v !== '' && (!Array.isArray(v) || v.length));
            if (!pairs.length) continue;
            // Promote primary identifier key (姓名/名称/地点/事项/编号/相关人物) as entry heading
            const leadKeys = ['姓名', '名称', '地点', '事项', '编号或名称', '相关人物', '对象'];
            const leadIndex = pairs.findIndex(([k]) => leadKeys.includes(k));
            if (leadIndex >= 0) {
                const [, lv] = pairs.splice(leadIndex, 1)[0];
                const titleText = Array.isArray(lv) ? lv.join(' × ') : String(lv);
                entry.append(el('div', titleText, 'ism-entry-lead'));
            }
            for (const [k, v] of pairs) {
                const row = el('div', undefined, 'ism-kv');
                row.append(el('span', k, 'ism-k'));
                if (Array.isArray(v) && v.every(x => typeof x !== 'object')) {
                    row.append(el('span', v.join(' · '), 'ism-v'));
                } else if (typeof v === 'object') {
                    const nested = renderValue(v);
                    if (nested) row.append(nested);
                } else {
                    row.append(el('span', String(v), 'ism-v'));
                }
                entry.append(row);
            }
            wrap.append(entry);
        }
        return wrap.childNodes.length ? wrap : null;
    }
    if (typeof value === 'object') {
        const box = el('div', undefined, 'ism-subgroups');
        for (const [k, v] of Object.entries(value)) {
            if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) continue;
            const sub = el('div', undefined, 'ism-subgroup');
            sub.append(el('div', k, 'ism-subhead'));
            const content = renderValue(v);
            if (content) {
                sub.append(content);
                box.append(sub);
            }
        }
        return box.childNodes.length ? box : null;
    }
    return null;
}

function renderTimeline(items, kind) {
    if (!Array.isArray(items) || !items.length) return null;
    const tl = el('div', undefined, 'ism-timeline');
    items.forEach((item, idx) => {
        if (!item || typeof item !== 'object') return;
        const node = el('div', undefined, 'ism-tl-item');
        node.append(el('span', String(idx + 1).padStart(2, '0'), 'ism-tl-num'));

        const content = el('div', undefined, 'ism-tl-content');
        const metaParts = [item.时间, item.地点].filter(Boolean);
        const headLine = el('div', undefined, 'ism-tl-head');
        if (metaParts.length) headLine.append(el('span', metaParts.join(' · '), 'ism-tl-meta'));
        if (Array.isArray(item.参与人物) && item.参与人物.length) {
            headLine.append(el('span', item.参与人物.join('、'), 'ism-tl-people'));
        }
        if (headLine.childNodes.length) content.append(headLine);

        const bodyKeys = kind === 'staged'
            ? ['事件经过', '事件', '互动与情绪流动', '因果与影响', '关键细节', '结果与影响']
            : ['事件', '事件与因果', '事件经过', '关键细节', '重要细节', '结果与影响', '长期影响'];
        const seen = new Set(['时间', '地点', '参与人物']);
        for (const key of bodyKeys) {
            if (!item[key]) continue;
            seen.add(key);
            const row = el('div', undefined, 'ism-kv');
            row.append(el('span', key, 'ism-k'), el('span', String(item[key]), 'ism-v'));
            content.append(row);
        }
        for (const [k, v] of Object.entries(item)) {
            if (seen.has(k) || !v || (Array.isArray(v) && !v.length)) continue;
            const row = el('div', undefined, 'ism-kv');
            row.append(el('span', k, 'ism-k'), el('span', Array.isArray(v) ? v.join('、') : String(v), 'ism-v'));
            content.append(row);
        }
        node.append(content);
        tl.append(node);
    });
    return tl;
}

function setImportantFont(node, family, size = null) {
    node.style.setProperty('font-family', family, 'important');
    if (size) node.style.setProperty('font-size', size, 'important');
    node.style.setProperty('font-weight', '400', 'important');
}

const FONT_SCRIPT = "'IF Allura', 'Segoe Script', cursive";
const FONT_HUIWEN = "'IF Huiwen', 'Songti SC', SimSun, serif";
const FONT_SERIF = "Georgia, serif";

function makeSection(title, contentNode, open = true, extraClass = '') {
    const details = el('details', undefined, 'ism-sec' + (extraClass ? ' ' + extraClass : ''));
    details.open = open;
    const sum = el('summary', undefined, 'ism-sec-head');
    const titleEl = el('span', title, 'ism-sec-title');
    setImportantFont(titleEl, FONT_HUIWEN, '14px');
    sum.append(titleEl);
    details.append(sum);
    const body = el('div', undefined, 'ism-sec-body');
    body.append(contentNode);
    details.append(body);
    return details;
}

function renderVolumes(volumes) {
    if (!Array.isArray(volumes) || !volumes.length) return null;
    const wrap = el('div', undefined, 'ism-volumes');
    volumes.forEach((vol, idx) => {
        if (!vol || typeof vol !== 'object') return;
        const title = [vol.卷号 ? '卷 ' + vol.卷号 : '卷 ' + (idx + 1), vol.卷名, vol.时间范围].filter(Boolean).join(' · ');
        const body = el('div', undefined, 'ism-subgroups');
        if (vol.阶段概述) body.append(el('div', vol.阶段概述, 'ism-overview'));
        const tl = renderTimeline(vol.关键事件, 'archive');
        if (tl) body.append(tl);
        wrap.append(makeSection(title, body, idx === volumes.length - 1, 'ism-vol-item'));
    });
    return wrap;
}

function collectMetaParts(doc, kind) {
    const parts = [];
    if (!doc || typeof doc !== 'object') return parts;
    if (kind === 'staged' && doc.阶段信息 && typeof doc.阶段信息 === 'object') {
        if (doc.阶段信息.阶段序号) parts.push(String(doc.阶段信息.阶段序号));
        if (doc.阶段信息.总结范围) parts.push(String(doc.阶段信息.总结范围));
        if (doc.阶段信息.时间与场景跨度) parts.push(String(doc.阶段信息.时间与场景跨度));
    }
    const range = doc.总结范围 || doc.整理范围;
    if (range && typeof range === 'object') {
        const span = [range.起点, range.截至].filter(Boolean).join(' — ');
        if (span) parts.push(span);
    } else if (typeof range === 'string' && range.trim()) {
        parts.push(range.trim());
    }
    if (doc.当前世界状态?.当前时间与场景) {
        parts.push(String(doc.当前世界状态.当前时间与场景));
    }
    return parts;
}

const KIND_META = {
    full: {
        signature: 'Interstellar',
        cn: '全量大总结',
        en: 'NARRATIVE MEMORY',
        watermark: 'Memory',
        colophon: 'INTERSTELLAR / FULL MEMORY',
        cls: 'im-card--full',
    },
    staged: {
        signature: 'Interstellar',
        cn: '分阶段总结',
        en: 'STAGE CHRONICLE',
        watermark: 'Stage',
        colophon: 'INTERSTELLAR / STAGE LOG',
        cls: 'im-card--staged',
    },
    archive: {
        signature: 'Interstellar',
        cn: '星间卷宗',
        en: 'VOLUME ARCHIVE',
        watermark: 'Volumes',
        colophon: 'INTERSTELLAR / VOLUMES',
        cls: 'im-card--archive',
    },
};

export function renderSummaryCard(rawMes, modeHint = '', yaml = globalThis.SillyTavern?.libs?.yaml) {
    const kind = detectCardKind(rawMes, modeHint);
    if (!kind) return null;
    const tagName = kind === 'archive' ? '星间卷宗' : '星间大总结';
    const cleanText = stripAnchorBlock(rawMes);
    const bodyText = extractBlock(cleanText, tagName);
    if (!bodyText) return null;

    const anchors = extractAnchors(rawMes);
    const metaInfo = KIND_META[kind];

    let doc = null;
    if (yaml?.parseDocument) {
        try {
            const parsed = yaml.parseDocument(bodyText, { schema: 'core', version: '1.2', strict: false });
            if (!parsed.errors?.length) {
                const js = parsed.toJS({ maxAliasCount: 0 });
                if (js && typeof js === 'object' && !Array.isArray(js)) doc = js;
            }
        } catch { /* fallback to clean text */ }
    }

    // Root wrapper with .im-card marker for MutationObserver detection
    const root = el('div', undefined, 'im-card ism-scrubjay ' + metaInfo.cls);
    const stage = el('div', undefined, 'ism-stage');
    const details = el('details', undefined, 'ism-module');
    // Match original Interstellar collapsed-by-default elegance or let user click to unfold
    details.open = false;

    // Original Interstellar star-chart collapsible header
    const summary = el('summary', undefined, 'ism-summary');
    summary.setAttribute('aria-label', '展开或收起' + metaInfo.cn);
    const art = el('div', undefined, 'ism-heading-art');
    art.setAttribute('aria-hidden', 'true');
    art.append(
        el('i', undefined, 'ism-circle ism-circle-one'),
        el('i', undefined, 'ism-circle ism-circle-two'),
        el('i', undefined, 'ism-circle ism-circle-three'),
        el('i', undefined, 'ism-orbit'),
    );
    const sigEl = el('span', metaInfo.signature, 'ism-signature');
    setImportantFont(sigEl, FONT_SCRIPT, 'calc(var(--ism-script-size, 54px) * var(--ism-signature, 1.05))');
    sigEl.style.setProperty('line-height', '1', 'important');

    const cnEl = el('span', metaInfo.cn, 'ism-cn-title');
    setImportantFont(cnEl, FONT_HUIWEN, 'var(--ism-heading, 14px)');
    cnEl.style.setProperty('line-height', '1.6', 'important');

    const enEl = el('span', metaInfo.en, 'ism-en-title');
    setImportantFont(enEl, FONT_SERIF, '10px');
    enEl.style.setProperty('line-height', '1.6', 'important');

    summary.append(art, sigEl, cnEl, enEl);
    details.append(summary);

    // Content body with subtle watermark & editorial whitespace
    const content = el('div', undefined, 'ism-content');
    const watermark = el('span', metaInfo.watermark, 'ism-watermark');
    setImportantFont(watermark, FONT_SCRIPT, 'clamp(76px, 20cqw, 118px)');
    watermark.style.setProperty('line-height', '1', 'important');
    watermark.setAttribute('aria-hidden', 'true');
    content.append(watermark);

    const metaParts = collectMetaParts(doc, kind);
    if (metaParts.length) {
        content.append(el('div', metaParts.join('  ·  '), 'ism-meta-bar'));
    }

    const richBody = el('div', undefined, 'ism-body');
    const rawPre = el('pre', cleanText, 'ism-raw');
    rawPre.hidden = true;

    if (doc) {
        const skipTop = new Set(['记忆模式', '总结范围', '整理范围', '阶段信息']);
        for (const [key, val] of Object.entries(doc)) {
            if (skipTop.has(key)) continue;
            if (val === null || val === undefined || val === '' || (Array.isArray(val) && !val.length)) continue;

            let sectionNode = null;
            let extraCls = '';

            if (key === '主要事件时间线' || key === '本阶段情节脉络') {
                sectionNode = renderTimeline(val, kind);
            } else if (key === '历史卷宗') {
                sectionNode = renderVolumes(val);
            } else if (key === '当前卷' && typeof val === 'object') {
                const box = el('div', undefined, 'ism-subgroups');
                const volHeader = [val.卷号 ? '卷 ' + val.卷号 : '', val.卷名, val.起始时间].filter(Boolean).join(' · ');
                if (volHeader) box.append(el('div', volHeader, 'ism-overview'));
                const tl = renderTimeline(val.事件时间线, 'archive');
                if (tl) box.append(tl);
                sectionNode = box;
            } else if (key === '整理检查' || key === '叙事复盘') {
                sectionNode = renderValue(val);
                extraCls = 'ism-sec--review';
            } else {
                sectionNode = renderValue(val);
            }

            if (sectionNode) {
                richBody.append(makeSection(key, sectionNode, true, extraCls));
            }
        }
    }

    if (!richBody.childNodes.length) {
        richBody.append(el('pre', bodyText, 'ism-raw'));
    }

    content.append(richBody, rawPre);

    if (anchors.length) {
        const anchorSec = el('div', undefined, 'ism-anchors');
        anchorSec.append(el('div', '长期锚定 · ANCHORS', 'ism-anchors-title'));
        const ul = el('ul', undefined, 'ism-plain-list');
        for (const item of anchors) ul.append(el('li', item));
        anchorSec.append(ul);
        content.append(anchorSec);
    }

    // Colophon footer + subtle raw toggle
    const colophon = el('div', undefined, 'ism-colophon');
    const colLeft = el('div', undefined, 'ism-colophon-left');
    const colSpan = el('span', metaInfo.colophon);
    setImportantFont(colSpan, FONT_SERIF, '10px');
    colLeft.append(colSpan, el('i'));
    const toggleRawBtn = el('button', '查看原文', 'ism-raw-toggle');
    toggleRawBtn.type = 'button';
    toggleRawBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const showingRaw = !rawPre.hidden;
        rawPre.hidden = showingRaw;
        richBody.hidden = !showingRaw;
        toggleRawBtn.textContent = showingRaw ? '查看原文' : '返回排版';
    });
    colophon.append(colLeft, toggleRawBtn);
    content.append(colophon);

    details.append(content);
    stage.append(details);
    root.append(stage);
    return root;
}
