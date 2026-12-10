import assert from 'node:assert/strict';
import YAML from 'yaml';
import { TavernAdapter, normalizeOpenAiEndpoint, readSseOrJson } from '../src/adapter.js';
import { MemoryEngine } from '../src/engine.js';
import { readExternalMemory } from '../src/external.js';
import { scanTaggedSummaries } from '../src/manual.js';
import { KEY, isSummary, shouldAuto, stripAnchorBlock, tag } from '../src/model.js';
import { parseExtractedAnchors, parseResult } from '../src/schema.js';
import { detectCardKind } from '../src/renderer.js';

let passed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('PASS:', name);
    } catch (error) {
        console.error('FAIL:', name);
        console.error(error);
        process.exitCode = 1;
    }
}

function makeStories(n) {
    const list = [];
    for (let i = 0; i < n; i++) {
        list.push({
            name: i % 2 === 0 ? 'Hana' : 'Char',
            is_user: i % 2 === 0,
            is_system: false,
            mes: `第 ${i} 楼剧情内容：在港口发生了一段重要对话。`,
            extra: {},
        });
    }
    return list;
}

function createHarness({ chat = makeStories(8), mainApi = 'openai', onGenerate, fetcher } = {}) {
    const metadata = {};
    const listeners = new Map();
    const context = {
        chatId: 'test-chat',
        characterId: 0,
        characters: [{ name: 'Char', avatar: 'char.png', data: { description: 'desc', personality: 'pers', scenario: 'scen' } }],
        chat,
        chatMetadata: metadata,
        mainApi,
        maxContext: 128000,
        chatCompletionSettings: {
            chat_completion_source: 'openai',
            openai_model: 'gpt-test',
            openai_max_context: 128000,
            temp_openai: 0.7,
        },
        extensionPrompts: {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        getTokenCountAsync: async text => Math.ceil((text || '').length / 2),
        saveChat: async () => {},
        printMessages: async () => {},
        generateRaw: async args => onGenerate ? onGenerate(args) : '<星间大总结>\n记忆模式: 全量大总结\n</星间大总结>',
        eventTypes: {
            APP_READY: 'app_ready',
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_SENT: 'message_sent',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_DELETED: 'message_deleted',
            MESSAGE_SWIPED: 'message_swiped',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
        },
        eventSource: {
            on: (e, fn) => listeners.set(e, fn),
            emit: () => {},
            removeListener: () => {},
        },
    };
    globalThis.SillyTavern = { getContext: () => context, libs: { yaml: YAML } };
    const defaultFetcher = async (url, init) => {
        if (fetcher) return fetcher(url, init);
        if (url === '/api/backends/chat-completions/generate') {
            return new Response('fallback', { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const adapter = new TavernAdapter(
        () => context,
        defaultFetcher,
        async () => ({
            regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
            getRegexedString: text => text.replace(/<thinking>[\s\S]*?<\/thinking>/g, ''),
        }),
    );
    const engine = new MemoryEngine(adapter);
    return { context, adapter, engine };
}

function sseResponse(chunks) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) {
                controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: c } }] }) + '\n\n'));
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
        },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

await test('parseResult 宽松提取：自动剥离代码块围栏与前后杂讯', async () => {
    const raw = '好的，以下是总结：\n```yaml\n<星间大总结>\n记忆模式: 全量大总结\n总结范围:\n  起点: "第0楼"\n  截至: "第7楼"\n</星间大总结>\n```';
    const res = parseResult(raw, 'full', YAML);
    assert.ok(res.raw.startsWith('<星间大总结>'));
    assert.ok(res.raw.endsWith('</星间大总结>'));
    assert.equal(res.document.记忆模式, '全量大总结');
    assert.ok(res.warnings.length >= 1);
});

await test('parseResult 宽松容错：YAML 格式瑕疵或漏标签仍保留原文', async () => {
    const raw = '记忆模式: 全量大总结\n事件: 这里有个:未转义的: 冒号\n  缩进乱了';
    const res = parseResult(raw, 'full', YAML);
    assert.ok(res.raw.startsWith('<星间大总结>'));
    assert.ok(res.warnings.length >= 1);
});

