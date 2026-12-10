import { readExternalMemory } from './external.js';
import { clone, uuid } from './model.js';

export function generationStateFrom(core) {
    if (typeof core.isGenerating === 'function') return () => !!core.isGenerating();
    if (typeof core.is_send_press === 'boolean') return () => core.is_send_press;
    return undefined;
}

export function compatibilityIssues(context) {
    const missing = ['generateRaw', 'getTokenCountAsync', 'saveChat', 'getRequestHeaders',
        'printMessages'].filter(key => typeof context[key] !== 'function');
    for (const key of ['on', 'emit', 'removeListener']) {
        if (typeof context.eventSource?.[key] !== 'function') missing.push('eventSource.' + key);
    }
    for (const key of ['APP_READY', 'CHAT_CHANGED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED',
        'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (!context.eventTypes?.[key]) missing.push('eventTypes.' + key);
    }
    return missing;
}

export function normalizeOpenAiEndpoint(baseUrl) {
    const clean = String(baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!clean) throw new Error('请先填写副 API 地址（Base URL）。');
    if (/\/chat\/completions$/i.test(clean)) return clean;
    if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return clean + '/chat/completions';
    return clean + '/v1/chat/completions';
}

export function normalizeModelsEndpoint(baseUrl) {
    const clean = String(baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!clean) throw new Error('请先填写副 API 地址（Base URL）。');
    if (/\/chat\/completions$/i.test(clean)) return clean.replace(/\/chat\/completions$/i, '/models');
    if (/\/models$/i.test(clean)) return clean;
    if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) return clean + '/models';
    return clean + '/v1/models';
}

function extractDeltaFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return '';
    // OpenAI / OpenRouter / DeepSeek / Custom SSE delta
    const choice = payload.choices?.[0];
    if (typeof choice?.delta?.content === 'string') return choice.delta.content;
    if (typeof choice?.message?.content === 'string') return choice.message.content;
    if (typeof choice?.text === 'string') return choice.text;
    // Anthropic SSE delta
    if (payload.type === 'content_block_delta' && typeof payload.delta?.text === 'string') return payload.delta.text;
    if (Array.isArray(payload.content)) {
        return payload.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('');
    }
    // Gemini SSE / JSON candidate
    const parts = payload.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
        return parts.filter(part => typeof part?.text === 'string' && !part.thought).map(part => part.text).join('');
    }
    return '';
}

function extractFinishReason(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const choiceReason = payload.choices?.[0]?.finish_reason;
    if (typeof choiceReason === 'string' && choiceReason) return choiceReason;
    const gemReason = payload.candidates?.[0]?.finishReason;
    if (typeof gemReason === 'string' && gemReason) return gemReason;
    if (payload.type === 'message_delta' && typeof payload.delta?.stop_reason === 'string') {
        return payload.delta.stop_reason;
    }
    if (typeof payload.stop_reason === 'string' && payload.stop_reason) return payload.stop_reason;
    return null;
}

export async function readSseOrJson(response, onProgress) {
    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    if (!response.body || contentType.includes('application/json')) {
        const text = await response.text();
        let out = text;
        let finishReason = null;
        try {
            const parsed = JSON.parse(text);
            if (parsed?.error) {
                throw new Error(parsed.error.message || JSON.stringify(parsed.error));
            }
            finishReason = extractFinishReason(parsed);
            const extracted = extractDeltaFromPayload(parsed);
            if (extracted) out = extracted;
        } catch (error) {
            if (error instanceof SyntaxError) { /* keep raw text */ }
            else throw error;
        }
        if (out) onProgress?.(out, out);
        return { text: out, streamed: false, finishReason, doneSignal: true };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let accumulated = '';
    let streamed = false;
    let finishReason = null;
    let doneSignal = false;

    const handleLine = line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) return;
        const data = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
        if (!data) return;
        if (data === '[DONE]') {
            doneSignal = true;
            return;
        }
        try {
            const parsed = JSON.parse(data);
            if (parsed?.error) {
                throw new Error(parsed.error.message || JSON.stringify(parsed.error));
            }
            const reason = extractFinishReason(parsed);
            if (reason) finishReason = reason;
            const delta = extractDeltaFromPayload(parsed);
            if (delta) {
                streamed = true;
                accumulated += delta;
                onProgress?.(accumulated, delta);
            }
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
    };

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) handleLine(line);
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer);
    } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
    }

    return { text: accumulated, streamed, finishReason, doneSignal };
}

