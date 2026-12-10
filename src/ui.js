import { scanTaggedSummaries } from './manual.js';
import { KEY, clone, isStory, settingsOf, stripAnchorBlock, tag } from './model.js';
import { ARCHIVE_PROMPT, EXTRACT_PROMPT, FULL_PROMPT, STAGED_PROMPT } from './prompts.js';
import { detectCardKind, renderSummaryCard } from './renderer.js';

const el = (tagName, text, className = '') => {
    const node = document.createElement(tagName);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
};

function btn(text, action, className = 'menu_button') {
    const node = el('button', text, className);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
}

function downloadJson(name, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function birdTitle(text, className) {
    const wrap = el('span', undefined, className);
    wrap.append(el('i', undefined, 'fa-solid fa-crow im-bird-icon'), el('span', text));
    return wrap;
}

function modeName(mode) {
    if (mode === 'staged') return '分阶段总结';
    if (mode === 'archive') return '分卷总结';
    return '全量大总结';
}

export class MemoryUI {
    constructor(engine) {
        this.engine = engine;
        this.drawerEl = null;
        this.panelEl = null;
        this.activeTab = 'organize'; // 'organize' | 'memory' | 'settings'
        this.streamBox = null;
        this.streamMeta = null;
        this.extractModal = null;
        this.chatObserver = null;
        this.panelPos = null;
        this.outsideClickHandler = event => {
            if (!this.drawerEl || this.drawerEl.hidden) return;
            const dock = document.getElementById('interstellar-memory-button');
            if (this.drawerEl.contains(event.target) || dock?.contains(event.target)) return;
            this.closeDrawer();
        };
        this.engine.onStream = text => this.updateStreamLive(text);
    }

    context() { return this.engine.context(); }

    async attempt(action) {
        try {
            return await action();
        } catch (error) {
            this.engine.adapter.notify(error.message || String(error), 'error');
            await this.refresh();
        }
    }

    mount() {
        const form = document.getElementById('send_form');
        if (form && !document.getElementById('interstellar-memory-button')) {
            const dock = el('div', undefined, 'im-launch-dock');
            dock.id = 'interstellar-memory-dock';
            const launch = btn('✦', () => this.attempt(() => this.toggleDrawer()), 'menu_button');
            launch.id = 'interstellar-memory-button';
            launch.title = '星间记忆 · 丛鸦版';
            launch.setAttribute('aria-label', launch.title);
            dock.append(launch);
            form.prepend(dock);
        }
        this.mountSettingsEntry();
        this.mountFloorButtons();
        this.observeChat();
    }

    mountSettingsEntry() {
        const target = document.getElementById('extensions_settings2');
        if (!target || document.getElementById('interstellar-settings-entry')) return;
        const entry = el('div');
        entry.id = 'interstellar-settings-entry';
        const drawer = el('div', undefined, 'inline-drawer');
        const header = el('div', undefined, 'inline-drawer-toggle inline-drawer-header');
        const label = el('b');
        label.append(el('i', undefined, 'fa-solid fa-crow im-bird-icon'), el('span', ' 星间记忆 · 丛鸦版'));
        header.append(label, el('div', undefined, 'inline-drawer-icon fa-solid fa-circle-chevron-down down'));
        header.setAttribute('role', 'button');
        header.setAttribute('tabindex', '0');
        header.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); header.click(); }
        });
        const content = el('div', undefined, 'inline-drawer-content');
        const links = el('div', undefined, 'im-settings-links');
        links.append(
            btn('打开星间记忆管理面板', () => this.attempt(() => this.openPanel('organize'))),
            btn('打开副 API 与提示词设置', () => this.attempt(() => this.openPanel('settings'))),
        );
        content.append(links);
        drawer.append(header, content);
        entry.append(drawer);
        target.append(entry);
    }

    observeChat() {
        const chatNode = document.getElementById('chat');
        if (!chatNode || this.chatObserver) return;
        this.chatObserver = new MutationObserver(() => {
            if (this.mountingFloors) return;
            clearTimeout(this.mountTimer);
            this.mountTimer = setTimeout(() => this.mountFloorButtons(), 60);
        });
        this.chatObserver.observe(chatNode, { childList: true, subtree: true });
    }

    mountFloorButtons() {
        if (this.mountingFloors) return;
        this.mountingFloors = true;
        try {
            let settings = null;
            let chat = null;
            try {
                settings = this.engine.settings();
                chat = this.context().chat;
            } catch { /* no active chat yet */ }

            const nodes = document.querySelectorAll('#chat > .mes');
            for (const node of nodes) {
                const mesId = Number(node.getAttribute('mesid'));
                const bar = node.querySelector('.extraMesButtons');
                if (bar && !bar.querySelector('.im-extract-btn')) {
                    const icon = el('div', undefined, 'mes_button im-extract-btn fa-solid fa-bookmark');
                    icon.title = '星间记忆：从本楼提取锚定材料';
                    icon.setAttribute('role', 'button');
                    icon.setAttribute('tabindex', '0');
                    icon.addEventListener('click', event => {
                        event.stopPropagation();
                        const idx = Number(node.getAttribute('mesid'));
                        if (Number.isSafeInteger(idx) && idx >= 0) {
                            void this.attempt(() => this.openExtractDialog(idx));
                        }
                    });
                    bar.prepend(icon);
                }

                // Built-in 3-style summary card renderer (Full / Staged / Archive)
                if (settings?.enableBuiltInTheme && Array.isArray(chat) && Number.isSafeInteger(mesId) && mesId >= 0) {
                    const msg = chat[mesId];
                    const mesTextEl = node.querySelector('.mes_text');
                    if (msg && typeof msg.mes === 'string' && mesTextEl) {
                        const kind = detectCardKind(msg.mes, tag(msg)?.mode || '');
                        if (kind) {
                            const sig = kind + ':' + msg.mes.length + ':' + msg.mes.slice(-32);
                            const hasCard = !!mesTextEl.querySelector(':scope > .im-card');
                            if (!hasCard || mesTextEl.dataset.imCardSig !== sig) {
                                const card = renderSummaryCard(msg.mes, tag(msg)?.mode || '', this.engine.adapter.yaml());
                                if (card) {
                                    mesTextEl.replaceChildren(card);
                                    mesTextEl.dataset.imCardSig = sig;
                                }
                            }
                        }
                    }
                }
            }
        } finally {
            this.mountingFloors = false;
        }
    }

    // --- Level 1: Quick Drawer Menu ---
    async toggleDrawer() {
        if (this.drawerEl && !this.drawerEl.hidden) {
            this.closeDrawer();
            return;
        }
        await this.openDrawer();
    }

    closeDrawer() {
        if (this.drawerEl) this.drawerEl.hidden = true;
        document.removeEventListener('mousedown', this.outsideClickHandler);
    }

    async openDrawer() {
        if (!this.drawerEl) {
            this.drawerEl = el('div', undefined, 'im-drawer');
            this.drawerEl.id = 'interstellar-quick-drawer';
            document.body.append(this.drawerEl);
        }
        this.drawerEl.hidden = false;
        this.positionDrawer();
        document.addEventListener('mousedown', this.outsideClickHandler);
        await this.renderDrawer();
    }

    positionDrawer() {
        if (!this.drawerEl) return;
        const anchor = document.getElementById('interstellar-memory-button');
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        const width = Math.min(300, window.innerWidth - 20);
        this.drawerEl.style.width = width + 'px';
        const left = Math.max(10, Math.min(window.innerWidth - width - 10, rect.left + rect.width / 2 - width / 2));
        const bottom = Math.max(12, window.innerHeight - rect.top + 8);
        this.drawerEl.style.left = left + 'px';
        this.drawerEl.style.bottom = bottom + 'px';
    }

    async renderDrawer() {
        if (!this.drawerEl || this.drawerEl.hidden) return;
        this.drawerEl.replaceChildren();
        const header = el('div', undefined, 'im-drawer-head');
        header.append(birdTitle('星间记忆 · 丛鸦版', 'im-drawer-title'));
        const closeBtn = btn('✕', () => this.closeDrawer(), 'im-icon-btn');
        header.append(closeBtn);
        this.drawerEl.append(header);

        let stats;
        try {
            stats = await this.engine.stats();
        } catch (error) {
            this.drawerEl.append(el('p', error.message, 'im-warning'));
            return;
        }

        const meta = el('div', undefined, 'im-drawer-stats');
        meta.append(
            el('div', '新剧情 ' + stats.freshCount + ' 层 · ' + stats.freshTokens.toLocaleString() + ' Token'),
            el('div', '有效记忆 ' + stats.summaries.length + ' 份 · ' + stats.memoryTokens.toLocaleString() + ' Token'
                + (stats.grace ? ' · 暂留 ' + Math.min(stats.grace.target, stats.grace.progress) + '/' + stats.grace.target : '')),
        );
        this.drawerEl.append(meta);

        if (stats.error) {
            this.drawerEl.append(el('div', stats.error, 'im-warning im-compact-warn'));
        }

        if (stats.orphanedHiddenIds.length) {
            const orphanRow = el('div', undefined, 'im-alert-inline');
            orphanRow.append(el('span', '有 ' + stats.orphanedHiddenIds.length + ' 条原覆盖楼层仍隐藏'));
            orphanRow.append(btn('恢复显示', () => this.attempt(() => this.engine.restoreHiddenMessages(stats.orphanedHiddenIds)), 'menu_button im-btn-xs'));
            this.drawerEl.append(orphanRow);
        }

        const body = el('div', undefined, 'im-drawer-actions');
        if (stats.running) {
            const live = el('div', '正在流式生成（已收 ' + stats.streamChars + ' 字）…', 'im-live-pill');
            body.append(live);
            body.append(btn('手动终止', () => this.engine.cancel(), 'menu_button im-btn-danger'));
            body.append(btn('展开实时预览', () => { this.closeDrawer(); void this.openPanel('organize'); }, 'menu_button'));
        } else if (stats.hasDraft) {
            body.append(btn('查看并确认待应用草稿', () => { this.closeDrawer(); void this.openPanel('organize'); }, 'menu_button im-btn-primary'));
        } else {
            const modeLabel = modeName(stats.summaryMode);
            body.append(btn('立刻' + modeLabel, () => this.attempt(async () => {
                this.closeDrawer();
                if (!stats.autoApply) await this.openPanel('organize');
                await this.engine.generateDraft('primary');
            }), 'menu_button im-btn-primary'));

            const archiveBtn = btn(
                '分卷重压（' + stats.summaries.length + ' 份 · ' + stats.memoryTokens.toLocaleString() + ' Token）',
                () => this.attempt(async () => {
                    this.closeDrawer();
                    if (!stats.autoApply) await this.openPanel('organize');
                    await this.engine.generateDraft('archive');
                }),
            );
            archiveBtn.disabled = stats.summaries.length === 0;
            body.append(archiveBtn);
        }
        this.drawerEl.append(body);

        const toggleRow = el('label', undefined, 'im-drawer-toggle');
        const autoChk = el('input');
        autoChk.type = 'checkbox';
        autoChk.checked = stats.autoEnabled;
        autoChk.addEventListener('change', () => this.attempt(() => this.engine.saveSettings({ autoEnabled: autoChk.checked })));
        toggleRow.append(autoChk, el('span', '自动总结（' + (stats.autoEnabled ? '已开' : '已关') + '）'));
        this.drawerEl.append(toggleRow);

        const foot = el('div', undefined, 'im-drawer-foot');
        foot.append(
            btn('管理面板', () => { this.closeDrawer(); void this.openPanel('organize'); }, 'menu_button'),
            btn('记忆与材料', () => { this.closeDrawer(); void this.openPanel('memory'); }, 'menu_button'),
            btn('设置', () => { this.closeDrawer(); void this.openPanel('settings'); }, 'menu_button'),
        );
        this.drawerEl.append(foot);
    }

    // --- Level 2: Draggable Floating Panel (Mobile Centered) ---
    async openPanel(tab = 'organize') {
        this.activeTab = tab;
        if (!this.panelEl) {
            this.panelEl = el('div', undefined, 'im-float-panel');
            this.panelEl.id = 'interstellar-float-panel';
            document.body.append(this.panelEl);
        }
        this.panelEl.hidden = false;
        this.applyPanelPosition();
        await this.renderPanel();
    }

    closePanel() {
        if (this.panelEl) this.panelEl.hidden = true;
    }

    applyPanelPosition() {
        if (!this.panelEl) return;
        if (window.innerWidth <= 720) {
            this.panelEl.style.left = '';
            this.panelEl.style.top = '';
            return;
        }
        if (this.panelPos) {
            const left = Math.max(8, Math.min(window.innerWidth - 160, this.panelPos.left));
            const top = Math.max(8, Math.min(window.innerHeight - 120, this.panelPos.top));
            this.panelEl.style.left = left + 'px';
            this.panelEl.style.top = top + 'px';
            this.panelEl.style.transform = 'none';
        }
    }

    attachDrag(handle) {
        handle.addEventListener('mousedown', startEvent => {
            if (window.innerWidth <= 720 || startEvent.target.closest('button')) return;
            const rect = this.panelEl.getBoundingClientRect();
            const offsetX = startEvent.clientX - rect.left;
            const offsetY = startEvent.clientY - rect.top;
            this.panelEl.style.left = rect.left + 'px';
            this.panelEl.style.top = rect.top + 'px';
            this.panelEl.style.transform = 'none';

            const onMove = moveEvent => {
                const left = Math.max(0, Math.min(window.innerWidth - 120, moveEvent.clientX - offsetX));
                const top = Math.max(0, Math.min(window.innerHeight - 80, moveEvent.clientY - offsetY));
                this.panelPos = { left, top };
                this.panelEl.style.left = left + 'px';
                this.panelEl.style.top = top + 'px';
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
    }

    updateStreamLive(text) {
        if (this.streamBox && this.streamBox.isConnected) {
            this.streamBox.value = text;
            this.streamBox.scrollTop = this.streamBox.scrollHeight;
        }
        if (this.streamMeta && this.streamMeta.isConnected) {
            this.streamMeta.textContent = '正在流式生成… 已接收 ' + text.length + ' 字';
        }
    }

    async refresh() {
        this.mountFloorButtons();
        if (this.drawerEl && !this.drawerEl.hidden) await this.renderDrawer();
        if (this.panelEl && !this.panelEl.hidden) await this.renderPanel();
    }

    async renderPanel() {
        if (!this.panelEl || this.panelEl.hidden) return;
        this.streamBox = null;
        this.streamMeta = null;
        this.panelEl.replaceChildren();

        // Header + Tabs
        const header = el('div', undefined, 'im-panel-head');
        header.append(birdTitle('星间记忆 · 丛鸦版', 'im-panel-title'));
        const closeBtn = btn('✕', () => this.closePanel(), 'im-icon-btn');
        header.append(closeBtn);
        this.attachDrag(header);
        this.panelEl.append(header);

        const tabs = el('div', undefined, 'im-tabs');
        for (const [id, label] of [['organize', '整理'], ['memory', '记忆与材料'], ['settings', '设置']]) {
            const tabBtn = btn(label, () => { this.activeTab = id; void this.renderPanel(); },
                'im-tab' + (this.activeTab === id ? ' is-active' : ''));
            tabs.append(tabBtn);
        }
        this.panelEl.append(tabs);

        const content = el('div', undefined, 'im-panel-body');
        this.panelEl.append(content);

        let stats, settings;
        try {
            stats = await this.engine.stats();
            settings = this.engine.settings();
        } catch (error) {
            content.append(el('p', error.message, 'im-warning'));
            return;
        }

        if (this.activeTab === 'organize') {
            this.renderOrganizeTab(content, stats, settings);
        } else if (this.activeTab === 'memory') {
            this.renderMemoryTab(content, stats, settings);
        } else {
            this.renderSettingsTab(content, settings);
        }
    }

    renderOrganizeTab(container, stats, settings) {
        // Status strip
        const strip = el('div', undefined, 'im-stat-grid');
        const makeCard = (label, value) => {
            const card = el('div', undefined, 'im-stat-card');
            card.append(el('span', label, 'im-stat-label'), el('strong', value, 'im-stat-val'));
            return card;
        };
        strip.append(
            makeCard('未隐藏新剧情', stats.freshCount + ' 层 · ' + stats.freshTokens.toLocaleString() + ' Tok'),
            makeCard('有效总结', stats.summaries.length + ' 份 · ' + stats.memoryTokens.toLocaleString() + ' Tok'),
            makeCard('外部记忆', stats.externalCount + ' 份 · ' + stats.externalTokens.toLocaleString() + ' Tok'),
            makeCard('锚定 / 暂留', stats.anchorCount + ' 条 · ' + (stats.grace ? Math.min(stats.grace.target, stats.grace.progress) + '/' + stats.grace.target : '无暂留')),
        );
        container.append(strip);

        if (stats.externalSources.length) {
            container.append(el('div', '外部记忆来源：' + stats.externalSources.map(s => s.label).join('、'), 'im-note'));
        }
        if (stats.error) {
            container.append(el('div', stats.error, 'im-warning'));
        }
        if (stats.orphanedHiddenIds.length) {
            const box = el('div', undefined, 'im-alert-inline');
            box.append(el('span', '检测到上次总结楼已删除，但仍有 ' + stats.orphanedHiddenIds.length + ' 条原覆盖楼层处于隐藏状态。'));
            box.append(btn('恢复这些楼层显示', () => this.attempt(() => this.engine.restoreHiddenMessages(stats.orphanedHiddenIds)), 'menu_button'));
            container.append(box);
        }

        // Mode selector (Full vs Staged: explicit radio cards) + Range selector
        const modeBlock = el('div', undefined, 'im-mode-block');
        const modeHeader = el('div', undefined, 'im-item-head');
        modeHeader.append(el('span', '总结模式（二选一）', 'im-section-title'));

        const rangeWrap = el('div', undefined, 'im-range-wrap');
        const rangeSelect = el('select', undefined, 'text_pole im-inline-select');
        rangeSelect.append(new Option('范围：全部未隐藏', 'all'), new Option('范围：仅前 N 楼', 'count'));
        rangeSelect.value = settings.rangeMode;
        const countInput = el('input', undefined, 'text_pole im-inline-num');
        countInput.type = 'number';
        countInput.min = '1';
        countInput.value = String(settings.rangeCount);
        countInput.hidden = settings.rangeMode !== 'count';
        rangeSelect.addEventListener('change', () => {
            countInput.hidden = rangeSelect.value !== 'count';
            void this.attempt(() => this.engine.saveSettings({ rangeMode: rangeSelect.value }));
        });
        countInput.addEventListener('change', () => {
            const val = Math.max(1, parseInt(countInput.value, 10) || 40);
            countInput.value = String(val);
            void this.attempt(() => this.engine.saveSettings({ rangeCount: val }));
        });
        rangeWrap.append(rangeSelect, countInput);
        modeHeader.append(rangeWrap);
        modeBlock.append(modeHeader);

        const modeCards = el('div', undefined, 'im-mode-cards');
        const modeOptions = [
            { id: 'full', title: '全量大总结', desc: '滚雪球总账，整合并隐藏旧总结' },
            { id: 'staged', title: '分阶段总结', desc: '只总结本阶段增量，保留前阶段总结' },
        ];
        for (const opt of modeOptions) {
            const active = settings.summaryMode === opt.id;
            const card = el('button', undefined, 'im-mode-card' + (active ? ' is-active' : ''));
            card.type = 'button';
            card.disabled = stats.running;
            card.setAttribute('aria-pressed', active ? 'true' : 'false');
            const top = el('div', undefined, 'im-mode-card-top');
            top.append(el('span', active ? '●' : '○', 'im-radio-dot'), el('strong', opt.title));
            card.append(top, el('span', opt.desc, 'im-mode-card-desc'));
            card.addEventListener('click', () => this.attempt(() => this.engine.saveSettings({ summaryMode: opt.id })));
            modeCards.append(card);
        }
        modeBlock.append(modeCards);

        // Cross-mode hint when existing summaries differ from currently selected mode
        if (stats.summaries.length > 0) {
            const hasFullOrArchive = stats.summaries.some(s => s.mode === 'full' || s.mode === 'archive');
            const hasStaged = stats.summaries.some(s => s.mode === 'staged');
            if (settings.summaryMode === 'staged' && hasFullOrArchive && !hasStaged) {
                modeBlock.append(el('div', '衔接提示：当前已有全量/卷宗总结，切换分段后将以其为前情基线，新增第 1 阶段总结并保留旧总结。', 'im-note'));
            } else if (settings.summaryMode === 'full' && (hasStaged || stats.summaries.length > 1)) {
                modeBlock.append(el('div', '衔接提示：执行全量大总结时，将自动整合当前 ' + stats.summaries.length + ' 份可见总结与新剧情，合并为 1 份最新总账。', 'im-note'));
            }
        }
        container.append(modeBlock);

        // Main state machine: running / draft / idle
        if (stats.running) {
            const meta = el('div', '正在流式生成… 已接收 ' + this.engine.streamText.length + ' 字', 'im-live-pill');
            const box = el('textarea', undefined, 'text_pole im-editor-box');
            box.readOnly = true;
            box.value = this.engine.streamText;
            this.streamMeta = meta;
            this.streamBox = box;
            const actions = el('div', undefined, 'im-actions');
            actions.append(btn('手动终止', () => this.engine.cancel(), 'menu_button im-btn-danger'));
            container.append(meta, box, actions);
        } else if (this.engine.draft) {
            const draft = this.engine.draft;
            container.append(el('div', '待确认草稿 · ' + modeName(draft.mode) + (draft.incomplete ? '（未完成，可断点续写）' : ''), 'im-section-title'));
            if (draft.warnings?.length) {
                container.append(el('div', draft.warnings.join('\n'), 'im-warning'));
            }
            const editor = el('textarea', undefined, 'text_pole im-editor-box');
            editor.value = draft.raw;
            const actions = el('div', undefined, 'im-actions');
            const continueBtn = btn(
                '接着续写',
                () => this.attempt(() => this.engine.continueDraft(editor.value)),
                'menu_button' + (draft.incomplete ? ' im-btn-primary' : ''),
            );
            const applyBtn = btn(
                '确认应用并隐藏',
                () => this.attempt(() => this.engine.applyDraft(draft, editor.value)),
                'menu_button' + (draft.incomplete ? '' : ' im-btn-primary'),
            );
            actions.append(
                ...(draft.incomplete ? [continueBtn, applyBtn] : [applyBtn, continueBtn]),
                btn('重新生成', () => this.attempt(async () => {
                    const reqMode = draft.requestedMode || draft.mode;
                    const replaceId = draft.replaceSummaryId;
                    this.engine.discardDraft();
                    await this.engine.generateDraft(reqMode, replaceId ? { replaceSummaryId: replaceId } : {});
                }), 'menu_button'),
                btn('丢弃草稿', () => this.engine.discardDraft(), 'menu_button'),
            );
            container.append(editor, actions);
        } else {
            const actions = el('div', undefined, 'im-actions');
            actions.append(
                btn('开始' + modeName(settings.summaryMode), () => this.attempt(() => this.engine.generateDraft('primary')), 'menu_button im-btn-primary'),
            );
            const archiveBtn = btn('分卷重压已有总结（' + stats.summaries.length + ' 份）', () => this.attempt(() => this.engine.generateDraft('archive')));
            archiveBtn.disabled = stats.summaries.length === 0;
            actions.append(archiveBtn);
            container.append(actions);

            // Optional selective archive when multiple summaries exist
            if (stats.summaries.length > 1) {
                const details = el('details', undefined, 'im-fold');
                details.append(el('summary', '选择性分卷重压（指定要合并的总结楼）'));
                const checks = [];
                for (const item of stats.summaries) {
                    const row = el('label', undefined, 'im-check-row');
                    const chk = el('input');
                    chk.type = 'checkbox';
                    chk.checked = true;
                    chk.value = item.id;
                    checks.push(chk);
                    row.append(chk, el('span', '#' + item.index + ' · ' + modeName(item.mode) + ' · ' + item.tokens.toLocaleString() + ' Tok'));
                    details.append(row);
                }
                details.append(btn('仅重压勾选的总结', () => this.attempt(() => {
                    const ids = checks.filter(c => c.checked).map(c => c.value);
                    return this.engine.generateDraft('archive', { targetSummaryIds: ids });
                }), 'menu_button'));
                container.append(details);
            }
        }

        // Manual adoption fold if candidates exist
        if (stats.manualCount > 0) {
            const fold = el('details', undefined, 'im-fold');
            fold.append(el('summary', '检测到 ' + stats.manualCount + ' 条未接管的手动总结（点击接管）'));
            const handle = this.engine.adapter.capture();
            const found = scanTaggedSummaries(handle.chat, this.engine.adapter.yaml()).candidates;
            for (const cand of found) {
                const row = el('div', undefined, 'im-manual-row');
                row.append(el('strong', '#' + cand.index + ' · ' + modeName(cand.mode)));
                const startIn = el('input', undefined, 'text_pole im-inline-num');
                startIn.type = 'number'; startIn.min = '0'; startIn.value = '0';
                const endIn = el('input', undefined, 'text_pole im-inline-num');
                endIn.type = 'number'; endIn.min = '0'; endIn.value = String(Math.max(0, cand.index - 1));
                const adoptBtn = btn('接管并隐藏', () => this.attempt(() => this.engine.adoptManual({
                    index: cand.index,
                    start: Number(startIn.value),
                    end: Number(endIn.value),
                })), 'menu_button im-btn-xs');
                row.append(el('span', '覆盖 #'), startIn, el('span', '至 #'), endIn, adoptBtn);
                fold.append(row);
            }
            container.append(fold);
        }

        // Utility footer
        const utilBar = el('div', undefined, 'im-util-bar');
        const undoBtn = btn('撤销上次整理', () => this.attempt(() => this.engine.undo()), 'menu_button');
        undoBtn.disabled = !stats.canUndo || stats.running;
        utilBar.append(
            undoBtn,
            btn('手动备份聊天', () => this.attempt(() => this.engine.createManualBackup()), 'menu_button'),
            btn('导出记忆 JSON', () => this.attempt(() => {
                const c = this.context();
                downloadJson('interstellar-scrubjay-memory.json', {
                    exportedAt: new Date().toISOString(),
                    chatId: c.chatId,
                    state: clone(this.engine.state()),
                    summaries: c.chat.filter(m => m.extra?.[KEY]?.kind === 'summary').map(clone),
                });
            }), 'menu_button'),
        );
        container.append(utilBar);
    }

    renderMemoryTab(container, stats, settings) {
        // Section 1: Visible summaries management
        container.append(el('div', '当前可见总结（' + stats.summaries.length + ' 份）', 'im-section-title'));
        if (!stats.summaries.length) {
            container.append(el('p', '尚无总结楼层。在「整理」页发起一次总结即可生成。', 'im-note'));
        } else {
            const handle = this.engine.adapter.capture();
            for (const info of stats.summaries) {
                const card = el('div', undefined, 'im-item-card');
                const head = el('div', undefined, 'im-item-head');
                head.append(el('strong', '#' + info.index + ' · ' + modeName(info.mode)
                    + (info.stageNumber ? '（第 ' + info.stageNumber + ' 阶段）' : '')));
                head.append(el('span', info.tokens.toLocaleString() + ' Tok · 覆盖 ' + info.coveredCount + ' 楼', 'im-note'));
                card.append(head);

                if (info.staleness.stale) {
                    const warnRow = el('div', undefined, 'im-stale-row');
                    warnRow.append(el('span', '⚠ ' + info.staleness.summary, 'im-warning'));
                    warnRow.append(
                        btn('忽略', () => this.attempt(() => this.engine.acknowledgeStale(info.id)), 'menu_button im-btn-xs'),
                        btn('重跑该段', () => this.attempt(async () => {
                            this.activeTab = 'organize';
                            await this.renderPanel();
                            await this.engine.generateDraft('regenerate', { replaceSummaryId: info.id });
                        }), 'menu_button im-btn-xs'),
                    );
                    card.append(warnRow);
                }

                const msg = handle.chat.find(m => tag(m)?.id === info.id);
                const editorWrap = el('div', undefined, 'im-inline-editor');
                editorWrap.hidden = true;
                const ta = el('textarea', undefined, 'text_pole im-editor-box');
                ta.value = stripAnchorBlock(msg?.mes || '');
                const saveEditBtn = btn('保存修改', () => this.attempt(() => this.engine.updateSummaryText(info.id, ta.value)), 'menu_button im-btn-primary im-btn-xs');
                editorWrap.append(ta, saveEditBtn);

                const rowActions = el('div', undefined, 'im-actions');
                rowActions.append(
                    btn('编辑正文', () => { editorWrap.hidden = !editorWrap.hidden; }, 'menu_button im-btn-xs'),
                    btn('删除并恢复旧楼', () => this.attempt(() => this.engine.deleteSummary(info.id, true)), 'menu_button im-btn-xs'),
                    btn('仅删除总结', () => this.attempt(() => this.engine.deleteSummary(info.id, false)), 'menu_button im-btn-xs'),
                );
                card.append(rowActions, editorWrap);
                container.append(card);
            }
        }

        // Section 2: Lightweight Anchor Materials (never compressed)
        container.append(el('div', '锚定材料（轻量硬事实 · 全量注入 · 不随压缩滚动）', 'im-section-title'));
        const anchorList = el('div', undefined, 'im-anchor-list');
        if (!settings.anchors.length) {
            anchorList.append(el('p', '暂无锚定条目。可点击任意楼层操作栏的书签图标自动提取，或在下方手动添加。', 'im-note'));
        } else {
            for (const anchor of settings.anchors) {
                const row = el('div', undefined, 'im-anchor-row');
                const input = el('textarea', undefined, 'text_pole im-anchor-ta');
                input.rows = 2;
                input.value = anchor.text;
                input.addEventListener('change', () => this.attempt(() => this.engine.updateAnchor(anchor.id, input.value)));
                const del = btn('✕', () => this.attempt(() => this.engine.removeAnchor(anchor.id)), 'im-icon-btn');
                row.append(input, del);
                anchorList.append(row);
            }
        }
        container.append(anchorList);

        const addRow = el('div', undefined, 'im-add-row');
        const newAnchorInput = el('input', undefined, 'text_pole');
        newAnchorInput.placeholder = '输入一条简短的长期锁定事实，回车或点击添加…';
        const doAdd = () => this.attempt(async () => {
            if (!newAnchorInput.value.trim()) return;
            await this.engine.addAnchors([newAnchorInput.value.trim()]);
            newAnchorInput.value = '';
        });
        newAnchorInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); void doAdd(); } });
        addRow.append(newAnchorInput, btn('添加锚定', doAdd, 'menu_button'));
        container.append(addRow);

        // Section 3: Supplemental notes (foldable)
        const supp = el('details', undefined, 'im-fold');
        supp.append(el('summary', '其他补充材料（活跃伏笔 / 补充档案 / 相关设定）'));
        const mkTa = (label, val) => {
            const w = el('label', undefined, 'im-field');
            w.append(el('span', label));
            const t = el('textarea', undefined, 'text_pole');
            t.rows = 3;
            t.value = val;
            w.append(t);
            supp.append(w);
            return t;
        };
        const fsTa = mkTa('活跃伏笔补充', settings.foreshadowing);
        const notesTa = mkTa('补充剧情档案', settings.archiveNotes);
        const setTa = mkTa('相关角色与世界设定', settings.relevantSettings);
        supp.append(btn('保存补充材料', () => this.attempt(async () => {
            await this.engine.saveSettings({
                foreshadowing: fsTa.value,
                archiveNotes: notesTa.value,
                relevantSettings: setTa.value,
            });
            this.engine.adapter.notify('已保存补充材料。', 'success');
        }), 'menu_button im-btn-primary'));
        container.append(supp);
    }

    renderSettingsTab(container, settings) {
        const mkCheck = (parent, label, checked) => {
            const row = el('label', undefined, 'im-check-row');
            const inp = el('input'); inp.type = 'checkbox'; inp.checked = !!checked;
            row.append(inp, el('span', label));
            parent.append(row);
            return inp;
        };
        const mkInput = (parent, label, value, type = 'text', placeholder = '') => {
            const w = el('label', undefined, 'im-field');
            w.append(el('span', label));
            const inp = el('input', undefined, 'text_pole');
            inp.type = type;
            inp.value = String(value ?? '');
            if (placeholder) inp.placeholder = placeholder;
            if (type === 'number') { inp.min = '0'; inp.step = '1'; }
            w.append(inp);
            parent.append(w);
            return inp;
        };

        // 1. General & Behavior
        const secGeneral = el('details', undefined, 'im-fold');
        secGeneral.open = true;
        secGeneral.append(el('summary', '常规行为与衔接'));
        const autoApply = mkCheck(secGeneral, '静默直接应用（关闭时：生成后先预览微调再落盘）', settings.autoApply);
        const useRegex = mkCheck(secGeneral, '按酒馆发送正则读取楼层（适配星间预设，推荐开启）', settings.usePromptRegex);
        const incExt = mkCheck(secGeneral, '读取其他插件记忆（含酒馆原生总结与柏宝书）', settings.includeExternalMemory);
        const detManual = mkCheck(secGeneral, '检测聊天中手动生成的总结标签', settings.detectManualSummaries);
        const builtInTheme = mkCheck(secGeneral, '启用丛鸦版内置总结美化（全量 / 分段 / 卷宗三套独立结构化排版）', settings.enableBuiltInTheme);
        const graceIn = mkInput(secGeneral, '暂留衔接楼层数（总结完先留最近几楼不藏，0 表示立刻全藏）', settings.graceCount, 'number');
        container.append(secGeneral);

        // 1b. Automatic background summary (checkbox conditions + OR/AND)
        const secAuto = el('details', undefined, 'im-fold');
        secAuto.open = true;
        secAuto.append(el('summary', '自动后台总结（勾选生效，未勾选不触发）'));
        const autoEn = mkCheck(secAuto, '启用自动后台总结', settings.autoEnabled);

        const mkCondRow = (checked, label, value, suffix) => {
            const row = el('div', undefined, 'im-cond-row');
            const chk = el('input');
            chk.type = 'checkbox';
            chk.checked = !!checked;
            const num = el('input', undefined, 'text_pole im-inline-num-wide');
            num.type = 'number';
            num.min = '1';
            num.step = '1';
            num.value = String(value);
            num.disabled = !chk.checked;
            chk.addEventListener('change', () => { num.disabled = !chk.checked; updateLogicVis(); });
            row.append(chk, el('span', label), num, el('span', suffix));
            secAuto.append(row);
            return { chk, num };
        };

        let logicWrap;
        const updateLogicVis = () => {
            if (!logicWrap) return;
            logicWrap.hidden = !(autoMsgCond.chk.checked && autoTokCond.chk.checked);
        };
        const autoMsgCond = mkCondRow(settings.autoByMessages, '未隐藏剧情层数 ≥', settings.autoMessages, '层');
        const autoTokCond = mkCondRow(settings.autoByTokens, '未隐藏剧情 Token ≥', settings.autoTokens, 'Token');

        logicWrap = el('label', undefined, 'im-field');
        logicWrap.append(el('span', '同时勾选两项时的触发关系'));
        const autoLogicSel = el('select', undefined, 'text_pole');
        autoLogicSel.append(
            new Option('满足任一即触发（OR · 推荐）', 'or'),
            new Option('必须同时满足才触发（AND）', 'and'),
        );
        autoLogicSel.value = settings.autoLogic || 'or';
        logicWrap.append(autoLogicSel);
        secAuto.append(logicWrap);
        updateLogicVis();
        container.append(secAuto);

        // 2. Secondary API & Routing
        const secApi = el('details', undefined, 'im-fold');
        secApi.open = true;
        secApi.append(el('summary', '副 API 配置与模型路由（推荐用于轻量记忆提取或低成本总结）'));
        const secEn = mkCheck(secApi, '启用副 API（OpenAI 兼容流式接口）', settings.secondaryApiEnabled);

        const importStatus = el('div', '', 'im-note');
        const secUrl = mkInput(secApi, '副 API Base URL', settings.secondaryApiUrl, 'text', '例如 https://api.openai.com/v1');
        const secKey = mkInput(secApi, '副 API Key', settings.secondaryApiKey, 'password', 'sk-...');

        // Model field + fetched model dropdown
        const modelField = el('div', undefined, 'im-field');
        modelField.append(el('span', '副 API 模型名'));
        const modelRow = el('div', undefined, 'im-add-row');
        const secModel = el('input', undefined, 'text_pole');
        secModel.type = 'text';
        secModel.value = String(settings.secondaryApiModel ?? '');
        secModel.placeholder = '例如 gpt-4o-mini / gemini-2.5-flash';
        const modelSelect = el('select', undefined, 'text_pole im-model-select');
        modelSelect.hidden = true;
        modelSelect.addEventListener('change', () => {
            if (modelSelect.value) secModel.value = modelSelect.value;
        });
        const fetchModelsBtn = btn('拉取模型', () => this.attempt(async () => {
            importStatus.textContent = '正在拉取可用模型列表…';
            const models = await this.engine.adapter.fetchSecondaryModels({
                secondaryApiUrl: secUrl.value,
                secondaryApiKey: secKey.value,
            });
            modelSelect.replaceChildren(new Option('— 选择拉取到的模型（共 ' + models.length + ' 个）—', ''));
            for (const m of models) modelSelect.append(new Option(m, m));
            if (models.includes(secModel.value.trim())) modelSelect.value = secModel.value.trim();
            modelSelect.hidden = false;
            importStatus.textContent = '已拉取 ' + models.length + ' 个可用模型，可在下拉框中直接选择。';
        }), 'menu_button');
        modelRow.append(secModel, fetchModelsBtn);
        modelField.append(modelRow, modelSelect);
        secApi.append(modelField);

        const apiQuickActions = el('div', undefined, 'im-actions');
        apiQuickActions.append(
            btn('一键导入酒馆当前 API', () => this.attempt(() => {
                const info = this.engine.adapter.readCurrentPrimaryApiConfig();
                if (info.baseUrl) secUrl.value = info.baseUrl;
                if (info.model) secModel.value = info.model;
                if (info.apiKey) secKey.value = info.apiKey;
                secEn.checked = true;
                importStatus.textContent = '已从酒馆当前源（' + info.source + '）导入地址与模型'
                    + (info.keyFound ? '及 Key。' : '；酒馆安全策略未在前端暴露明文 Key，请手动补填副 API Key 后点击拉取或测试。');
            }), 'menu_button'),
            btn('测试副 API 连接', () => this.attempt(async () => {
                importStatus.textContent = '正在测试连接…';
                const res = await this.engine.adapter.testSecondaryApi({
                    secondaryApiUrl: secUrl.value,
                    secondaryApiKey: secKey.value,
                    secondaryApiModel: secModel.value,
                });
                importStatus.textContent = '连接成功 · ' + res.latencyMs + 'ms · ' + (res.streamed ? '支持流式' : 'JSON 响应') + ' · 返回：' + res.preview;
            }), 'menu_button'),
        );
        secApi.append(apiQuickActions, importStatus);

        const mkRouteSelect = (label, value) => {
            const w = el('label', undefined, 'im-field');
            w.append(el('span', label));
            const s = el('select', undefined, 'text_pole');
            s.append(new Option('使用酒馆当前主 API', 'primary'), new Option('优先使用副 API（未启用时回退主 API）', 'secondary'));
            s.value = value;
            w.append(s);
            secApi.append(w);
            return s;
        };
        const sumRoute = mkRouteSelect('总结任务（全量 / 分段 / 分卷）路由', settings.summaryRoute);
        const extRoute = mkRouteSelect('楼层「记忆提取」路由', settings.extractRoute);
        container.append(secApi);

        // 3. Customizable Prompts (with native-style expand editor button)
        const secPrompts = el('details', undefined, 'im-fold');
        secPrompts.append(el('summary', '自定义提示词（自由删改模块，留空使用内置默认）'));
        const mkPromptEditor = (label, value, fallback) => {
            const w = el('div', undefined, 'im-field');
            const head = el('div', undefined, 'im-item-head');
            head.append(el('span', label));
            const ta = el('textarea', undefined, 'text_pole im-prompt-ta');
            ta.rows = 6;
            ta.spellcheck = false;
            ta.value = value || fallback;
            const headBtns = el('div', undefined, 'im-actions im-actions-tight');
            const expandBtn = el('button', undefined, 'menu_button im-btn-xs');
            expandBtn.type = 'button';
            expandBtn.title = '放大编辑提示词';
            expandBtn.append(el('i', undefined, 'fa-solid fa-maximize'), el('span', '放大编辑'));
            expandBtn.addEventListener('click', () => this.openExpandEditor(label, ta.value, nextVal => { ta.value = nextVal; }));
            headBtns.append(
                expandBtn,
                btn('恢复默认', () => { ta.value = fallback; }, 'menu_button im-btn-xs'),
            );
            head.append(headBtns);
            w.append(head, ta);
            secPrompts.append(w);
            return ta;
        };
        const fullTa = mkPromptEditor('全量大总结提示词', settings.fullPrompt, FULL_PROMPT);
        const stagedTa = mkPromptEditor('分阶段总结提示词', settings.stagedPrompt, STAGED_PROMPT);
        const archiveTa = mkPromptEditor('分卷总结提示词', settings.archivePrompt, ARCHIVE_PROMPT);
        const extractTa = mkPromptEditor('楼层记忆提取提示词', settings.extractPrompt, EXTRACT_PROMPT);
        container.append(secPrompts);

        // 4. Advanced Capacity (collapsed by default — automatic protection works out of the box)
        const secAdv = el('details', undefined, 'im-fold');
        secAdv.append(el('summary', '高级容量选项（默认自动适配，一般无需调整）'));
        secAdv.append(el('p', '插件会自动读取酒馆当前上下文上限，并在接近上限时温和提示分批总结；仅当遇到接口截断或使用特殊反代时才需要手动微调。', 'im-note'));
        const respTokIn = mkInput(secAdv, '总结最大输出长度（max_tokens）', settings.responseTokens, 'number');
        const ctxIn = mkInput(secAdv, '手动指定模型总窗口（0 = 自动跟随酒馆设置）', settings.contextLimit, 'number');
        container.append(secAdv);

        // Save button
        const saveBar = el('div', undefined, 'im-actions');
        saveBar.append(btn('保存全部设置', () => this.attempt(async () => {
            await this.engine.saveSettings({
                autoApply: autoApply.checked,
                usePromptRegex: useRegex.checked,
                includeExternalMemory: incExt.checked,
                detectManualSummaries: detManual.checked,
                enableBuiltInTheme: builtInTheme.checked,
                autoEnabled: autoEn.checked,
                autoByMessages: autoMsgCond.chk.checked,
                autoByTokens: autoTokCond.chk.checked,
                autoLogic: autoLogicSel.value,
                graceCount: Number(graceIn.value),
                autoMessages: Number(autoMsgCond.num.value),
                autoTokens: Number(autoTokCond.num.value),
                responseTokens: Number(respTokIn.value),
                contextLimit: Number(ctxIn.value),
                secondaryApiEnabled: secEn.checked,
                secondaryApiUrl: secUrl.value.trim(),
                secondaryApiKey: secKey.value.trim(),
                secondaryApiModel: secModel.value.trim(),
                summaryRoute: sumRoute.value,
                extractRoute: extRoute.value,
                fullPrompt: fullTa.value === FULL_PROMPT ? '' : fullTa.value,
                stagedPrompt: stagedTa.value === STAGED_PROMPT ? '' : stagedTa.value,
                archivePrompt: archiveTa.value === ARCHIVE_PROMPT ? '' : archiveTa.value,
                extractPrompt: extractTa.value === EXTRACT_PROMPT ? '' : extractTa.value,
            });
            this.engine.adapter.notify('设置已保存到当前聊天。', 'success');
        }), 'menu_button im-btn-primary'));
        container.append(saveBar);
    }

    // --- Expanded Fullscreen-like Prompt Editor ---
    openExpandEditor(title, initialValue, onConfirm) {
        const backdrop = el('div', undefined, 'im-expand-backdrop');
        const modal = el('div', undefined, 'im-expand-modal');
        const head = el('div', undefined, 'im-panel-head');
        head.append(birdTitle('放大编辑 · ' + title, 'im-panel-title'));
        const close = () => backdrop.remove();
        head.append(btn('✕', close, 'im-icon-btn'));

        const body = el('div', undefined, 'im-panel-body im-expand-body');
        const ta = el('textarea', undefined, 'text_pole im-expand-ta');
        ta.spellcheck = false;
        ta.value = initialValue;

        const foot = el('div', undefined, 'im-actions');
        foot.append(
            btn('确认回填', () => { onConfirm(ta.value); close(); }, 'menu_button im-btn-primary'),
            btn('取消', close, 'menu_button'),
        );
        body.append(ta, foot);
        modal.append(head, body);
        backdrop.append(modal);
        backdrop.addEventListener('mousedown', e => { if (e.target === backdrop) close(); });
        document.body.append(backdrop);
        ta.focus();
    }

    // --- Floor Memory Extraction Floating Dialog ---
    async openExtractDialog(floorIndex) {
        if (this.extractModal) this.extractModal.remove();
        const modal = el('div', undefined, 'im-extract-modal');
        this.extractModal = modal;

        const head = el('div', undefined, 'im-panel-head');
        head.append(birdTitle('楼层 #' + floorIndex + ' 记忆提取', 'im-panel-title'));
        head.append(btn('✕', () => {
            if (this.engine.running && this.engine.runningTask === 'extract') this.engine.cancel();
            modal.remove();
            this.extractModal = null;
        }, 'im-icon-btn'));
        modal.append(head);

        const body = el('div', undefined, 'im-panel-body');
        const status = el('div', '正在流式提取值得长期锚定的细节…', 'im-live-pill');
        const preview = el('pre', '', 'im-extract-preview');
        const stopBtn = btn('手动终止', () => this.engine.cancel(), 'menu_button im-btn-danger');
        body.append(status, preview, stopBtn);
        modal.append(body);
        document.body.append(modal);

        try {
            const result = await this.engine.extractAnchorsFromFloor(floorIndex, text => {
                preview.textContent = text;
            });
            body.replaceChildren();
            if (!result.items.length) {
                body.append(el('p', '本楼未识别出需要长期锁定的特殊锚点细节。', 'im-note'));
                body.append(btn('关闭', () => { modal.remove(); this.extractModal = null; }, 'menu_button'));
                return;
            }
            body.append(el('div', '勾选并微调需要转入锚定材料的条目（来源通道：' + (result.route === 'secondary' ? '副 API' : '主 API') + '）：', 'im-note'));
            const rows = [];
            for (const text of result.items) {
                const row = el('div', undefined, 'im-anchor-row');
                const chk = el('input'); chk.type = 'checkbox'; chk.checked = true;
                const inp = el('textarea', undefined, 'text_pole im-anchor-ta');
                inp.rows = 2;
                inp.value = text;
                row.append(chk, inp);
                body.append(row);
                rows.push({ chk, inp });
            }
            const actions = el('div', undefined, 'im-actions');
            actions.append(
                btn('一键加入锚定材料', () => this.attempt(async () => {
                    const selected = rows.filter(r => r.chk.checked).map(r => r.inp.value.trim()).filter(Boolean);
                    if (!selected.length) throw new Error('请至少勾选一条锚定材料。');
                    await this.engine.addAnchors(selected, floorIndex);
                    this.engine.adapter.notify('已加入 ' + selected.length + ' 条锚定材料。', 'success');
                    modal.remove();
                    this.extractModal = null;
                }), 'menu_button im-btn-primary'),
                btn('取消', () => { modal.remove(); this.extractModal = null; }, 'menu_button'),
            );
            body.append(actions);
        } catch (error) {
            body.replaceChildren();
            body.append(el('p', error.message || '提取已中止。', 'im-warning'));
            body.append(btn('关闭', () => { modal.remove(); this.extractModal = null; }, 'menu_button'));
        }
    }
}
