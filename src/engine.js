import { scanTaggedSummaries } from './manual.js';
import {
    KEY, clone, uuid, tag, isStory, isSummary, ensureIds, chatHash, contentHash,
    stateOf, settingsOf, activeOf, visibleSummaries, coveredMessageIds,
    checkSummaryStaleness, stripAnchorBlock, attachAnchorBlock,
    hiddenPlan, graceProgress, setHidden, shouldAuto, validateSettings,
} from './model.js';
import { buildRequest } from './prompts.js';
import { parseResult, parseExtractedAnchors } from './schema.js';

export class MemoryEngine {
    constructor(adapter, changed = () => {}) {
        this.adapter = adapter;
        this.changed = changed;
        this.running = false;
        this.runningTask = '';
        this.streamText = '';
        this.abortController = null;
        this.draft = null;
        this.orphanAlert = null;
        this.manualNotice = '';
        this.onStream = null;
    }

    context() { return this.adapter.context(); }
    state() { return stateOf(this.context()); }
    settings() { return settingsOf(this.state()); }

    async saveSettings(partial) {
        const handle = this.adapter.capture();
        const state = this.state();
        const merged = validateSettings({ ...settingsOf(state), ...partial });
        state.settings = merged;
        // Keep the latest active summary's anchor block in sync whenever anchors change.
        this.syncAnchorBlockOnLatest(handle.chat, state, merged);
        await this.adapter.save(handle);
        this.changed();
        return merged;
    }