function resolveChatCompletionPayload(context, request, maxTokens) {
    const oai = context.chatCompletionSettings;
    if (context.mainApi !== 'openai' || !oai) return null;
    const source = oai.chat_completion_source;
    if (!source) return null;

    const modelBySource = {
        openai: oai.openai_model,
        claude: oai.claude_model,
        openrouter: oai.openrouter_model,
        ai21: oai.ai21_model,
        makersuite: oai.google_model,
        vertexai: oai.vertexai_model,
        mistralai: oai.mistralai_model,
        custom: oai.custom_model,
        cohere: oai.cohere_model,
        perplexity: oai.perplexity_model,
        groq: oai.groq_model,
        deepseek: oai.deepseek_model,
        xai: oai.xai_model,
        aimlapi: oai.aimlapi_model,
        pollinations: oai.pollinations_model,
        moonshot: oai.moonshot_model,
        fireworks: oai.fireworks_model,
        cometapi: oai.cometapi_model,
        azure_openai: oai.azure_openai_model,
        zai: oai.zai_model,
        siliconflow: oai.siliconflow_model,
    };
    const model = modelBySource[source] || oai.custom_model || oai.openai_model;
    if (!model) return null;

    const messages = [
        { role: 'system', content: request.systemPrompt },
        ...(Array.isArray(request.prompt) ? request.prompt : [{ role: 'user', content: String(request.prompt ?? '') }]),
    ];

    const payload = {
        messages,
        model,
        chat_completion_source: source,
        stream: true,
        max_tokens: maxTokens,
        temperature: typeof oai.temp_openai === 'number' ? oai.temp_openai : 0.7,
    };
    if (source === 'custom' && oai.custom_url) {
        payload.custom_url = oai.custom_url;
        if (oai.custom_include_body) payload.custom_include_body = oai.custom_include_body;
        if (oai.custom_exclude_body) payload.custom_exclude_body = oai.custom_exclude_body;
        if (oai.custom_include_headers) payload.custom_include_headers = oai.custom_include_headers;
    }
    if (oai.reverse_proxy) payload.reverse_proxy = oai.reverse_proxy;
    if (oai.proxy_password) payload.proxy_password = oai.proxy_password;
    return payload;
}

export class TavernAdapter {
    constructor(
        getContext = () => globalThis.SillyTavern.getContext(),
        fetcher = (...args) => fetch(...args),
        regexLoader = () => import('/scripts/extensions/regex/engine.js'),
    ) {
        this.getContext = getContext;
        this.fetcher = fetcher;
        this.regexLoader = regexLoader;
    }

    context() { return this.getContext(); }

    capture() {
        const c = this.context();
        if (c.groupId) throw new Error('当前仅支持单角色聊天，群聊尚未开放。');
        const character = c.characters?.[c.characterId];
        const chatId = c.getCurrentChatId?.() ?? c.chatId;
        if (!chatId || (!c.groupId && !character?.avatar)) {
            throw new Error('请先打开已保存的角色聊天。');
        }
        return {
            chatId,
            groupId: c.groupId || null,
            avatar: character?.avatar,
            name: character?.name,
            key: c.groupId ? 'group:' + c.groupId + ':' + chatId : 'solo:' + character.avatar + ':' + chatId,
            chat: c.chat,
            metadata: c.chatMetadata,
        };
    }

    assertCurrent(handle) {
        const now = this.capture();
        if (now.key !== handle.key || now.chat !== handle.chat || now.metadata !== handle.metadata) {
            throw new Error('聊天已切换，已停止本次操作。');
        }
    }

    async connectNativeGenerationState() {
        try {
            const core = await import('/script.js');
            this.nativeIsGenerating = generationStateFrom(core);
        } catch { /* fallback to UI/stream state */ }
    }

    activeStream() {
        const stream = this.context().streamingProcessor;
        return !!stream && stream.isFinished !== true && stream.isStopped !== true;
    }

    nativeBusy() { return typeof this.nativeIsGenerating === 'function' && !!this.nativeIsGenerating(); }