await test('parseExtractedAnchors 解析列表与 JSON 数组', async () => {
    const fromLines = parseExtractedAnchors('- 角色A与角色B约定三年后重逢\n- 怀表内藏有地图碎片\n- 无');
    assert.deepEqual(fromLines, ['角色A与角色B约定三年后重逢', '怀表内藏有地图碎片']);
    const fromJson = parseExtractedAnchors('["条目一", "条目二"]');
    assert.deepEqual(fromJson, ['条目一', '条目二']);
});

await test('SSE 流式读取与副 API URL 规范化', async () => {
    assert.equal(normalizeOpenAiEndpoint('https://api.example.com'), 'https://api.example.com/v1/chat/completions');
    assert.equal(normalizeOpenAiEndpoint('https://api.example.com/v1/'), 'https://api.example.com/v1/chat/completions');
    assert.equal(normalizeOpenAiEndpoint('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');

    const updates = [];
    const res = await readSseOrJson(sseResponse(['<星间大总结>\n', '记忆模式: 全量大总结\n', '</星间大总结>']), acc => updates.push(acc));
    assert.equal(res.streamed, true);
    assert.equal(updates.length, 3);
    assert.ok(res.text.includes('全量大总结'));
});

await test('全量大总结：预览确认 -> 应用 -> 暂留4楼 -> 自动补藏 -> 撤销', async () => {
    const { context, engine } = createHarness({
        chat: makeStories(8),
        fetcher: async url => {
            if (url === '/api/backends/chat-completions/generate') {
                return sseResponse(['<星间大总结>\n记忆模式: 全量大总结\n总结范围:\n  起点: "#0"\n  截至: "#7"\n</星间大总结>']);
            }
            return new Response('{}', { status: 200 });
        },
    });

    const gen = await engine.generateDraft('primary');
    assert.equal(gen.applied, false);
    assert.equal(context.chat.length, 8); // 草稿阶段不改动原聊天

    await engine.applyDraft(gen.draft, gen.draft.raw.replace('#7', '#7（已微调）'));
    assert.equal(context.chat.length, 9);
    const summaryMsg = context.chat[8];
    assert.ok(isSummary(summaryMsg));
    assert.ok(summaryMsg.mes.includes('#7（已微调）'));
    // 8 stories, retain latest 4 (indices 4..7), hide 0..3
    assert.equal(context.chat.slice(0, 4).every(m => m.is_system === true), true);
    assert.equal(context.chat.slice(4, 8).every(m => m.is_system === false), true);

    // Add 4 new story turns -> grace messages 4..7 should auto-hide on tick
    context.chat.push(...makeStories(4));
    await engine.tick(false);
    assert.equal(context.chat.slice(4, 8).every(m => m.is_system === true), true);

    // Undo restores hidden messages and removes summary
    await engine.undo();
    assert.equal(context.chat.filter(isSummary).length, 0);
    assert.equal(context.chat.slice(0, 4).every(m => m.is_system === false), true);
});

await test('失败时不锁死状态且不产生多余检查点会话', async () => {
    let calls = 0;
    let backupSaved = 0;
    const { engine } = createHarness({
        fetcher: async url => {
            if (url === '/api/chats/save') backupSaved++;
            if (url === '/api/backends/chat-completions/generate') {
                calls++;
                if (calls === 1) return new Response('524 timeout', { status: 524 });
                return sseResponse(['<星间大总结>\n记忆模式: 全量大总结\n</星间大总结>']);
            }
            return new Response('{}', { status: 200 });
        },
        onGenerate: async () => { throw new Error('HTTP 524 Timeout'); },
    });

    await assert.rejects(() => engine.generateDraft('primary'), /524/);
    assert.equal(backupSaved, 0);
    // Can immediately retry without any "recover pending" blocker
    const retry = await engine.generateDraft('primary');
    assert.equal(retry.applied, false);
    assert.ok(retry.draft.raw.includes('全量大总结'));
});

await test('分阶段总结（保留旧阶段）+ 分卷重压统一收口', async () => {
    let stage = 0;
    const { context, engine } = createHarness({
        chat: makeStories(10),
        onGenerate: async () => {
            stage++;
            if (stage <= 2) return `<星间大总结>\n记忆模式: 分阶段总结\n阶段信息:\n  阶段序号: "第 ${stage} 阶段"\n</星间大总结>`;
            return '<星间卷宗>\n记忆模式: 分卷总结\n</星间卷宗>';
        },
    });

    await engine.saveSettings({ summaryMode: 'staged', rangeMode: 'count', rangeCount: 5, autoApply: true, graceCount: 0 });
    await engine.generateDraft('primary'); // summarizes 0..4
    await engine.generateDraft('primary'); // summarizes 5..9

    const visibleStages = context.chat.filter(m => isSummary(m) && !m.is_system);
    assert.equal(visibleStages.length, 2);

    // Now archive both stage summaries into 1 volume
    await engine.generateDraft('archive', { autoApply: true });
    const visibleAfterArchive = context.chat.filter(m => isSummary(m) && !m.is_system);
    assert.equal(visibleAfterArchive.length, 1);
    assert.equal(tag(visibleAfterArchive[0]).mode, 'archive');
    assert.equal(visibleStages.every(m => m.is_system === true), true);
});

await test('锚定材料独立附着，不随压缩滚动且永不重复', async () => {
    const { context, engine } = createHarness({
        chat: makeStories(6),
        onGenerate: async () => '<星间大总结>\n记忆模式: 全量大总结\n</星间大总结>',
    });

    await engine.addAnchors(['主角随身携带一枚青铜钥匙'], 1);
    await engine.saveSettings({ autoApply: true, graceCount: 0 });
    await engine.generateDraft('primary');

    const firstSummary = context.chat.find(isSummary);
    assert.ok(firstSummary.mes.includes('<星间锚定>'));
    assert.ok(firstSummary.mes.includes('青铜钥匙'));

    // Add more stories and run archive -> anchor block remains intact on the latest summary
    await engine.generateDraft('archive', { autoApply: true });
    const latest = context.chat.filter(m => isSummary(m) && !m.is_system)[0];
    assert.ok(latest.mes.includes('青铜钥匙'));
    assert.equal(stripAnchorBlock(latest.mes).includes('青铜钥匙'), false);
});

await test('副 API 测试连接与楼层记忆提取路由', async () => {
    let hitSecondary = 0;
    const { adapter, engine } = createHarness({
        chat: makeStories(4),
        fetcher: async (url, init) => {
            if (url === 'https://sub.api.test/v1/chat/completions') {
                hitSecondary++;
                const body = JSON.parse(init.body);
                if (body.max_tokens === 16) {
                    return sseResponse(['OK']);
                }
                return sseResponse(['- 港口发生了重要对话\n- 约定次日清晨出发']);
            }
            return new Response('{}', { status: 404 });
        },
    });

    await engine.saveSettings({
        secondaryApiEnabled: true,
        secondaryApiUrl: 'https://sub.api.test',
        secondaryApiKey: 'sk-test',
        secondaryApiModel: 'mini-fast',
        extractRoute: 'secondary',
    });

    const probe = await adapter.testSecondaryApi(engine.settings());
    assert.equal(probe.ok, true);
    assert.equal(probe.streamed, true);

    const extracted = await engine.extractAnchorsFromFloor(2);
    assert.equal(extracted.route, 'secondary');
    assert.equal(extracted.items.length, 2);
    assert.equal(hitSecondary, 2);
});

await test('历史楼层修改温和检测（不锁死）、忽略与原地重跑 + 删总结楼恢复提示', async () => {
    const { context, engine } = createHarness({
        chat: makeStories(6),
        onGenerate: async () => '<星间大总结>\n记忆模式: 全量大总结\n</星间大总结>',
    });

    await engine.saveSettings({ autoApply: true, graceCount: 0 });
    await engine.generateDraft('primary');

    // Edit an already-summarized story floor -> should flag staleness without blocking
    context.chat[1].mes = '第 1 楼被用户修改了关键剧情。';
    let s = await engine.stats();
    assert.equal(s.summaries[0].staleness.stale, true);
    assert.ok(s.summaries[0].staleness.changedIndices.includes(1));

    // Acknowledge clears warning
    await engine.acknowledgeStale(s.summaries[0].id);
    s = await engine.stats();
    assert.equal(s.summaries[0].staleness.stale, false);

    // Delete summary message directly -> stats should surface orphanedHiddenIds
    const sumIdx = context.chat.findIndex(isSummary);
    context.chat.splice(sumIdx, 1);
    s = await engine.stats();
    assert.equal(s.orphanedHiddenIds.length, 6);

    await engine.restoreHiddenMessages(s.orphanedHiddenIds);
    assert.equal(context.chat.every(m => m.is_system === false), true);
});

await test('外部记忆读取兼容酒馆原生 1_memory 与手动总结扫描', async () => {
    const { context, adapter } = createHarness({ chat: makeStories(3) });
    context.extensionPrompts['1_memory'] = { value: '酒馆原生总结内容', position: 0 };
    const ext = await readExternalMemory(context, adapter.capture());
    assert.equal(ext.length, 1);
    assert.ok(ext[0].label.includes('酒馆原生总结'));

    context.chat.push({
        name: 'Char',
        is_user: false,
        is_system: false,
        mes: '<星间大总结>\n记忆模式: 分阶段总结\n阶段信息:\n  阶段序号: "第 1 阶段"\n</星间大总结>',
        extra: {},
    });
    const scan = scanTaggedSummaries(context.chat, YAML);
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].mode, 'staged');
});