    parseStageNumberFromText(text) {
        if (typeof text !== 'string') return null;
        const match = text.match(/阶段序号\s*[:：]\s*["']?第?\s*(\d+)/);
        if (!match) return null;
        const n = Number(match[1]);
        return Number.isSafeInteger(n) && n > 0 ? n : null;
    }

    nextStageNumber(chat) {
        const staged = visibleSummaries(chat).filter(m => tag(m)?.mode === 'staged');
        if (!staged.length) return 1;
        const maxStage = staged.reduce((max, m, idx) => {
            const fromText = this.parseStageNumberFromText(m.mes);
            const n = fromText ?? Number(tag(m)?.stageNumber);
            return Math.max(max, Number.isSafeInteger(n) && n > 0 ? n : idx + 1);
        }, 0);
        return maxStage + 1;
    }

    syncStageCount(chat, state) {
        const staged = visibleSummaries(chat).filter(m => tag(m)?.mode === 'staged');
        state.stageCount = staged.length ? this.nextStageNumber(chat) - 1 : 0;
    }

    syncAnchorBlockOnLatest(chat, state, settings) {
        const visible = visibleSummaries(chat);
        if (!visible.length) return false;
        let touched = false;
        const latest = activeOf(chat, state) || visible[visible.length - 1];
        for (const msg of visible) {
            const cleaned = stripAnchorBlock(msg.mes);
            const desired = msg === latest
                ? attachAnchorBlock(cleaned, settings.anchors, settings.lockedText)
                : cleaned;
            if (msg.mes !== desired) {
                msg.mes = desired;
                touched = true;
            }
        }
        return touched;
    }

    async storyInput(handle, messages, settings) {
        const prepared = await this.adapter.promptMessages(handle.chat, messages, settings);
        this.adapter.assertCurrent(handle);
        const records = prepared
            .filter(record => record.text.trim())
            .map(({ message, text }) => ({
                id: tag(message)?.id,
                role: message.is_user ? 'user' : 'assistant',
                name: message.name,
                text,
            }));
        const text = records.map(r => (r.role === 'user' ? '用户' : r.name || 'AI') + ': ' + r.text).join('\n\n');
        return { prepared, records, count: messages.length, text };
    }

    async stats() {
        const handle = this.adapter.capture();
        const state = this.state();
        const settings = settingsOf(state);
        ensureIds(handle.chat);

        const covered = coveredMessageIds(handle.chat);
        const freshStories = handle.chat.filter(m => isStory(m) && !covered.has(tag(m).id));
        const visible = visibleSummaries(handle.chat);

        const storyData = await this.storyInput(handle, freshStories, settings);
        const external = await this.adapter.externalMemory(settings);

        const summaryInfos = await Promise.all(visible.map(async msg => {
            const index = handle.chat.indexOf(msg);
            const meta = tag(msg);
            const cleanText = stripAnchorBlock(msg.mes);
            const [tokens, staleness] = await Promise.all([
                this.adapter.tokens(cleanText),
                checkSummaryStaleness(handle.chat, msg),
            ]);
            return {
                id: meta.id,
                index,
                mode: meta.mode || 'full',
                revision: meta.memory?.revision ?? 0,
                stageNumber: meta.mode === 'staged' ? (this.parseStageNumberFromText(cleanText) ?? meta.stageNumber ?? null) : null,
                tokens,
                coveredCount: Object.keys(meta.coverage ?? {}).length,
                staleness,
                preview: cleanText.slice(0, 140),
            };
        }));

        const [freshTokens, externalTokens] = await Promise.all([
            this.adapter.tokens(storyData.text),
            this.adapter.tokens(external.length ? JSON.stringify(external.map(x => x.text)) : ''),
        ]);
        const totalMemoryTokens = summaryInfos.reduce((sum, item) => sum + item.tokens, 0);
        const manualCount = settings.detectManualSummaries
            ? scanTaggedSummaries(handle.chat, this.adapter.yaml()).candidates.length
            : 0;

        let grace = null;
        if (state.grace) {
            const progress = graceProgress(handle.chat, state.grace);
            if (progress >= 0) {
                grace = {
                    retained: state.grace.ids.length,
                    progress,
                    target: settings.graceCount || 4,
                };
            }
        }

        // Check if lastOperation's summary was deleted while its hidden story messages remain hidden.
        let orphanedHiddenIds = [];
        if (state.lastOperation?.summaryId && state.lastOperation?.hiddenIds?.length) {
            const stillExists = handle.chat.some(m => tag(m)?.id === state.lastOperation.summaryId && !m.is_system);
            if (!stillExists) {
                const byId = new Map(handle.chat.map(m => [tag(m)?.id, m]));
                orphanedHiddenIds = state.lastOperation.hiddenIds.filter(id => {
                    const msg = byId.get(id);
                    return msg && msg.is_system && !isSummary(msg);
                });
            }
        }

        this.adapter.assertCurrent(handle);
        return {
            freshCount: freshStories.length,
            freshTokens,
            memoryTokens: totalMemoryTokens,
            summaries: summaryInfos,
            externalCount: external.length,
            externalTokens,
            externalSources: external.map(item => ({ source: item.source, label: item.label || item.source })),
            anchorCount: settings.anchors.length,
            manualCount,
            summaryMode: settings.summaryMode,
            rangeMode: settings.rangeMode,
            rangeCount: settings.rangeCount,
            autoEnabled: settings.autoEnabled,
            autoApply: settings.autoApply,
            usePromptRegex: settings.usePromptRegex,
            revision: state.revision,
            stageCount: state.stageCount,
            error: state.error,
            grace,
            canUndo: !!state.lastOperation?.summaryId,
            orphanedHiddenIds,
            running: this.running,
            runningTask: this.runningTask,
            streamChars: this.streamText.length,
            hasDraft: !!this.draft,
        };
    }

    cancel() {
        if (this.abortController) {
            this.abortController.abort();
        }
        if (this.running) {
            const c = this.context();
            void c.eventSource?.emit(c.eventTypes.GENERATION_STOPPED);
        }
    }

    discardDraft() {
        this.draft = null;
        this.streamText = '';
        this.changed();
    }

    async generateDraft(requestedMode = 'primary', options = {}) {
        if (this.running || this.adapter.busy()) {
            throw new Error('请等待当前生成完成，或先点击手动终止。');
        }
        const handle = this.adapter.capture();
        const state = this.state();
        const settings = settingsOf(state);
        ensureIds(handle.chat);

        const mode = requestedMode === 'primary'
            ? settings.summaryMode
            : (requestedMode === 'ordinary' ? 'full' : requestedMode);
        if (!['full', 'staged', 'archive', 'regenerate'].includes(mode)) {
            throw new Error('未知总结模式：' + requestedMode);
        }

        this.running = true;
        this.runningTask = mode;
        this.streamText = '';
        this.abortController = new AbortController();
        state.error = '';
        this.changed();

        let capturedContext = null;
        try {
            const visible = visibleSummaries(handle.chat);
            const covered = coveredMessageIds(handle.chat);
            const externalMemory = await this.adapter.externalMemory(settings);

            let effectiveMode = mode;
            let selectedStories = [];
            let summaryIdsToHide = [];
            let referenceSummaries = [];
            let replaceSummaryId = null;
            let stageNumber = null;

            const formatRef = m => {
                const meta = tag(m);
                const mMode = meta?.mode === 'staged' ? '分阶段总结' : (meta?.mode === 'archive' ? '分卷总结' : '全量大总结');
                return {
                    floor: '#' + handle.chat.indexOf(m),
                    mode: mMode,
                    stage: meta?.stageNumber ? '第 ' + meta.stageNumber + ' 阶段' : undefined,
                    content: stripAnchorBlock(m.mes),
                };
            };

            if (mode === 'regenerate') {
                const target = handle.chat.find(m => tag(m)?.id === options.replaceSummaryId && isSummary(m));
                if (!target) throw new Error('未找到要重跑的总结楼层。');
                replaceSummaryId = tag(target).id;
                effectiveMode = tag(target).mode || 'full';
                const targetCoverage = Object.keys(tag(target).coverage ?? {});
                const targetIndex = handle.chat.indexOf(target);
                selectedStories = handle.chat.filter(m => targetCoverage.includes(tag(m)?.id) && !isSummary(m));
                if (!selectedStories.length) {
                    throw new Error('该总结覆盖的原剧情楼层均已不存在，无法重跑。');
                }
                referenceSummaries = visible
                    .filter(m => handle.chat.indexOf(m) < targetIndex)
                    .map(formatRef);
                stageNumber = tag(target).stageNumber ?? null;
            } else if (mode === 'archive') {
                const targetIds = Array.isArray(options.targetSummaryIds) && options.targetSummaryIds.length
                    ? new Set(options.targetSummaryIds)
                    : new Set(visible.map(m => tag(m).id));
                const targets = visible.filter(m => targetIds.has(tag(m).id));
                if (!targets.length) throw new Error('当前没有可归档重压的总结楼层。');
                referenceSummaries = targets.map(formatRef);
                summaryIdsToHide = targets.map(m => tag(m).id);
            } else {
                const fresh = handle.chat.filter(m => isStory(m) && !covered.has(tag(m).id));
                if (!fresh.length && !externalMemory.length) {
                    throw new Error('没有尚未总结的新剧情。');
                }
                const useCount = (options.rangeMode ?? settings.rangeMode) === 'count';
                const limit = Number(options.rangeCount ?? settings.rangeCount);
                selectedStories = useCount && Number.isSafeInteger(limit) && limit > 0
                    ? fresh.slice(0, limit)
                    : fresh;
                referenceSummaries = visible.map(formatRef);
                if (mode === 'full') {
                    summaryIdsToHide = visible.map(m => tag(m).id);
                } else {
                    // Staged mode keeps previous visible summaries (whether full, staged, or archive) as baseline.
                    summaryIdsToHide = [];
                    stageNumber = this.nextStageNumber(handle.chat);
                }
            }

            const storyData = await this.storyInput(handle, selectedStories, settings);
            if ((effectiveMode === 'full' || effectiveMode === 'staged') && !storyData.records.length && !externalMemory.length) {
                throw new Error('待总结楼层经发送正则处理后为空，请检查正则或在设置中关闭“按发送正则读取楼层”。');
            }

            const input = {
                mode: effectiveMode,
                stageNumber: stageNumber ? '第 ' + stageNumber + ' 阶段' : undefined,
                previousSummaries: referenceSummaries,
                newMessages: storyData.records,
                anchors: settings.anchors.map(a => a.text),
                lockedRecords: settings.lockedText,
                latestForeshadowing: settings.foreshadowing,
                additionalArchives: settings.archiveNotes,
                relatedSettings: settings.relevantSettings,
                characterContext: this.adapter.materials?.() ?? {},
                externalMemory: externalMemory.map(item => ({ source: item.label || item.source, text: item.text })),
            };

            const customPrompt = effectiveMode === 'staged'
                ? settings.stagedPrompt
                : (effectiveMode === 'archive' ? settings.archivePrompt : settings.fullPrompt);
            const request = buildRequest(effectiveMode, input, customPrompt);

            // Gentle automatic capacity guard: only warns if input approaches the model window limit.
            const route = settings.summaryRoute;
            if (route === 'primary' || !this.adapter.canUseSecondary(settings)) {
                const capacity = this.adapter.capacity(settings);
                if (Number.isFinite(capacity) && capacity > 0) {
                    const reqTokens = await this.adapter.tokens(request.systemPrompt + '\n' + request.prompt[0].content);
                    const safeBudget = Math.max(4096, Math.floor(capacity * 0.9));
                    if (reqTokens > safeBudget) {
                        const suggested = selectedStories.length > 10 ? Math.max(10, Math.floor(selectedStories.length * (safeBudget / reqTokens) * 0.8)) : null;
                        throw new Error('当前待总结内容约 ' + reqTokens.toLocaleString() + ' Token，已接近模型上下文上限（' + capacity.toLocaleString() + '）。'
                            + (suggested ? '建议在「整理」页改用“仅前 ' + suggested + ' 楼”分批总结。' : '建议减少单次总结楼层数后重试。'));
                    }
                }
            }

            capturedContext = {
                effectiveMode,
                requestedMode: mode,
                request,
                route,
                selectedIds: selectedStories.map(m => tag(m).id),
                summaryIdsToHide,
                replaceSummaryId,
                stageNumber,
                chatKey: handle.key,
            };

            const raw = await this.adapter.generate(request, settings, {
                route,
                signal: this.abortController.signal,
                onProgress: text => {
                    this.streamText = text;
                    this.onStream?.(text);
                },
            });

            this.adapter.assertCurrent(handle);
            const parsed = parseResult(raw, effectiveMode, this.adapter.yaml());
            const meta = this.adapter.lastGenerateMeta;
            const warnings = [...parsed.warnings];
            let incomplete = parsed.warnings.some(w => w.includes('缺少闭合标签'));
            if (meta?.finishReason) {
                const fr = meta.finishReason.toLowerCase();
                if (fr === 'length' || fr === 'max_tokens') {
                    incomplete = true;
                    warnings.unshift('检测到模型达到最大输出上限（' + meta.finishReason + '）而截断，可直接点击「接着续写」补全，或调整最大输出长度。');
                } else if (fr.includes('filter') || fr.includes('safety') || fr.includes('recitation')) {
                    incomplete = true;
                    warnings.unshift('检测到模型输出触发了上游安全/内容过滤（' + meta.finishReason + '）而提前结束。');
                }
            } else if (meta?.streamed && !meta.doneSignal) {
                incomplete = true;
                warnings.unshift('流式连接在收到结束信号前意外断开，可点击「接着续写」从断点继续。');
            }

            const draft = {
                id: uuid(),
                mode: effectiveMode,
                requestedMode: mode,
                raw: parsed.raw,
                rawUnclosed: raw,
                document: parsed.document,
                warnings,
                incomplete,
                request,
                route,
                selectedIds: capturedContext.selectedIds,
                summaryIdsToHide,
                replaceSummaryId,
                stageNumber,
                chatKey: handle.key,
                createdAt: new Date().toISOString(),
            };

            const shouldAutoApply = (options.autoApply ?? settings.autoApply ?? false) && !incomplete;
            if (shouldAutoApply) {
                this.draft = null;
                await this.applyDraft(draft);
                return { applied: true, draft };
            }

            this.draft = draft;
            if (incomplete) {
                this.adapter.notify('总结在生成中途被截断，已保留现有草稿，可在面板点击「接着续写」。', 'warning');
            } else if (parsed.warnings.length) {
                this.adapter.notify('总结已生成（有格式提示），请在面板预览确认。', 'warning');
            } else {
                this.adapter.notify('总结已生成，请在面板确认后应用。', 'info');
            }
            return { applied: false, draft };
        } catch (error) {
            const isAbort = error?.name === 'AbortError' || /abort|终止|取消/i.test(error?.message || '');
            const msg = isAbort ? '已手动终止本次总结。' : (error?.message || String(error));
            try {
                this.adapter.assertCurrent(handle);
                // Preserve partial streamed output as a resumable draft instead of discarding it.
                if (capturedContext && this.streamText.trim().length > 0) {
                    const partial = this.streamText.trim();
                    this.draft = {
                        id: uuid(),
                        mode: capturedContext.effectiveMode,
                        requestedMode: capturedContext.requestedMode,
                        raw: partial,
                        rawUnclosed: partial,
                        document: null,
                        warnings: [(isAbort ? '已手动终止' : '生成中途出错：' + msg) + '。已保留当前已生成的 ' + partial.length + ' 字，可点击「接着续写」从断点继续。'],
                        incomplete: true,
                        request: capturedContext.request,
                        route: capturedContext.route,
                        selectedIds: capturedContext.selectedIds,
                        summaryIdsToHide: capturedContext.summaryIdsToHide,
                        replaceSummaryId: capturedContext.replaceSummaryId,
                        stageNumber: capturedContext.stageNumber,
                        chatKey: capturedContext.chatKey,
                        createdAt: new Date().toISOString(),
                    };
                    state.error = '';
                    this.adapter.notify('生成中断，已保留 ' + partial.length + ' 字草稿，可点击「接着续写」。', 'warning');
                    return { applied: false, incomplete: true, draft: this.draft };
                }
                state.error = isAbort ? '' : msg;
            } catch { /* switched chat */ }
            if (!isAbort) throw new Error(msg);
            this.adapter.notify(msg, 'info');
            return { cancelled: true };
        } finally {
            this.running = false;
            this.runningTask = '';
            this.abortController = null;
            this.changed();
        }
    }

    async continueDraft(editedPrefix = null) {
        if (this.running || this.adapter.busy()) {
            throw new Error('请等待当前生成完成，或先点击手动终止。');
        }
        const draft = this.draft;
        if (!draft) throw new Error('当前没有可续写的草稿。');
        const handle = this.adapter.capture();
        if (draft.chatKey && draft.chatKey !== handle.key) {
            throw new Error('草稿属于其他聊天，无法续写。');
        }
        const settings = this.settings();
        const tagName = draft.mode === 'archive' ? '星间卷宗' : '星间大总结';
        const closeTag = '</' + tagName + '>';
        // Strip any temporary auto-closed tail tag so the model continues right from the real cutoff point.
        let prefix = String(editedPrefix ?? draft.rawUnclosed ?? draft.raw ?? '').trimEnd();
        if (prefix.endsWith(closeTag)) {
            prefix = prefix.slice(0, -closeTag.length).trimEnd();
        }
        if (!prefix) throw new Error('当前草稿为空，无法续写。');

        const baseUserPrompt = Array.isArray(draft.request?.prompt)
            ? draft.request.prompt
            : [{ role: 'user', content: String(draft.request?.prompt ?? '') }];
        const continueRequest = {
            mode: draft.mode,
            systemPrompt: draft.request?.systemPrompt || '',
            prompt: [
                ...baseUserPrompt,
                { role: 'assistant', content: prefix },
                {
                    role: 'user',
                    content: '上一条回复在中途被截断。请严格紧接上一条回复末尾继续输出剩余内容，直到完整输出 ' + closeTag + ' 闭合标签为止。不要重复已经输出过的内容，不要添加开场白或多余解释。',
                },
            ],
            format: 'tagged-yaml',
        };

        this.running = true;
        this.runningTask = 'continue';
        this.streamText = prefix;
        this.abortController = new AbortController();
        this.changed();

        try {
            const chunk = await this.adapter.generate(continueRequest, settings, {
                route: draft.route || settings.summaryRoute,
                signal: this.abortController.signal,
                onProgress: text => {
                    this.streamText = prefix + '\n' + text;
                    this.onStream?.(this.streamText);
                },
            });
            this.adapter.assertCurrent(handle);

            // Clean any accidental repeated opening tag or markdown fence from continuation chunk.
            let addition = String(chunk ?? '').trim();
            addition = addition.replace(/^```(?:yaml|yml|text|markdown|md|xml)?\s*\r?\n/i, '').replace(/\r?\n```\s*$/i, '').trim();
            const openTag = '<' + tagName + '>';
            if (addition.startsWith(openTag)) {
                addition = addition.slice(openTag.length).trimStart();
            }

            // Deduplicate small overlapping tail/head boundary if the model repeated the last line.
            const lastLine = prefix.split(/\r?\n/).at(-1)?.trim() || '';
            if (lastLine.length >= 6 && addition.startsWith(lastLine)) {
                addition = addition.slice(lastLine.length).trimStart();
            }

            const combinedRaw = prefix + (addition ? '\n' + addition : '');
            const parsed = parseResult(combinedRaw, draft.mode, this.adapter.yaml());
            const meta = this.adapter.lastGenerateMeta;
            const warnings = [...parsed.warnings];
            let incomplete = parsed.warnings.some(w => w.includes('缺少闭合标签'));
            if (meta?.finishReason) {
                const fr = meta.finishReason.toLowerCase();
                if (fr === 'length' || fr === 'max_tokens') {
                    incomplete = true;
                    warnings.unshift('续写仍达到输出上限（' + meta.finishReason + '），可再次点击「接着续写」直至完成。');
                }
            } else if (meta?.streamed && !meta.doneSignal) {
                incomplete = true;
                warnings.unshift('续写流式连接中途断开，可再次点击「接着续写」。');
            }

            this.draft = {
                ...draft,
                raw: parsed.raw,
                rawUnclosed: combinedRaw,
                document: parsed.document,
                warnings,
                incomplete,
            };
            this.adapter.notify(incomplete ? '已追加续写内容，但似乎仍未闭合，可继续续写。' : '断点续写完成，请在面板确认后应用。', incomplete ? 'warning' : 'success');
            return { applied: false, draft: this.draft };
        } catch (error) {
            const isAbort = error?.name === 'AbortError' || /abort|终止|取消/i.test(error?.message || '');
            const msg = isAbort ? '已手动终止续写。' : (error?.message || String(error));
            try {
                this.adapter.assertCurrent(handle);
                if (this.streamText.length > prefix.length) {
                    const partial = this.streamText.trim();
                    this.draft = {
                        ...draft,
                        raw: partial,
                        rawUnclosed: partial,
                        incomplete: true,
                        warnings: ['续写中断（' + msg + '），已保留新追加内容，可再次点击「接着续写」。'],
                    };
                    this.adapter.notify('续写中断，已保留最新拼接草稿。', 'warning');
                    return { applied: false, incomplete: true, draft: this.draft };
                }
            } catch { /* switched chat */ }
            if (!isAbort) throw new Error(msg);
            return { cancelled: true };
        } finally {
            this.running = false;
            this.runningTask = '';
            this.abortController = null;
            this.changed();
        }
    }

    async applyDraft(draft = this.draft, editedText = null) {
        if (!draft) throw new Error('当前没有待应用的总结草稿。');
        const handle = this.adapter.capture();
        if (draft.chatKey && draft.chatKey !== handle.key) {
            throw new Error('草稿属于其他聊天，已停止应用。');
        }
        const state = this.state();
        const settings = settingsOf(state);
        ensureIds(handle.chat);

        const baseText = stripAnchorBlock((editedText ?? draft.raw ?? '').trim());
        if (!baseText) throw new Error('总结内容不能为空。');

        const byId = new Map(handle.chat.map(m => [tag(m)?.id, m]));
        const selectedMessages = draft.selectedIds.map(id => byId.get(id)).filter(Boolean);

        // Compute coverage hashes for covered story messages.
        const coverage = {};
        if (draft.mode === 'full') {
            for (const oldId of draft.summaryIdsToHide) {
                const oldMsg = byId.get(oldId);
                Object.assign(coverage, tag(oldMsg)?.coverage ?? {});
            }
        } else if (draft.mode === 'archive') {
            for (const oldId of draft.summaryIdsToHide) {
                const oldMsg = byId.get(oldId);
                Object.assign(coverage, tag(oldMsg)?.coverage ?? {});
            }
        }
        for (const msg of selectedMessages) {
            coverage[tag(msg).id] = await contentHash(msg);
        }

        if (draft.replaceSummaryId) {
            const target = byId.get(draft.replaceSummaryId);
            if (!target) throw new Error('原总结楼层已不存在。');
            const isLatest = activeOf(handle.chat, state) === target;
            target.mes = isLatest
                ? attachAnchorBlock(baseText, settings.anchors, settings.lockedText)
                : baseText;
            const meta = tag(target);
            meta.coverage = coverage;
            meta.memory = {
                schemaVersion: 1,
                revision: (meta.memory?.revision ?? state.revision) + 1,
                mode: draft.mode,
                raw: baseText,
                document: draft.document ?? null,
            };
            state.revision += 1;
            state.error = '';
            this.draft = null;
            this.streamText = '';
            await this.adapter.save(handle);
            await this.adapter.refresh();
            this.adapter.notify('已更新该段总结内容。', 'success');
            this.changed();
            return target;
        }

        const summaryId = uuid();
        const nextRevision = (state.revision || 0) + 1;
        const renderedMes = attachAnchorBlock(baseText, settings.anchors, settings.lockedText);
        const summaryMessage = {
            name: '星间 · INTERSTELLAR',
            is_user: false,
            is_system: false,
            send_date: Date.now(),
            mes: renderedMes,
            extra: {
                [KEY]: {
                    id: summaryId,
                    kind: 'summary',
                    status: 'committed',
                    mode: draft.mode,
                    stageNumber: draft.stageNumber ?? null,
                    memory: {
                        schemaVersion: 1,
                        revision: nextRevision,
                        mode: draft.mode,
                        raw: baseText,
                        document: draft.document ?? null,
                    },
                    coverage,
                },
            },
        };

        // Strip anchor block from previous visible summaries so anchors only appear once on the newest summary.
        for (const old of visibleSummaries(handle.chat)) {
            old.mes = stripAnchorBlock(old.mes);
        }

        handle.chat.push(summaryMessage);

        const plan = draft.mode === 'archive'
            ? { retained: [], hide: [...draft.summaryIdsToHide] }
            : hiddenPlan(handle.chat, coverage, draft.summaryIdsToHide, summaryId, settings.graceCount);

        setHidden(handle.chat, plan.hide, true);

        state.activeId = summaryId;
        state.revision = nextRevision;
        if (draft.mode === 'staged' && draft.stageNumber) {
            state.stageCount = draft.stageNumber;
        } else if (draft.mode === 'archive' || draft.mode === 'full') {
            state.stageCount = 0;
        }
        state.grace = plan.retained.length ? { summaryId, ids: plan.retained } : null;
        state.lastOperation = {
            id: draft.id,
            mode: draft.mode,
            summaryId,
            hiddenIds: [...plan.hide],
            retainedIds: [...plan.retained],
            createdAt: new Date().toISOString(),
        };
        state.error = '';
        this.draft = null;
        this.streamText = '';

        await this.adapter.save(handle);
        await this.adapter.refresh();
        const modeLabel = draft.mode === 'archive'
            ? '分卷总结'
            : (draft.mode === 'staged' ? '分阶段总结' : '全量大总结');
        const tail = plan.retained.length ? '，暂留最近 ' + plan.retained.length + ' 层剧情供衔接。' : '。';
        this.adapter.notify(modeLabel + '已应用' + tail, 'success');
        this.changed();
        return summaryMessage;
    }

    async undo() {
        if (this.running) throw new Error('请先等待或终止当前生成。');
        const handle = this.adapter.capture();
        const state = this.state();
        const op = state.lastOperation;
        if (!op?.summaryId) throw new Error('当前没有可撤销的整理操作。');

        setHidden(handle.chat, op.hiddenIds ?? [], false);
        const index = handle.chat.findIndex(m => tag(m)?.id === op.summaryId && isSummary(m));
        if (index >= 0) {
            if (op.origin === 'manual') {
                delete handle.chat[index].extra[KEY].kind;
                delete handle.chat[index].extra[KEY].status;
                delete handle.chat[index].extra[KEY].coverage;
                delete handle.chat[index].extra[KEY].memory;
            } else {
                handle.chat.splice(index, 1);
            }
        }
        state.grace = null;
        state.lastOperation = null;
        const latest = visibleSummaries(handle.chat).at(-1) ?? null;
        state.activeId = latest ? tag(latest).id : null;
        this.syncStageCount(handle.chat, state);
        this.syncAnchorBlockOnLatest(handle.chat, state, settingsOf(state));

        await this.adapter.save(handle);
        await this.adapter.refresh();
        this.adapter.notify('已撤销上次整理，原被隐藏的楼层已恢复显示。', 'info');
        this.changed();
    }

    async updateSummaryText(summaryId, newText) {
        const handle = this.adapter.capture();
        const state = this.state();
        const settings = settingsOf(state);
        const target = handle.chat.find(m => tag(m)?.id === summaryId && isSummary(m));
        if (!target) throw new Error('未找到该总结楼层。');
        const clean = stripAnchorBlock(String(newText ?? '').trim());
        if (!clean) throw new Error('总结正文不能为空。');
        const isLatest = activeOf(handle.chat, state) === target;
        target.mes = isLatest ? attachAnchorBlock(clean, settings.anchors, settings.lockedText) : clean;
        if (tag(target).memory) tag(target).memory.raw = clean;
        if (tag(target).mode === 'staged') {
            const parsedStage = this.parseStageNumberFromText(clean);
            if (parsedStage) tag(target).stageNumber = parsedStage;
            this.syncStageCount(handle.chat, state);
        }
        await this.adapter.save(handle);
        await this.adapter.refresh();
        this.adapter.notify('已保存总结修改。', 'success');
        this.changed();
    }

    async deleteSummary(summaryId, restoreHidden = true) {
        const handle = this.adapter.capture();
        const state = this.state();
        const index = handle.chat.findIndex(m => tag(m)?.id === summaryId && isSummary(m));
        if (index < 0) throw new Error('未找到该总结楼层。');
        const target = handle.chat[index];
        const coveredIds = Object.keys(tag(target)?.coverage ?? {});
        handle.chat.splice(index, 1);
        if (restoreHidden && coveredIds.length) {
            setHidden(handle.chat, coveredIds, false);
        }
        if (state.activeId === summaryId) {
            const latest = visibleSummaries(handle.chat).at(-1) ?? null;
            state.activeId = latest ? tag(latest).id : null;
        }
        if (state.grace?.summaryId === summaryId) state.grace = null;
        if (state.lastOperation?.summaryId === summaryId) state.lastOperation = null;
        this.syncStageCount(handle.chat, state);
        this.syncAnchorBlockOnLatest(handle.chat, state, settingsOf(state));
        await this.adapter.save(handle);
        await this.adapter.refresh();
        this.adapter.notify(restoreHidden ? '已删除该总结并恢复其覆盖楼层显示。' : '已删除该总结楼层。', 'info');
        this.changed();
    }

    async acknowledgeStale(summaryId) {
        const handle = this.adapter.capture();
        const target = handle.chat.find(m => tag(m)?.id === summaryId && isSummary(m));
        if (!target) throw new Error('未找到该总结楼层。');
        const byId = new Map(handle.chat.map(m => [tag(m)?.id, m]));
        const nextCoverage = {};
        for (const id of Object.keys(tag(target)?.coverage ?? {})) {
            const msg = byId.get(id);
            if (msg) nextCoverage[id] = await contentHash(msg);
        }
        tag(target).coverage = nextCoverage;
        await this.adapter.save(handle);
        this.adapter.notify('已忽略源楼层变更提示。', 'info');
        this.changed();
    }

    async restoreHiddenMessages(ids) {
        const handle = this.adapter.capture();
        const state = this.state();
        setHidden(handle.chat, ids, false);
        if (state.lastOperation) state.lastOperation = null;
        await this.adapter.save(handle);
        await this.adapter.refresh();
        this.adapter.notify('已恢复 ' + ids.length + ' 条原隐藏楼层的显示。', 'success');
        this.changed();
    }

    async adoptManual({ index, start, end }) {
        const handle = this.adapter.capture();
        const state = this.state();
        const settings = settingsOf(state);
        ensureIds(handle.chat);
        const candidate = handle.chat[index];
        if (!candidate || candidate.is_system || isSummary(candidate)) {
            throw new Error('该楼层无法接管。');
        }
        const isArchive = candidate.mes.includes('<星间卷宗>');
        const isStaged = !isArchive && /记忆模式\s*[:：]\s*分阶段总结/.test(candidate.mes);
        const mode = isArchive ? 'archive' : (isStaged ? 'staged' : 'full');
        const parsed = parseResult(candidate.mes, mode, this.adapter.yaml());

        const selected = handle.chat.slice(Math.max(0, start), Math.min(index, end + 1)).filter(isStory);
        const coverage = {};
        for (const msg of selected) coverage[tag(msg).id] = await contentHash(msg);
        const summaryId = tag(candidate).id;
        const nextRevision = (state.revision || 0) + 1;
        const previousVisible = visibleSummaries(handle.chat);
        const summaryIdsToHide = mode === 'staged' ? [] : previousVisible.map(m => tag(m).id);

        candidate.extra[KEY] = {
            ...tag(candidate),
            kind: 'summary',
            origin: 'manual',
            status: 'committed',
            mode,
            memory: { schemaVersion: 1, revision: nextRevision, mode, raw: parsed.raw, document: parsed.document },
            coverage,
        };
        const plan = hiddenPlan(handle.chat.slice(0, index), coverage, summaryIdsToHide, summaryId, settings.graceCount);
        if (handle.chat.slice(index + 1).filter(isStory).length >= (settings.graceCount || 4)) {
            plan.hide.push(...plan.retained);
            plan.retained = [];
        }
        setHidden(handle.chat, plan.hide, true);
        state.activeId = summaryId;
        state.revision = nextRevision;
        state.grace = plan.retained.length ? { summaryId, ids: plan.retained } : null;
        state.lastOperation = {
            id: uuid(),
            origin: 'manual',
            mode,
            summaryId,
            hiddenIds: [...plan.hide],
            retainedIds: [...plan.retained],
            createdAt: new Date().toISOString(),
        };
        this.syncAnchorBlockOnLatest(handle.chat, state, settings);
        await this.adapter.save(handle);
        await this.adapter.refresh();
        this.adapter.notify('已接管手动总结并隐藏覆盖楼层。', 'success');
        this.changed();
    }

    async extractAnchorsFromFloor(floorIndex, onProgress = null) {
        if (this.running) throw new Error('请先等待或终止当前任务。');
        const handle = this.adapter.capture();
        const settings = this.settings();
        const target = handle.chat[floorIndex];
        if (!target || typeof target.mes !== 'string' || !target.mes.trim()) {
            throw new Error('该楼层没有可供提取的正文内容。');
        }
        this.running = true;
        this.runningTask = 'extract';
        this.streamText = '';
        this.abortController = new AbortController();
        this.changed();

        try {
            const preparedTarget = (await this.adapter.promptMessages(handle.chat, [target], settings))[0]?.text || target.mes;
            // Include at most 1 immediately preceding story message as minimal disambiguation context.
            let prevContext = '';
            for (let i = floorIndex - 1; i >= 0; i--) {
                const candidate = handle.chat[i];
                if (candidate && !candidate.is_system && typeof candidate.mes === 'string' && candidate.mes.trim()) {
                    const prevText = (await this.adapter.promptMessages(handle.chat, [candidate], settings))[0]?.text || candidate.mes;
                    prevContext = prevText.slice(-800);
                    break;
                }
            }
            const input = {
                targetFloor: '#' + floorIndex,
                speaker: target.is_user ? '用户' : (target.name || 'AI'),
                precedingContext: prevContext,
                content: preparedTarget,
            };
            const request = buildRequest('extract', input, settings.extractPrompt);
            const route = settings.extractRoute === 'secondary' && this.adapter.canUseSecondary(settings)
                ? 'secondary'
                : 'primary';

            const raw = await this.adapter.generate(request, settings, {
                route,
                maxTokens: 1024,
                signal: this.abortController.signal,
                onProgress: text => {
                    this.streamText = text;
                    onProgress?.(text);
                },
            });
            this.adapter.assertCurrent(handle);
            const items = parseExtractedAnchors(raw);
            return { items, raw, route, floorIndex };
        } finally {
            this.running = false;
            this.runningTask = '';
            this.abortController = null;
            this.changed();
        }
    }

    async addAnchors(texts, sourceIndex = null) {
        const clean = (Array.isArray(texts) ? texts : [texts])
            .map(t => String(t ?? '').trim())
            .filter(Boolean);
        if (!clean.length) return this.settings().anchors;
        const current = this.settings().anchors;
        const existingSet = new Set(current.map(a => a.text));
        const additions = clean
            .filter(text => !existingSet.has(text))
            .map(text => ({
                id: uuid(),
                text,
                sourceIndex: Number.isSafeInteger(sourceIndex) ? sourceIndex : null,
                createdAt: new Date().toISOString(),
            }));
        if (!additions.length) return current;
        const next = await this.saveSettings({ anchors: [...current, ...additions] });
        await this.adapter.refresh();
        return next.anchors;
    }

    async removeAnchor(id) {
        const current = this.settings().anchors;
        const next = await this.saveSettings({ anchors: current.filter(a => a.id !== id) });
        await this.adapter.refresh();
        return next.anchors;
    }

    async updateAnchor(id, newText) {
        const text = String(newText ?? '').trim();
        if (!text) return this.removeAnchor(id);
        const current = this.settings().anchors;
        const next = await this.saveSettings({
            anchors: current.map(a => a.id === id ? { ...a, text } : a),
        });
        await this.adapter.refresh();
        return next.anchors;
    }

    async createManualBackup() {
        const handle = this.adapter.capture();
        const name = await this.adapter.createBackup(handle);
        this.adapter.notify('已创建聊天备份：' + name, 'success');
        return name;
    }

    async tick(allowAuto = false) {
        if (this.running || this.adapter.busy()) return;
        let handle;
        try { handle = this.adapter.capture(); } catch { return; }
        const state = this.state();
        const settings = settingsOf(state);

        // 1. Hide grace-period retained messages once enough new story turns have elapsed.
        if (state.grace) {
            const progress = graceProgress(handle.chat, state.grace);
            if (progress < 0) {
                // The summary message was deleted/rolled back; clear grace silently.
                state.grace = null;
                try { await this.adapter.save(handle); } catch { /* ignore */ }
            } else if (progress >= (settings.graceCount || 4)) {
                const active = visibleSummaries(handle.chat).find(m => tag(m)?.id === state.grace.summaryId);
                if (active) {
                    const ids = state.grace.ids.filter(id => id !== state.activeId);
                    setHidden(handle.chat, ids, true);
                }
                state.grace = null;
                try {
                    await this.adapter.save(handle);
                    await this.adapter.refresh();
                } catch { /* ignore */ }
            }
        }

        // 2. Detect newly added manual summaries if enabled.
        if (settings.detectManualSummaries && handle.chat.length) {
            const detected = scanTaggedSummaries(handle.chat, this.adapter.yaml()).candidates;
            const latest = detected.find(c => c.index === handle.chat.length - 1);
            if (latest) {
                const sig = handle.key + ':' + latest.index + ':' + latest.raw.length;
                if (this.manualNotice !== sig) {
                    this.manualNotice = sig;
                    this.adapter.notify('检测到手动总结楼层 #' + latest.index + '，可在管理面板中一键接管。', 'info');
                }
                return;
            }
        }

        // 3. Automatic background summary (respects current summaryMode & checkbox conditions).
        if (!allowAuto || !settings.autoEnabled || this.running || this.adapter.busy()) return;
        if (!settings.autoByMessages && !settings.autoByTokens) return;
        ensureIds(handle.chat);
        const covered = coveredMessageIds(handle.chat);
        const fresh = handle.chat.filter(m => isStory(m) && !covered.has(tag(m).id));
        if (!fresh.length || fresh.at(-1).is_user) return;
        // Fast short-circuit when message count is strictly required and not yet met.
        if (settings.autoByMessages && (!settings.autoByTokens || settings.autoLogic === 'and') && fresh.length < settings.autoMessages) {
            return;
        }
        let tokens = 0;
        if (settings.autoByTokens) {
            const storyData = await this.storyInput(handle, fresh, settings);
            tokens = await this.adapter.tokens(storyData.text);
            this.adapter.assertCurrent(handle);
        }
        if (!shouldAuto(settings, fresh.length, tokens)) return;
        const hash = await chatHash(handle.chat);
        if (state.autoAttempt === hash) return;
        state.autoAttempt = hash;
        try {
            await this.generateDraft('primary', { autoApply: true });
        } catch (error) {
            this.adapter.notify('自动总结未完成：' + error.message, 'error');
        }
    }
}