    busy() {
        return this.nativeBusy()
            || globalThis.document?.body?.dataset.generating === 'true'
            || this.activeStream();
    }

    async save(handle) {
        this.assertCurrent(handle);
        await this.context().saveChat();
        this.assertCurrent(handle);
    }

    async createBackup(handle) {
        this.assertCurrent(handle);
        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate())
            + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
        const name = handle.chatId + ' - 丛鸦备份 ' + stamp;
        const metadata = clone(handle.metadata);
        metadata.main_chat = handle.chatId;
        metadata.integrity = uuid();
        const payload = [{ chat_metadata: metadata, user_name: 'unused', character_name: 'unused' }, ...clone(handle.chat)];
        const response = await this.fetcher(handle.groupId ? '/api/chats/group/save' : '/api/chats/save', {
            method: 'POST',
            headers: this.context().getRequestHeaders(),
            body: JSON.stringify(handle.groupId
                ? { id: name, chat: payload }
                : { ch_name: handle.name, file_name: name, avatar_url: handle.avatar, chat: payload }),
        });
        if (!response.ok) throw new Error('备份保存失败（HTTP ' + response.status + '）。');
        return name;
    }

    materials() {
        const c = this.context();
        const card = c.characters?.[c.characterId];
        const data = card?.data ?? card ?? {};
        return {
            name: card?.name ?? data.name ?? '',
            description: data.description ?? '',
            personality: data.personality ?? '',
            scenario: data.scenario ?? '',
        };
    }

    async promptMessages(chat, messages, settings) {
        if (!settings.usePromptRegex) return messages.map(message => ({ message, text: message.mes }));
        if (!messages.length) return [];
        let regex;
        try {
            this.regexModule ??= await this.regexLoader();
            regex = this.regexModule;
            if (typeof regex.getRegexedString !== 'function'
                || regex.regex_placement?.USER_INPUT === undefined
                || regex.regex_placement?.AI_OUTPUT === undefined) {
                throw new Error('正则接口不完整');
            }
        } catch (error) {
            throw new Error('无法加载酒馆发送正则：' + error.message + '。可在设置中关闭“按发送正则读取楼层”后读取原文。');
        }
        const canUseTools = this.context().isToolCallingSupported?.() ?? false;
        const core = chat.filter(message => !message.is_system
            || (canUseTools && Array.isArray(message.extra?.tool_invocations)));
        const indices = new Map(core.map((message, index) => [message, index]));
        return messages.map(message => {
            const index = indices.get(message);
            const depth = index === undefined ? 0 : core.length - index - 1;
            const placement = message.is_user ? regex.regex_placement.USER_INPUT : regex.regex_placement.AI_OUTPUT;
            const text = regex.getRegexedString(message.mes, placement, { isPrompt: true, depth });
            return { message, text: typeof text === 'string' ? text : message.mes };
        });
    }

    async externalMemory(settings) {
        if (!settings.includeExternalMemory) return [];
        const handle = this.capture();
        const sources = await readExternalMemory(this.context(), handle);
        this.assertCurrent(handle);
        return sources;
    }

    async tokens(text) {
        if (!text || !text.trim()) return 0;
        const count = await this.context().getTokenCountAsync(text);
        if (!Number.isFinite(count) || count < 0) return Math.ceil(text.length / 2);
        return count;
    }

    capacity(settings) {
        const c = this.context();
        return settings.contextLimit
            || (c.mainApi === 'openai' ? Number(c.chatCompletionSettings?.openai_max_context) : Number(c.maxContext));
    }

    yaml() { return globalThis.SillyTavern?.libs?.yaml; }

    canUseSecondary(settings) {
        return !!(settings?.secondaryApiEnabled && settings.secondaryApiUrl?.trim() && settings.secondaryApiModel?.trim());
    }

    readCurrentPrimaryApiConfig() {
        const c = this.context();
        const oai = c.chatCompletionSettings;
        if (c.mainApi !== 'openai' || !oai) {
            throw new Error('当前酒馆未处于 Chat Completion 模式，无法自动导入 OpenAI 兼容配置。');
        }
        const source = oai.chat_completion_source || 'openai';
        const defaultUrls = {
            openai: 'https://api.openai.com/v1',
            deepseek: 'https://api.deepseek.com/v1',
            openrouter: 'https://openrouter.ai/api/v1',
            xai: 'https://api.x.ai/v1',
            groq: 'https://api.groq.com/openai/v1',
            mistralai: 'https://api.mistral.ai/v1',
            moonshot: 'https://api.moonshot.cn/v1',
            siliconflow: 'https://api.siliconflow.cn/v1',
            fireworks: 'https://api.fireworks.ai/inference/v1',
            perplexity: 'https://api.perplexity.ai',
            custom: oai.custom_url || '',
        };
        const modelBySource = {
            openai: oai.openai_model,
            claude: oai.claude_model,
            openrouter: oai.openrouter_model,
            makersuite: oai.google_model,
            mistralai: oai.mistralai_model,
            custom: oai.custom_model,
            deepseek: oai.deepseek_model,
            xai: oai.xai_model,
            groq: oai.groq_model,
            moonshot: oai.moonshot_model,
            siliconflow: oai.siliconflow_model,
        };
        const baseUrl = String((source === 'custom' ? oai.custom_url : '') || oai.reverse_proxy || defaultUrls[source] || '').trim();
        const model = String(modelBySource[source] || oai.custom_model || oai.openai_model || '').trim();

        // Try reading visible key input from SillyTavern UI if present and not masked.
        let apiKey = '';
        const keyInputIds = [
            '#api_key_' + source,
            source === 'custom' ? '#api_key_custom' : '',
            '#openai_reverse_proxy_password',
        ].filter(Boolean);
        for (const sel of keyInputIds) {
            const val = globalThis.document?.querySelector?.(sel)?.value?.trim();
            if (val && !/^\*+$/.test(val)) {
                apiKey = val;
                break;
            }
        }
        return {
            source,
            baseUrl,
            model,
            apiKey,
            keyFound: !!apiKey,
        };
    }

    async fetchSecondaryModels(settings) {
        const url = normalizeModelsEndpoint(settings.secondaryApiUrl);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const headers = {};
            if (settings.secondaryApiKey?.trim()) {
                headers.Authorization = 'Bearer ' + settings.secondaryApiKey.trim();
            }
            const response = await this.fetcher(url, { method: 'GET', headers, signal: controller.signal });
            if (!response.ok) {
                const detail = (await response.text().catch(() => '')).slice(0, 180);
                throw new Error('HTTP ' + response.status + (detail ? '：' + detail : ''));
            }
            const data = await response.json();
            const rawList = Array.isArray(data?.data)
                ? data.data
                : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
            const ids = rawList
                .map(item => typeof item === 'string' ? item : String(item?.id ?? item?.name ?? '').trim())
                .map(id => id.replace(/^models\//, ''))
                .filter(Boolean);
            const unique = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
            if (!unique.length) throw new Error('接口返回了空的模型列表。');
            return unique;
        } catch (error) {
            if (error?.name === 'AbortError') throw new Error('拉取模型列表超时（15 秒）。');
            throw new Error('拉取模型失败：' + error.message);
        } finally {
            clearTimeout(timer);
        }
    }

    async generateSecondary(request, settings, { signal, onProgress, maxTokens } = {}) {
        const url = normalizeOpenAiEndpoint(settings.secondaryApiUrl);
        const headers = { 'Content-Type': 'application/json' };
        if (settings.secondaryApiKey?.trim()) {
            headers.Authorization = 'Bearer ' + settings.secondaryApiKey.trim();
        }
        const messages = [
            { role: 'system', content: request.systemPrompt },
            ...(Array.isArray(request.prompt) ? request.prompt : [{ role: 'user', content: String(request.prompt ?? '') }]),
        ];
        const response = await this.fetcher(url, {
            method: 'POST',
            headers,
            signal,
            body: JSON.stringify({
                model: settings.secondaryApiModel.trim(),
                messages,
                stream: true,
                max_tokens: maxTokens ?? settings.responseTokens,
                temperature: 0.5,
            }),
        });
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 240);
            throw new Error('副 API 请求失败（HTTP ' + response.status + '）' + (detail ? '：' + detail : ''));
        }
        const result = await readSseOrJson(response, onProgress);
        if (!result.text.trim()) throw new Error('副 API 返回内容为空。');
        this.lastGenerateMeta = { finishReason: result.finishReason, doneSignal: result.doneSignal, streamed: result.streamed };
        return result.text;
    }

    async testSecondaryApi(settings) {
        const started = Date.now();
        const url = normalizeOpenAiEndpoint(settings.secondaryApiUrl);
        if (!settings.secondaryApiModel?.trim()) {
            throw new Error('请先填写副 API 模型名称。');
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        try {
            const headers = { 'Content-Type': 'application/json' };
            if (settings.secondaryApiKey?.trim()) {
                headers.Authorization = 'Bearer ' + settings.secondaryApiKey.trim();
            }
            const response = await this.fetcher(url, {
                method: 'POST',
                headers,
                signal: controller.signal,
                body: JSON.stringify({
                    model: settings.secondaryApiModel.trim(),
                    messages: [{ role: 'user', content: 'Reply with OK only.' }],
                    stream: true,
                    max_tokens: 16,
                    temperature: 0,
                }),
            });
            if (!response.ok) {
                const detail = (await response.text().catch(() => '')).slice(0, 240);
                throw new Error('HTTP ' + response.status + (detail ? '：' + detail : ''));
            }
            const { text, streamed } = await readSseOrJson(response);
            return {
                ok: true,
                latencyMs: Date.now() - started,
                model: settings.secondaryApiModel.trim(),
                streamed,
                preview: text.trim().slice(0, 60) || 'OK',
            };
        } catch (error) {
            if (error?.name === 'AbortError') {
                throw new Error('测试连接超时（20 秒未响应）。');
            }
            throw new Error('副 API 连接测试失败：' + error.message);
        } finally {
            clearTimeout(timer);
        }
    }

    async generatePrimaryStream(request, settings, { signal, onProgress, maxTokens } = {}) {
        const c = this.context();
        const payload = resolveChatCompletionPayload(c, request, maxTokens ?? settings.responseTokens);
        if (!payload) return null;
        try {
            const response = await this.fetcher('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: c.getRequestHeaders(),
                signal,
                body: JSON.stringify(payload),
            });
            if (!response.ok) {
                // Fall back cleanly to generateRaw for unsupported proxies/backends unless aborted.
                return null;
            }
            const result = await readSseOrJson(response, onProgress);
            this.lastGenerateMeta = { finishReason: result.finishReason, doneSignal: result.doneSignal, streamed: result.streamed };
            return result.text.trim() ? result.text : null;
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            return null;
        }
    }

    async generate(request, settings, options = {}) {
        const { route = 'primary', signal, onProgress, maxTokens } = options;
        if (route === 'secondary' && this.canUseSecondary(settings)) {
            return this.generateSecondary(request, settings, { signal, onProgress, maxTokens });
        }
        // Prefer streaming via SillyTavern's Chat Completion backend to avoid 524 gateway timeouts.
        const streamed = await this.generatePrimaryStream(request, settings, { signal, onProgress, maxTokens });
        if (streamed !== null) return streamed;

        if (signal?.aborted) {
            const err = new Error('本次任务已手动终止。');
            err.name = 'AbortError';
            throw err;
        }
        // Fallback to native generateRaw (non-streaming).
        const args = {
            systemPrompt: request.systemPrompt,
            prompt: request.prompt,
            responseLength: maxTokens ?? settings.responseTokens,
            trimNames: false,
        };
        const raw = await this.context().generateRaw(args);
        if (typeof raw === 'string' && raw) onProgress?.(raw, raw);
        return raw;
    }

    async refresh() {
        const c = this.context();
        if (typeof c.reloadCurrentChat === 'function') {
            await c.reloadCurrentChat();
            return;
        }
        if (typeof c.printMessages === 'function') {
            globalThis.document?.querySelectorAll('#chat > .mes, #chat > #show_more_messages').forEach(node => node.remove());
            await c.printMessages();
        }
    }

    notify(text, level = 'info') {
        if (!globalThis.toastr) return;
        const type = level === true ? 'error' : (level === false ? 'info' : level);
        const fn = globalThis.toastr[type] ?? globalThis.toastr.info;
        fn.call(globalThis.toastr, text, '星间记忆 · 丛鸦版');
    }
}