await test('一键导入酒馆当前 API 与拉取副 API 模型列表', async () => {
    const { adapter } = createHarness({
        fetcher: async url => {
            if (url === 'https://api.openai.com/v1/models') {
                return new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4.1-mini' }] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            return new Response('{}', { status: 404 });
        },
    });
    const imported = adapter.readCurrentPrimaryApiConfig();
    assert.equal(imported.baseUrl, 'https://api.openai.com/v1');
    assert.equal(imported.model, 'gpt-test');
    const models = await adapter.fetchSecondaryModels({ secondaryApiUrl: imported.baseUrl, secondaryApiKey: 'sk-x' });
    assert.deepEqual(models, ['gpt-4.1-mini', 'gpt-4o-mini']);
});

await test('跨模式切换：全量大总结 -> 分阶段总结 -> 再切回全量统一收口', async () => {
    const receivedRefs = [];
    const { context, engine } = createHarness({
        chat: makeStories(6),
        onGenerate: async args => {
            const payload = JSON.parse(args.prompt[0].content);
            receivedRefs.push(payload.previousSummaries);
            if (payload.mode === 'staged') {
                return '<星间大总结>\n记忆模式: 分阶段总结\n</星间大总结>';
            }
            return '<星间大总结>\n记忆模式: 全量大总结\n</星间大总结>';
        },
    });

    await engine.saveSettings({ summaryMode: 'full', autoApply: true, graceCount: 0 });
    await engine.generateDraft('primary'); // 1st: full summary of 0..5

    // Switch to staged and add 4 new stories
    context.chat.push(...makeStories(4));
    await engine.saveSettings({ summaryMode: 'staged' });
    await engine.generateDraft('primary'); // 2nd: staged summary referencing the previous full summary
    assert.equal(receivedRefs[1].length, 1);
    assert.equal(receivedRefs[1][0].mode, '全量大总结');
    assert.equal(context.chat.filter(m => isSummary(m) && !m.is_system).length, 2);

    // Switch back to full and add 2 more stories -> merges both visible summaries into 1 new full summary
    context.chat.push(...makeStories(2));
    await engine.saveSettings({ summaryMode: 'full' });
    await engine.generateDraft('primary');
    assert.equal(receivedRefs[2].length, 2);
    assert.equal(receivedRefs[2][0].mode, '全量大总结');
    assert.equal(receivedRefs[2][1].mode, '分阶段总结');
    const finalVisible = context.chat.filter(m => isSummary(m) && !m.is_system);
    assert.equal(finalVisible.length, 1);
    assert.equal(Object.keys(tag(finalVisible[0]).coverage).length, 12);
});

await test('自动触发条件：勾选生效 + OR / AND 切换', async () => {
    const base = { autoEnabled: true, autoByMessages: true, autoMessages: 60, autoByTokens: true, autoTokens: 50000, autoLogic: 'or' };
    assert.equal(shouldAuto(base, 65, 10000), true);   // OR: 层数命中
    assert.equal(shouldAuto(base, 20, 52000), true);   // OR: Token 命中
    assert.equal(shouldAuto(base, 20, 10000), false);
    assert.equal(shouldAuto({ ...base, autoLogic: 'and' }, 65, 10000), false); // AND: 缺 Token
    assert.equal(shouldAuto({ ...base, autoLogic: 'and' }, 65, 52000), true);
    assert.equal(shouldAuto({ ...base, autoByMessages: false, autoByTokens: true }, 10, 51000), true);
    assert.equal(shouldAuto({ ...base, autoByMessages: false, autoByTokens: false }, 999, 999999), false);
});

await test('内置三套卡片类型识别（全量 / 分阶段 / 卷宗）', async () => {
    assert.equal(detectCardKind('<星间大总结>\n记忆模式: 全量大总结\n</星间大总结>'), 'full');
    assert.equal(detectCardKind('<星间大总结>\n记忆模式: 分阶段总结\n</星间大总结>'), 'staged');
    assert.equal(detectCardKind('<星间卷宗>\n记忆模式: 分卷总结\n</星间卷宗>'), 'archive');
    assert.equal(detectCardKind('普通对话正文'), null);
});

await test('流式截断/报错保留草稿 + 断点续写无缝闭合', async () => {
    let call = 0;
    const { engine } = createHarness({
        chat: makeStories(6),
        fetcher: async url => {
            if (url === '/api/backends/chat-completions/generate') {
                call++;
                if (call === 1) {
                    // Simulate truncated response with finish_reason: length and missing closing tag
                    const encoder = new TextEncoder();
                    const stream = new ReadableStream({
                        start(controller) {
                            controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '<星间大总结>\n记忆模式: 分阶段总结\n本阶段情节脉络:\n  - 事件经过: "前半段剧情"' } }] }) + '\n\n'));
                            controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }) + '\n\n'));
                            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                            controller.close();
                        },
                    });
                    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
                }
                // Continuation call completes the summary cleanly
                return sseResponse(['    因果与影响: "后半段补全"\n</星间大总结>']);
            }
            return new Response('{}', { status: 200 });
        },
    });

    await engine.saveSettings({ summaryMode: 'staged', autoApply: true });
    const first = await engine.generateDraft('primary');
    // Incomplete draft must NOT silently auto-apply even when autoApply is true
    assert.equal(first.applied, false);
    assert.equal(first.draft.incomplete, true);
    assert.ok(first.draft.warnings.some(w => w.includes('接着续写')));

    const resumed = await engine.continueDraft();
    assert.equal(resumed.draft.incomplete, false);
    assert.ok(resumed.draft.raw.includes('前半段剧情'));
    assert.ok(resumed.draft.raw.includes('后半段补全'));
    assert.ok(resumed.draft.raw.endsWith('</星间大总结>'));
});

await test('删除分阶段总结后重新生成，阶段序号正确归零从第 1 阶段开始', async () => {
    const receivedStages = [];
    const { context, engine } = createHarness({
        chat: makeStories(6),
        onGenerate: async args => {
            const payload = JSON.parse(args.prompt[0].content);
            receivedStages.push(payload.stageNumber);
            return '<星间大总结>\n记忆模式: 分阶段总结\n</星间大总结>';
        },
    });
    await engine.saveSettings({ summaryMode: 'staged', autoApply: true, graceCount: 0 });
    await engine.generateDraft('primary');
    assert.equal(receivedStages[0], '第 1 阶段');

    const firstId = tag(context.chat.find(isSummary)).id;
    await engine.deleteSummary(firstId, true);
    await engine.generateDraft('primary');
    assert.equal(receivedStages[1], '第 1 阶段');
    assert.equal(tag(context.chat.find(isSummary)).stageNumber, 1);
});

console.log(`\n全部完成：${passed} 项测试通过。`);
