// 漫格 · 对话漫画
// 把一条角色回复改编成多格漫画：酒馆模型负责分镜，ComfyUI 负责画面，代码负责排字。

import {
    cleanSource, storyboardSystem, storyboardPayload, parseStoryboard,
    buildPanelPrompt, buildNegative, DEFAULT_STYLE, DEFAULT_NEGATIVE, DEFAULT_QUALITY,
} from './storyboard.mjs';
import {
    parseWorkflow, autoBind, validateBindings, describeBindings, generatePanel,
    testComfy, panelSize, randomSeed, normalizeComfyUrl, DEFAULT_WORKFLOW,
} from './comfy.mjs';
import { LAYOUTS, layoutCells, panelAspect } from './layout.mjs';
import { renderSheet, tickElapsed, composePng, downloadBlob } from './render.mjs';

const ID = 'comic-frame';
const RUNTIME = '__comicFrameRuntime';
const VERSION = '0.1.0';
const PANEL_COUNTS = [3, 4, 6];
const EVENT_NAMES = ['CHAT_CHANGED', 'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED'];

const DEFAULTS = {
    comfyUrl: 'http://127.0.0.1:8188',
    workflow: null,
    bindings: {
        sampler: '', positive: '', negative: '', seed: '', size: '', save: '',
        checkpoint: '', checkpointName: '',
    },
    style: DEFAULT_STYLE,
    quality: DEFAULT_QUALITY,
    negative: DEFAULT_NEGATIVE,
    baseSize: 768,
    panelCount: 4,
    layout: 'auto',
    maxSource: 2000,
    retryParse: true,
    autoGenerate: true,
    includeContext: true,
};

let runtime = null;
const ctx = () => globalThis.SillyTavern.getContext();

// ---------------------------------------------------------------- 小工具

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

const ICONS = {
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
    download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 20h16"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    copy: '<rect x="8" y="8" width="11" height="12" rx="2"/><path d="M5 16V6a2 2 0 0 1 2-2h8"/>',
    play: '<path d="M8 5l11 7-11 7z"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    dice: '<rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="9" cy="9" r="1.1"/><circle cx="15" cy="15" r="1.1"/><circle cx="15" cy="9" r="1.1"/><circle cx="9" cy="15" r="1.1"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-8 8"/>',
    save: '<path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h7V3"/><path d="M8 21v-7h8v7"/>',
    wand: '<path d="m4 20 12-12"/><path d="M14 4l1 2 2 1-2 1-1 2-1-2-2-1 2-1z"/>',
    sliders: '<path d="M4 7h9"/><path d="M17 7h3"/><circle cx="15" cy="7" r="2"/><path d="M4 17h3"/><path d="M11 17h9"/><circle cx="9" cy="17" r="2"/>',
    arrow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
};

function icon(name) {
    const span = el('span', 'cf-ico');
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] ?? ''}</svg>`;
    return span;
}

function button(text, action, className = '', iconName = '') {
    const node = el('button', `menu_button cf-btn ${className}`.trim());
    node.type = 'button';
    if (iconName) node.append(icon(iconName));
    if (text) node.append(el('span', 'cf-btn-label', text));
    node.addEventListener('click', action);
    return node;
}

function toast(message, level = 'info') {
    const t = globalThis.toastr;
    if (t?.[level]) t[level](message, '漫格');
    else console.log(`[漫格] ${message}`);
}

const messageOf = error => error?.message || '操作失败，请检查酒馆连接。';

function showError(error) {
    console.error('[漫格]', error);
    toast(messageOf(error), 'error');
}

function stamp() {
    return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

function safeName(value) {
    return String(value || '漫画').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || '漫画';
}

function newId() {
    const uuid = globalThis.crypto?.randomUUID?.();
    return uuid ?? `cf-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

/** 把 {{char}}/{{user}} 之类的宏换成当前名字；失败就原样返回。 */
function resolveText(text) {
    try {
        const fn = ctx().substituteParams;
        return typeof fn === 'function' ? fn(String(text ?? '')) : String(text ?? '');
    } catch {
        return String(text ?? '');
    }
}

// ---------------------------------------------------------------- 设置

function settings() {
    const c = ctx();
    const store = c.extensionSettings;
    if (!store[ID] || typeof store[ID] !== 'object' || Array.isArray(store[ID])) store[ID] = {};
    const saved = store[ID];
    let changed = false;
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (!(key in saved)) {
            saved[key] = clone(value);
            changed = true;
        }
    }
    saved.bindings = { ...clone(DEFAULTS.bindings), ...(saved.bindings ?? {}) };
    if (changed) c.saveSettingsDebounced?.();
    return saved;
}

function saveSettings() {
    try {
        ctx().saveSettingsDebounced?.();
    } catch (error) {
        showError(error);
    }
}

// ---------------------------------------------------------------- 生命周期

function checkHost() {
    const c = ctx();
    const missing = [];
    for (const key of ['extensionSettings', 'getRequestHeaders', 'chat']) {
        if (!c?.[key]) missing.push(key);
    }
    if (!c?.eventSource || !c?.eventTypes) missing.push('eventSource/eventTypes');
    if (typeof c?.generateRaw !== 'function' && typeof c?.generateQuietPrompt !== 'function') missing.push('generateRaw');
    if (missing.length) throw new Error(`当前酒馆缺少漫格需要的接口：${missing.join('、')}。请更新客户端后重载扩展。`);
}

export function onEnable() {
    if (runtime && !runtime.destroyed) return;
    try {
        checkHost();
    } catch (error) {
        console.error('[漫格]', error);
        toast(messageOf(error), 'error');
        return;
    }
    runtime = {
        destroyed: false,
        nodes: new Set(),
        subs: [],
        dialog: null,
        bound: null,
        record: null,
        job: null,
        timer: null,
        raf: 0,
        planning: false,
        planToken: 0,
        setupFor: '',
    };
    globalThis[RUNTIME] = { destroy: onDisable };
    mountSettings();
    for (const name of EVENT_NAMES) {
        const event = ctx().eventTypes?.[name];
        if (!event) continue;
        const callback = () => scheduleDecorate();
        ctx().eventSource.on(event, callback);
        runtime.subs.push([ctx().eventSource, event, callback]);
    }
    // 切聊天时关掉旧漫画窗口并停掉还在跑的队列，避免结果写到新聊天。
    const chatEvent = ctx().eventTypes?.CHAT_CHANGED;
    if (chatEvent) {
        const callback = () => {
            if (!runtime) return;
            if (runtime.job?.running) {
                runtime.job.cancelled = true;
                try { runtime.job.controller.abort(); } catch { /* 忽略 */ }
            }
            closeDialog();
        };
        ctx().eventSource.on(chatEvent, callback);
        runtime.subs.push([ctx().eventSource, chatEvent, callback]);
    }
    scheduleDecorate();
}

export function onDisable() {
    if (!runtime) return;
    runtime.destroyed = true;
    try { runtime.job?.controller?.abort(); } catch { /* 忽略 */ }
    if (runtime.job) runtime.job.cancelled = true;
    clearInterval(runtime.timer);
    if (runtime.raf) cancelAnimationFrame(runtime.raf);
    for (const [source, event, callback] of runtime.subs) source.removeListener(event, callback);
    try { if (runtime.dialog?.open) runtime.dialog.close(); } catch { /* 忽略 */ }
    for (const node of runtime.nodes) {
        try { if (node.tagName === 'DIALOG' && node.open) node.close(); } catch { /* 忽略 */ }
        node.remove();
    }
    for (const node of document.querySelectorAll('.cf-msg-button, .cf-strip, .cf-dialog')) node.remove();
    runtime.dialog = null;
    runtime = null;
}

export function onDelete() {
    onDisable();
}

function scheduleDecorate() {
    if (!runtime || runtime.destroyed || runtime.raf) return;
    runtime.raf = requestAnimationFrame(() => {
        if (!runtime || runtime.destroyed) return;
        runtime.raf = 0;
        try { decorateMessages(); } catch (error) { console.error('[漫格]', error); }
    });
}

// ---------------------------------------------------------------- 设置界面

function mountSettings(attempt = 0) {
    const host = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!host) {
        if (attempt < 6 && runtime && !runtime.destroyed) setTimeout(() => mountSettings(attempt + 1), 400);
        return;
    }
    if (!runtime || runtime.destroyed || document.getElementById('cf-settings')) return;
    const s = settings();
    const box = el('details', 'cf-settings');
    box.id = 'cf-settings';
    box.append(el('summary', '', '漫格 · 对话漫画'));
    box.append(el('p', 'cf-help', '把一条角色回复改编成多格漫画。分镜调用当前酒馆模型，出图经酒馆后端转给 ComfyUI，气泡与对白由插件排版，不交给画图模型。'));

    // 连接
    const conn = el('div', 'cf-conn');
    const urlInput = el('input', 'text_pole');
    urlInput.type = 'text';
    urlInput.value = s.comfyUrl;
    urlInput.placeholder = 'http://127.0.0.1:8188';
    urlInput.setAttribute('aria-label', 'ComfyUI 服务地址');
    const testStatus = el('p', 'cf-status');
    testStatus.setAttribute('role', 'status');
    conn.append(urlInput, button('测试连接', async () => {
        testStatus.textContent = '正在连接…';
        try {
            await testComfy(ctx(), urlInput.value, AbortSignal.timeout(15000));
            testStatus.textContent = '连接正常。';
            testStatus.dataset.ok = '1';
        } catch (error) {
            testStatus.textContent = messageOf(error);
            testStatus.dataset.ok = '0';
        }
    }), testStatus);
    box.append(conn);

    // 工作流
    const wf = el('details', 'cf-sub');
    wf.append(el('summary', '', 'ComfyUI 工作流'));
    wf.append(el('p', 'cf-help', '在 ComfyUI 用「导出 (API)」拿到 JSON，粘贴或导入。默认工作流只是示例，请把 ckpt_name 换成你本机有的模型。'));
    const wfText = el('textarea', 'text_pole cf-workflow');
    wfText.rows = 7;
    wfText.spellcheck = false;
    wfText.placeholder = '粘贴 ComfyUI API 格式工作流 JSON';
    if (s.workflow) wfText.value = JSON.stringify(s.workflow, null, 2);
    wf.append(wfText);

    const chips = el('div', 'cf-chips');
    const advanced = el('details', 'cf-sub2');
    advanced.append(el('summary', '', '手动绑定节点（自动识别失败时用）'));
    const inputs = {};
    for (const [key, label] of [['positive', '正向提示词节点'], ['negative', '负向提示词节点'], ['seed', '种子节点'], ['size', '尺寸节点'], ['save', '保存图片节点']]) {
        const line = el('label', 'cf-row cf-row-inline');
        line.append(el('span', 'cf-row-label', label));
        const input = el('input', 'text_pole');
        input.value = s.bindings[key] ?? '';
        input.placeholder = '节点 ID，例如 6';
        line.append(input);
        advanced.append(line);
        inputs[key] = input;
    }
    const ckptLine = el('label', 'cf-row cf-row-inline');
    ckptLine.append(el('span', 'cf-row-label', '模型文件名'));
    const ckpt = el('input', 'text_pole');
    ckpt.value = s.bindings.checkpointName ?? '';
    ckpt.placeholder = 'sd_xl_base_1.0.safetensors';
    ckptLine.append(ckpt);
    advanced.append(ckptLine);
    wf.append(advanced);

    const wfStatus = el('p', 'cf-status');
    wfStatus.setAttribute('role', 'status');
    const paintChips = () => {
        chips.replaceChildren();
        const current = settings();
        if (!current.workflow) {
            chips.append(el('span', 'cf-chip cf-chip-muted', '尚未导入工作流'));
            return;
        }
        for (const item of describeBindings(current.workflow, current.bindings)) {
            const chip = el('span', 'cf-chip', `${item.name} · ${item.detail}`);
            if (item.detail === '未绑定') chip.dataset.bad = '1';
            chips.append(chip);
        }
    };
    const applyWorkflow = (raw, source) => {
        try {
            const workflow = parseWorkflow(raw);
            const bindings = autoBind(workflow);
            Object.assign(settings(), { workflow, bindings: { ...settings().bindings, ...bindings } });
            wfText.value = JSON.stringify(workflow, null, 2);
            for (const key of Object.keys(inputs)) inputs[key].value = bindings[key] ?? '';
            ckpt.value = bindings.checkpointName ?? '';
            paintChips();
            const missing = validateBindings(workflow, bindings);
            wfStatus.textContent = missing.length ? `已导入，但${missing.join('；')}` : `已从${source}导入并识别到出图节点。记得点「保存设置」。`;
            saveSettings();
        } catch (error) {
            wfStatus.textContent = messageOf(error);
        }
    };
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.hidden = true;
    fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        try {
            applyWorkflow(await file.text(), '文件');
        } finally {
            fileInput.value = '';
        }
    });
    const actions = el('div', 'cf-actions');
    actions.append(
        button('识别并保存', () => applyWorkflow(wfText.value, '粘贴内容')),
        (() => {
            const label = el('label', 'menu_button cf-btn cf-file', '导入文件');
            label.append(fileInput);
            return label;
        })(),
        button('载入示例', () => {
            applyWorkflow(clone(DEFAULT_WORKFLOW), '示例');
            wfStatus.textContent = '已载入示例工作流。请把「模型文件名」改成你本机有的 checkpoint，否则 ComfyUI 会报错。';
        }),
        button('清空', () => {
            Object.assign(settings(), { workflow: null, bindings: clone(DEFAULTS.bindings) });
            wfText.value = '';
            for (const key of Object.keys(inputs)) inputs[key].value = '';
            ckpt.value = '';
            paintChips();
            wfStatus.textContent = '已清空工作流。';
            saveSettings();
        }),
    );
    wf.append(actions, chips, wfStatus);
    box.append(wf);
    paintChips();

    // 画风
    const styleBox = el('details', 'cf-sub');
    styleBox.append(el('summary', '', '画风与质量'));
    const fields = {};
    for (const [key, label] of [['style', '画风提示词'], ['quality', '质量词'], ['negative', '负向提示词']]) {
        const line = el('label', 'cf-row');
        line.append(el('span', 'cf-row-label', label));
        const area = el('textarea', 'text_pole');
        area.rows = key === 'style' ? 3 : 2;
        area.value = s[key];
        area.spellcheck = false;
        line.append(area);
        styleBox.append(line);
        fields[key] = area;
    }
    const sizeLine = el('label', 'cf-row cf-row-inline');
    sizeLine.append(el('span', 'cf-row-label', '出图基准边长'));
    const baseSelect = el('select', 'text_pole');
    for (const value of [512, 768, 1024]) {
        const option = el('option', '', `${value}px`);
        option.value = String(value);
        baseSelect.append(option);
    }
    baseSelect.value = String(s.baseSize);
    sizeLine.append(baseSelect);
    styleBox.append(sizeLine);
    box.append(styleBox);

    // 行为
    const behavior = el('details', 'cf-sub');
    behavior.append(el('summary', '', '改编与出图'));
    const countLine = el('label', 'cf-row cf-row-inline');
    countLine.append(el('span', 'cf-row-label', '默认格数'));
    const countSelect = el('select', 'text_pole');
    for (const value of PANEL_COUNTS) {
        const option = el('option', '', `${value} 格`);
        option.value = String(value);
        countSelect.append(option);
    }
    countSelect.value = String(s.panelCount);
    countLine.append(countSelect);
    behavior.append(countLine);

    const maxLine = el('label', 'cf-row cf-row-inline');
    maxLine.append(el('span', 'cf-row-label', '正文上限（字符）'));
    const maxInput = el('input', 'text_pole');
    maxInput.type = 'number';
    maxInput.min = '500';
    maxInput.max = '6000';
    maxInput.step = '100';
    maxInput.value = String(s.maxSource);
    maxLine.append(maxInput);
    behavior.append(maxLine);

    const toggles = {};
    for (const [key, label] of [['autoGenerate', '改编完自动出图'], ['retryParse', 'JSON 解析失败时自动重试一次'], ['includeContext', '把前面 2 条消息作为上下文']]) {
        const line = el('label', 'cf-toggle');
        const input = el('input');
        input.type = 'checkbox';
        input.checked = s[key] !== false;
        line.append(input, el('span', '', label));
        behavior.append(line);
        toggles[key] = input;
    }
    box.append(behavior);

    const saveStatus = el('p', 'cf-status');
    saveStatus.setAttribute('role', 'status');
    box.append(el('p', 'cf-help', '出图请求由酒馆后端转发，ComfyUI 不需要额外开 CORS。图片保存在酒馆 user/images/comic-frame 下。'));
    box.append(button('为最后一条角色回复生成漫画', () => {
        const chat = ctx().chat ?? [];
        const index = chat.map((message, i) => (!message?.is_user && !message?.is_system ? i : -1)).filter(i => i >= 0).pop();
        if (index === undefined) {
            toast('当前聊天里还没有角色回复。', 'warning');
            return;
        }
        openComic(index).catch(showError);
    }));
    box.append(button('保存设置', () => {
        try {
            const current = settings();
            const next = {
                comfyUrl: urlInput.value.trim() ? normalizeComfyUrl(urlInput.value) : '',
                style: fields.style.value.trim() || DEFAULT_STYLE,
                quality: fields.quality.value.trim(),
                negative: fields.negative.value.trim() || DEFAULT_NEGATIVE,
                baseSize: Number(baseSelect.value) || 768,
                panelCount: Number(countSelect.value) || 4,
                maxSource: Math.max(500, Math.min(6000, Number(maxInput.value) || 2000)),
                autoGenerate: toggles.autoGenerate.checked,
                retryParse: toggles.retryParse.checked,
                includeContext: toggles.includeContext.checked,
                bindings: {
                    ...current.bindings,
                    positive: inputs.positive.value.trim(),
                    negative: inputs.negative.value.trim(),
                    seed: inputs.seed.value.trim(),
                    size: inputs.size.value.trim(),
                    save: inputs.save.value.trim(),
                    checkpointName: ckpt.value.trim(),
                },
            };
            if (current.workflow) {
                const errors = validateBindings(current.workflow, next.bindings);
                if (errors.length) throw new Error(errors.join('；'));
            }
            Object.assign(current, next);
            saveSettings();
            paintChips();
            saveStatus.textContent = '设置已保存。';
            toast('设置已保存。', 'success');
        } catch (error) {
            saveStatus.textContent = messageOf(error);
        }
    }), saveStatus);

    host.append(box);
    runtime.nodes.add(box);
}

// ---------------------------------------------------------------- 消息上的入口

function findRecord(message) {
    const store = message?.extra?.[ID];
    const variants = Array.isArray(store?.variants) ? store.variants : [];
    const swipe = Number(message?.swipe_id ?? 0);
    for (let i = variants.length - 1; i >= 0; i--) {
        const variant = variants[i];
        if (variant?.original === message?.mes && Number(variant.swipe ?? 0) === swipe) return variant;
    }
    return null;
}

async function persistRecord(record) {
    const c = ctx();
    if (c.chatId !== record.chatId) throw new Error('聊天已切换，本次结果没有写回。');
    let message = c.chat?.[record.messageIndex];
    // 上面的消息被删除后楼层会移动，用 send_date 找回原消息，别写错楼层。
    if (record.sendDate && message?.send_date !== record.sendDate) {
        const found = (c.chat ?? []).findIndex(item => item?.send_date === record.sendDate);
        if (found >= 0) {
            record.messageIndex = found;
            message = c.chat[found];
        }
    }
    if (!message) throw new Error('原消息已不在当前聊天里，结果没有写回。');
    message.extra ??= {};
    const store = message.extra[ID] ??= { version: 1, variants: [] };
    if (!Array.isArray(store.variants)) store.variants = [];
    const at = store.variants.findIndex(variant => variant?.id === record.id);
    if (at >= 0) store.variants[at] = record;
    else store.variants.push(record);
    record.updatedAt = Date.now();
    await c.saveChat?.();
}

function ensureMessageButton(node, index) {
    const host = node.querySelector('.mes_buttons');
    if (!host || host.querySelector('.cf-msg-button')) return;
    const btn = el('div', 'mes_button cf-msg-button');
    btn.title = '生成漫画';
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;
    btn.append(icon('wand'));
    btn.addEventListener('click', () => openComic(index).catch(showError));
    btn.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openComic(index).catch(showError);
    });
    host.append(btn);
}

function buildStrip(record, index) {
    const strip = el('div', 'cf-strip');
    strip.tabIndex = 0;
    strip.setAttribute('role', 'button');
    strip.title = '打开漫画工作台';
    const done = record.panels.filter(panel => panel?.image).length;
    const running = runtime.job?.running && runtime.job.recordId === record.id;

    const cover = el('div', 'cf-strip-cover');
    const first = record.panels.find(panel => panel?.image);
    if (first) {
        const img = el('img');
        img.src = first.image;
        img.alt = '漫画封面';
        img.loading = 'lazy';
        cover.append(img);
    } else {
        cover.classList.add('empty');
    }

    const body = el('div', 'cf-strip-body');
    body.append(el('strong', 'cf-strip-title', record.title || '未命名的一页'));
    body.append(el('span', 'cf-strip-meta', running
        ? `生成中 ${done}/${record.panels.length}`
        : `${done}/${record.panels.length} 格已出图`));

    strip.append(cover, body, el('span', 'cf-strip-cta', '打开工作台'));
    const open = () => openComic(index).catch(showError);
    strip.addEventListener('click', open);
    strip.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        open();
    });
    return strip;
}

function validateDialogBound() {
    if (!runtime?.dialog || !runtime.bound) return;
    const message = ctx().chat?.[runtime.bound.index];
    if (!message || message.mes !== runtime.bound.text || Number(message.swipe_id ?? 0) !== runtime.bound.swipe) {
        if (runtime.job?.running) {
            runtime.job.cancelled = true;
            try { runtime.job.controller.abort(); } catch { /* 忽略 */ }
        }
        closeDialog();
    }
}

function decorateMessages() {
    if (!runtime || runtime.destroyed) return;
    validateDialogBound();
    const c = ctx();
    if (!c?.chat?.length) return;
    const root = document.querySelector('#chat');
    if (!root) return;
    for (const node of root.querySelectorAll('.mes[mesid]')) {
        const index = Number(node.getAttribute('mesid'));
        const message = c.chat[index];
        if (!Number.isInteger(index) || !message || message.is_user || message.is_system) continue;
        ensureMessageButton(node, index);
        const record = findRecord(message);
        const old = node.querySelector('.cf-strip');
        if (!record || !Array.isArray(record.panels) || !record.panels.length) {
            old?.remove();
            continue;
        }
        const done = record.panels.filter(panel => panel?.image).length;
        const running = runtime.job?.running && runtime.job.recordId === record.id;
        const key = `${record.id}:${done}:${record.panels.length}:${running ? 'run' : 'idle'}:${record.updatedAt ?? 0}`;
        if (old?.dataset.key === key) continue;
        old?.remove();
        const strip = buildStrip(record, index);
        strip.dataset.key = key;
        (node.querySelector('.mes_block') || node).append(strip);
    }
}

// ---------------------------------------------------------------- 对话与流程

function createDraft(bound) {
    const s = settings();
    return {
        id: newId(),
        chatId: bound.chatId,
        messageIndex: bound.index,
        sendDate: bound.sendDate ?? '',
        original: bound.text,
        swipe: bound.swipe,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        title: '',
        source: cleanSource(resolveText(bound.text)).slice(0, s.maxSource),
        style: s.style,
        layout: s.layout,
        cast: [],
        panels: [],
        status: 'draft',
    };
}

function normalizeRecord(record) {
    if (!record || typeof record !== 'object') return record;
    record.panels = (Array.isArray(record.panels) ? record.panels : []).slice(0, 8).map(panel => ({
        shot: typeof panel?.shot === 'string' ? panel.shot : '',
        desc: typeof panel?.desc === 'string' ? panel.desc : '',
        tags: typeof panel?.tags === 'string' ? panel.tags : '',
        cast: Array.isArray(panel?.cast) ? panel.cast.filter(name => typeof name === 'string') : undefined,
        caption: typeof panel?.caption === 'string' ? panel.caption : '',
        sfx: typeof panel?.sfx === 'string' ? panel.sfx : '',
        dialogue: Array.isArray(panel?.dialogue) ? panel.dialogue.filter(line => typeof line?.text === 'string') : [],
        seed: Number.isFinite(panel?.seed) ? panel.seed : null,
        image: typeof panel?.image === 'string' ? panel.image : '',
        status: panel?.image ? 'done' : (panel?.status === 'error' ? 'error' : 'idle'),
        error: typeof panel?.error === 'string' ? panel.error : '',
        updatedAt: panel?.updatedAt ?? 0,
    }));
    record.cast = Array.isArray(record.cast) ? record.cast.filter(person => typeof person?.name === 'string') : [];
    record.layout = LAYOUTS[record.layout] ? record.layout : 'auto';
    return record;
}

async function openComic(index) {
    const c = ctx();
    const message = c.chat?.[index];
    if (!message || message.is_user || message.is_system) throw new Error('请选择一条角色回复。');
    const stored = findRecord(message);
    if (runtime.job?.running && runtime.record?.id !== stored?.id) {
        throw new Error('上一张漫画还在生成。请先打开那条消息的漫画点「停止」，或等它生成完。');
    }
    closeDialog();
    const bound = { index, message, chatId: c.chatId, text: message.mes, swipe: Number(message.swipe_id ?? 0), sendDate: message.send_date ?? '' };
    const record = stored ? normalizeRecord(stored) : createDraft(bound);
    runtime.bound = bound;
    runtime.record = record;
    runtime.selected = 0;
    runtime.dialog = buildDialog(record);
    document.body.append(runtime.dialog);
    runtime.nodes.add(runtime.dialog);
    runtime.dialog.showModal();
    renderDialog();
    if (record.panels.length) decorateMessages();
}

function closeDialog() {
    if (!runtime?.dialog) return;
    const dialog = runtime.dialog;
    runtime.dialog = null;
    dialog.close();
    dialog.remove();
}

function dialogShell() {
    const dialog = el('dialog', 'cf-dialog');
    dialog.setAttribute('aria-label', '漫格 · 对话漫画工作台');
    const shell = el('div', 'cf-shell');

    const head = el('header', 'cf-head');
    const brand = el('div', 'cf-brand');
    const seal = el('span', 'cf-seal', '漫');
    const brandText = el('div', 'cf-brand-text');
    brandText.append(el('strong', '', '漫格'), el('span', '', 'MANGA DESK'));
    brand.append(seal, brandText);

    const project = el('div', 'cf-project');
    const title = el('h2', 'cf-title', '新的一页');
    const metaLine = el('p', 'cf-meta', '');
    project.append(title, metaLine);

    const actions = el('div', 'cf-head-actions');
    const exportBtn = button('导出 PNG', () => exportPng().catch(showError), 'cf-primary', 'download');
    actions.append(
        button('重新改编', () => replan().catch(showError), 'cf-ghost', 'refresh'),
        button('复制分镜', () => copyStoryboard().catch(showError), 'cf-ghost', 'copy'),
        exportBtn,
        (() => {
            const close = button('', () => dialog.close(), 'cf-icon-btn', 'close');
            close.title = '关闭（后台生成会继续）';
            close.setAttribute('aria-label', '关闭');
            return close;
        })(),
    );
    head.append(brand, project, actions);

    const progress = el('div', 'cf-progress');
    progress.hidden = true;
    progress.append(el('div', 'cf-bar'), el('span', 'cf-progress-text'));

    const body = el('div', 'cf-body');
    const setup = el('section', 'cf-setup');
    const stage = el('section', 'cf-stage');
    const stageBar = el('div', 'cf-stage-bar');
    stageBar.hidden = true;
    const canvas = el('div', 'cf-canvas');
    stage.append(stageBar, canvas);
    const side = el('aside', 'cf-side');
    side.hidden = true;
    side.setAttribute('aria-label', '单格设置');
    body.append(setup, stage, side);

    const foot = el('footer', 'cf-foot');
    foot.append(
        el('span', 'cf-foot-note', `v${VERSION} · 分镜用当前模型，画面走 ComfyUI；对白由插件排字`),
        el('span', 'cf-foot-keys', '← → 切换分镜 · Esc 关闭'),
    );
    shell.append(head, progress, body, foot);
    dialog.append(shell);

    dialog._refs = {
        title,
        metaLine,
        setup,
        stage,
        stageBar,
        canvas,
        side,
        progress,
        bar: progress.querySelector('.cf-bar'),
        barText: progress.querySelector('.cf-progress-text'),
        exportBtn,
    };
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('keydown', event => {
        const panels = runtime?.record?.panels ?? [];
        if (!panels.length || event.target.closest?.('textarea, input, select')) return;
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const step = event.key === 'ArrowRight' ? 1 : -1;
        selectPanel((runtime.selected + step + panels.length) % panels.length);
    });
    dialog.addEventListener('close', () => {
        if (!runtime) return;
        // 关闭时让进行中的规划结果失效，但不打断已经在跑的出图队列。
        if (runtime.planning) runtime.planToken++;
        if (runtime.dialog === dialog) runtime.dialog = null;
        dialog.remove();
    });
    return dialog;
}

function buildDialog(record) {
    const dialog = dialogShell();
    const s = settings();
    const setup = dialog._refs.setup;

    // 空状态 / 封面
    const hero = el('div', 'cf-hero');
    const art = el('div', 'cf-hero-art');
    art.innerHTML = '<span class="cf-hero-frame f1"></span><span class="cf-hero-frame f2"></span><span class="cf-hero-sun"></span><span class="cf-hero-ink">漫</span><span class="cf-hero-dots"></span>';
    const heroCopy = el('div', 'cf-hero-copy');
    heroCopy.append(
        el('span', 'cf-kicker', 'NEW PAGE'),
        el('h3', 'cf-hero-title', '把这一段，画成漫画。'),
        el('p', 'cf-hero-lead', '分镜交给当前模型，画面交给 ComfyUI，对白由插件排字。'),
    );
    const steps = el('ol', 'cf-steps');
    for (const [num, text] of [['01', '选正文'], ['02', '规划分镜'], ['03', '逐格出图']]) {
        const item = el('li');
        item.append(el('b', '', num), el('span', '', text));
        steps.append(item);
    }
    heroCopy.append(steps);
    hero.append(art, heroCopy);

    const form = el('div', 'cf-form');
    const sourceField = el('label', 'cf-field');
    sourceField.append(el('span', 'cf-field-label', '待改编正文（可删掉状态栏、变量更新等不想画的部分）'));
    const source = el('textarea', 'text_pole cf-source');
    source.rows = 6;
    source.value = record.source || cleanSource(resolveText(record.original)).slice(0, s.maxSource);
    sourceField.append(source);

    const controls = el('div', 'cf-controls');
    const countLabel = el('label', 'cf-field cf-field-inline');
    countLabel.append(el('span', 'cf-field-label', '格数'));
    const count = el('select', 'text_pole');
    for (const value of PANEL_COUNTS) {
        const option = el('option', '', `${value} 格`);
        option.value = String(value);
        count.append(option);
    }
    count.value = String(s.panelCount);
    countLabel.append(count);

    const layoutLabel = el('label', 'cf-field cf-field-inline');
    layoutLabel.append(el('span', 'cf-field-label', '版式'));
    const layout = el('select', 'text_pole');
    for (const [value, label] of Object.entries(LAYOUTS)) {
        const option = el('option', '', label);
        option.value = value;
        layout.append(option);
    }
    layout.value = record.layout || s.layout;
    layoutLabel.append(layout);

    const styleLabel = el('label', 'cf-field cf-field-inline cf-grow');
    styleLabel.append(el('span', 'cf-field-label', '本次画风'));
    const style = el('input', 'text_pole');
    style.value = record.style || s.style;
    styleLabel.append(style);
    controls.append(countLabel, layoutLabel, styleLabel);

    const hint = el('p', 'cf-hint', '会调用当前酒馆模型一次，产生额外用量；出图按 ComfyUI 的耗时另算。');
    const start = button('开始改编', () => planStoryboard().catch(showError), 'cf-primary cf-wide', 'wand');
    const actionRow = el('div', 'cf-actions');
    actionRow.append(start, hint);
    form.append(sourceField, controls, actionRow);
    setup.append(hero, form);
    setup.hidden = record.panels.length > 0;

    // 舞台工具条
    const bar = dialog._refs.stageBar;
    const countLabelEl = el('span', 'cf-count');
    const layoutWrap = el('label', 'cf-bar-field');
    const layoutSelect = el('select', 'text_pole cf-layout-select');
    for (const [value, label] of Object.entries(LAYOUTS)) {
        const option = el('option', '', label);
        option.value = value;
        layoutSelect.append(option);
    }
    layoutSelect.value = record.layout || 'auto';
    layoutSelect.addEventListener('change', async () => {
        runtime.record.layout = layoutSelect.value;
        try { await persistRecord(runtime.record); } catch { /* 后台保存失败不打断预览 */ }
        renderDialog();
        decorateMessages();
    });
    layoutWrap.append(el('span', 'cf-bar-label', '版式'), layoutSelect);
    const generate = button('生成未完成', () => {
        const panels = runtime.record.panels;
        const pending = panels.map((panel, i) => panel.image ? -1 : i).filter(i => i >= 0);
        const targets = pending.length ? pending : panels.map((_, i) => i);
        generateRange(targets, { freshSeed: pending.length === 0 }).catch(showError);
    }, 'cf-primary', 'play');
    const stop = button('停止', () => stopGeneration(), 'cf-danger', 'stop');
    stop.hidden = true;
    const sideJump = button('', () => {
        dialog._refs.side.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 'cf-ghost cf-icon-btn cf-mobile-only', 'sliders');
    sideJump.title = '本格设置';
    sideJump.setAttribute('aria-label', '本格设置');
    bar.append(countLabelEl, layoutWrap, el('span', 'cf-bar-spacer'), sideJump, generate, stop);

    Object.assign(dialog._refs, { source, count, layout, style, start, countLabelEl, layoutSelect, generate, stop });
    return dialog;
}

function renderDialog() {
    const dialog = runtime?.dialog;
    const record = runtime?.record;
    if (!dialog || !record) return;
    const refs = dialog._refs;
    const panels = record.panels;
    const done = panels.filter(panel => panel?.image).length;
    const hasPanels = panels.length > 0;

    refs.title.textContent = record.title || (hasPanels ? '未命名的一页' : '新的一页');
    refs.metaLine.textContent = hasPanels
        ? `第 ${record.messageIndex + 1} 楼 · ${done}/${panels.length} 格 · ${LAYOUTS[record.layout] || '自动'}`
        : `第 ${record.messageIndex + 1} 楼 · 准备改编`;
    dialog.querySelector('.cf-body').classList.toggle('cf-has-panels', hasPanels);
    dialog.classList.toggle('cf-is-draft', !hasPanels);
    refs.setup.hidden = hasPanels;
    refs.stage.hidden = !hasPanels;
    refs.stageBar.hidden = !hasPanels;
    refs.side.hidden = !hasPanels;
    refs.exportBtn.disabled = !hasPanels || !panels.some(panel => panel?.image);
    refs.countLabelEl.textContent = hasPanels ? `${done} / ${panels.length} 格` : '';
    refs.layoutSelect.value = record.layout || 'auto';
    refs.layoutSelect.disabled = !hasPanels || Boolean(runtime.job?.running);
    refs.generate.disabled = !hasPanels || Boolean(runtime.job?.running);
    const generateLabel = refs.generate.querySelector('.cf-btn-label');
    if (generateLabel) generateLabel.textContent = hasPanels && done === panels.length ? '全部重画' : '生成未完成';
    refs.stop.hidden = !runtime.job?.running;
    refs.stop.disabled = Boolean(runtime.job?.cancelled);

    if (!hasPanels) {
        refs.canvas.replaceChildren();
        refs.side.replaceChildren();
        dialog._refs.side.dataset.key = '';
        runtime.selected = 0;
        updateProgress();
        return;
    }
    if (!Number.isInteger(runtime.selected) || runtime.selected >= panels.length) runtime.selected = 0;
    renderSheet(refs.canvas, record, {
        selected: runtime.selected,
        onSelect: selectPanel,
        onRepaint: (index, freshSeed) => generateRange([index], { freshSeed }).catch(showError),
        onInspect: focusPanel,
    });
    renderSide();
    updateProgress();
}

function selectPanel(index) {
    const record = runtime?.record;
    const dialog = runtime?.dialog;
    if (!record || !dialog || !record.panels[index]) return;
    runtime.selected = index;
    for (const node of dialog._refs.canvas.querySelectorAll('.cf-panel')) {
        node.classList.toggle('is-selected', Number(node.dataset.index) === index);
    }
    dialog._refs.side.scrollTop = 0;
    renderSide(true);
}

function focusPanel(index) {
    selectPanel(index);
    requestAnimationFrame(() => runtime?.dialog?._refs.side.querySelector('.cf-tags')?.focus());
}

const SIDE_STATUS = {
    done: ['已出图', 'ok'],
    generating: ['出图中', 'busy'],
    queued: ['排队中', 'busy'],
    error: ['失败', 'bad'],
    idle: ['待出图', 'idle'],
};

function updateSideStatus() {
    const side = runtime?.dialog?._refs.side;
    const panel = runtime?.record?.panels[runtime.selected];
    if (!side || !panel) return;
    const status = panel.status || (panel.image ? 'done' : 'idle');
    const [text, tone] = SIDE_STATUS[status] ?? SIDE_STATUS.idle;
    const pill = side.querySelector('[data-side-status]');
    if (pill) {
        pill.textContent = text;
        pill.dataset.tone = tone;
    }
    const primary = side.querySelector('[data-side-primary]');
    if (primary) {
        const label = primary.querySelector('.cf-btn-label');
        if (label) label.textContent = panel.image ? '重画本格' : '生成本格';
        primary.disabled = status === 'generating' || Boolean(runtime.job?.running);
    }
    const error = side.querySelector('.cf-side-error');
    if (error) {
        error.hidden = !panel.error;
        error.textContent = panel.error || '';
    }
}

function renderSide(force = false) {
    const record = runtime?.record;
    const dialog = runtime?.dialog;
    if (!record || !dialog || !record.panels.length) return;
    const side = dialog._refs.side;
    const index = runtime.selected;
    const panel = record.panels[index];
    if (!panel) return;
    const key = `${record.id}:${index}`;
    if (!force && side.dataset.key === key) {
        updateSideStatus();
        return;
    }
    side.dataset.key = key;

    const inner = el('div', 'cf-side-inner');
    const head = el('div', 'cf-side-head');
    const kickerRow = el('div', 'cf-side-kicker');
    const pill = el('span', 'cf-pill');
    pill.dataset.sideStatus = '';
    kickerRow.append(el('span', 'cf-kicker', `PANEL ${String(index + 1).padStart(2, '0')}`), pill);
    head.append(kickerRow, el('h3', 'cf-side-title', panel.shot || '未标注景别'));
    const desc = el('p', 'cf-side-desc', panel.desc || '（模型没有留下画面说明）');
    head.append(desc);

    if (panel.dialogue?.length) {
        const block = el('div', 'cf-side-block');
        block.append(el('span', 'cf-side-label', '对白'));
        const list = el('ul', 'cf-dialogue');
        for (const line of panel.dialogue) {
            const item = el('li');
            item.append(el('span', 'cf-anchor-tag', line.anchor || '·'));
            item.append(el('strong', '', line.speaker || '旁白'));
            item.append(el('span', 'cf-line-text', line.text));
            list.append(item);
        }
        block.append(list);
        inner.append(block);
    }

    const metaTags = el('div', 'cf-side-tags');
    if (panel.caption) metaTags.append(el('span', 'cf-tag', `旁白 · ${panel.caption}`));
    if (panel.sfx) metaTags.append(el('span', 'cf-tag', `拟声 · ${panel.sfx}`));
    if (metaTags.children.length) head.append(metaTags);
    inner.append(head);

    const tagsField = el('label', 'cf-field cf-side-field');
    tagsField.append(el('span', 'cf-field-label', '英文画面标签'));
    const tags = el('textarea', 'text_pole cf-tags');
    tags.rows = 4;
    tags.spellcheck = false;
    tags.value = panel.tags || '';
    tagsField.append(tags);

    const seedField = el('label', 'cf-field cf-side-field');
    seedField.append(el('span', 'cf-field-label', '种子'));
    const seedRow = el('div', 'cf-seed-row');
    const seedInput = el('input', 'text_pole cf-seed-input');
    seedInput.type = 'number';
    seedInput.min = '0';
    seedInput.value = String(panel.seed ?? 0);
    const dice = button('', () => {
        panel.seed = randomSeed();
        seedInput.value = String(panel.seed);
        toast('已换种子，点「重画本格」生效。', 'info');
    }, 'cf-icon-btn', 'dice');
    dice.title = '随机种子';
    dice.setAttribute('aria-label', '随机种子');
    seedRow.append(seedInput, dice);
    seedField.append(seedRow);

    const promptText = () => buildPanelPrompt({
        style: record.style || settings().style,
        quality: settings().quality,
        cast: record.cast,
        panel,
    });
    const details = el('details', 'cf-side-detail');
    details.append(el('summary', '', '送图提示词'));
    const pre = el('pre', 'cf-prompt cf-prompt-text', promptText());
    details.append(pre);

    tags.addEventListener('input', () => {
        panel.tags = tags.value;
        pre.textContent = promptText();
    });
    seedInput.addEventListener('change', () => {
        const value = Number(seedInput.value);
        if (Number.isFinite(value) && value >= 0) panel.seed = Math.floor(value);
    });

    const actions = el('div', 'cf-side-actions');
    const primary = button(panel.image ? '重画本格' : '生成本格', async () => {
        try { await persistRecord(record); } catch { /* 保存失败仍可继续出图 */ }
        await generateRange([index], { freshSeed: false });
    }, 'cf-primary cf-wide', panel.image ? 'refresh' : 'play');
    primary.dataset.sidePrimary = '';
    const save = button('保存', async () => {
        try {
            await persistRecord(record);
            toast('本格设置已保存。', 'success');
            updateSideStatus();
        } catch (error) { showError(error); }
    }, 'cf-ghost', 'save');
    actions.append(primary, save);

    const errorNote = el('p', 'cf-side-error');
    errorNote.hidden = true;

    const note = el('p', 'cf-side-note', '改标签会写入本次分镜；点「保存」或「重画本格」后才会存进聊天。点骰子换种子再重画，可得到新构图。');
    inner.append(tagsField, seedField, details, actions, errorNote, note);
    side.replaceChildren(inner);
    updateSideStatus();
}


function updateProgress() {
    const dialog = runtime?.dialog;
    const record = runtime?.record;
    if (!dialog || !record) return;
    const refs = dialog._refs;
    const running = runtime.job?.running && runtime.job.recordId === record.id;
    const planning = runtime.planning;
    refs.progress.classList.toggle('is-planning', planning);
    refs.progress.hidden = !running && !planning;
    if (planning) {
        refs.progress.hidden = false;
        refs.barText.textContent = '正在读这一段，规划分镜…';
        refs.bar.style.width = '24%';
        return;
    }
    if (!running) {
        refs.bar.style.width = '0';
        return;
    }
    const total = record.panels.length || 1;
    const done = record.panels.filter(panel => panel?.image).length;
    const current = record.panels.findIndex(panel => panel.status === 'generating');
    const seconds = runtime.startedAt ? Math.round((Date.now() - runtime.startedAt) / 1000) : 0;
    refs.barText.textContent = current >= 0
        ? `第 ${current + 1} / ${total} 格 · ${seconds}s`
        : `已出图 ${done} / ${total}`;
    const progress = (done + (current >= 0 ? 0.4 : 0)) / total;
    refs.bar.style.width = `${Math.min(99, Math.round(progress * 100))}%`;
}

async function planStoryboard() {
    const record = runtime?.record;
    const dialog = runtime?.dialog;
    if (!record || !dialog) return;
    if (runtime.planning) return;
    const refs = dialog._refs;
    const source = cleanSource(refs.source.value).slice(0, settings().maxSource);
    if (!source) {
        toast('正文是空的，先留一点要画的文字。', 'warning');
        return;
    }
    const panelCount = Number(refs.count.value) || 4;
    record.source = source;
    record.style = refs.style.value.trim() || settings().style;
    record.layout = refs.layout.value;
    runtime.planning = true;
    const token = ++runtime.planToken;
    refs.start.disabled = true;
    updateProgress();
    renderDialog();
    try {
        let raw = await planWithModel({ record, source, panelCount, token });
        if (raw == null || !runtime || runtime.destroyed) return;
        let parsed;
        try {
            parsed = parseStoryboard(raw, { panelCount });
        } catch (error) {
            if (!settings().retryParse) throw error;
            raw = await planWithModel({ record, source, panelCount, token, repair: raw });
            if (raw == null || !runtime || runtime.destroyed) return;
            parsed = parseStoryboard(raw, { panelCount });
        }
        record.title = parsed.title;
        record.cast = parsed.cast;
        record.panels = parsed.panels.map(panel => ({
            ...panel,
            seed: randomSeed(),
            image: '',
            status: 'idle',
            error: '',
            updatedAt: Date.now(),
        }));
        record.status = 'ready';
        runtime.selected = 0;
        if (runtime.dialog) runtime.dialog._refs.side.dataset.key = '';
        await persistRecord(record);
        if (!runtime || runtime.destroyed) return;
        toast(`分镜完成：${record.panels.length} 格。`, 'success');
        runtime.planning = false;
        renderDialog();
        decorateMessages();
        if (settings().autoGenerate) {
            try {
                await generateRange(record.panels.map((_, i) => i));
            } catch (error) {
                showError(error);
            }
        }
    } catch (error) {
        record.status = 'draft';
        showError(error);
    } finally {
        if (runtime) {
            runtime.planning = false;
            const current = runtime.dialog?._refs;
            if (current) current.start.disabled = false;
            updateProgress();
        }
    }
}

async function planWithModel({ record, source, panelCount, token, repair = '' }) {
    const c = ctx();
    const s = settings();
    const card = c.characters?.[c.characterId];
    const previous = s.includeContext
        ? (c.chat ?? []).slice(Math.max(0, record.messageIndex - 2), record.messageIndex)
            .filter(message => !message.is_system)
            .map(message => cleanSource(resolveText(message.mes)))
            .filter(Boolean)
        : [];
    const payload = storyboardPayload({
        source,
        character: { name: card?.name || c.name2 || '', description: cleanSource(resolveText(card?.description || '')).slice(0, 700) },
        persona: { name: c.name1 || '' },
        previous,
        panelCount,
        repair,
    });
    const system = `${storyboardSystem(panelCount)}${repair ? '\n上一次输出不是合法 JSON。这次只输出一个 JSON 对象，不要任何其他文字。' : ''}`;

    let raw;
    if (typeof c.generateRaw === 'function') {
        raw = await c.generateRaw({
            systemPrompt: system,
            prompt: JSON.stringify(payload),
            responseLength: 3200,
            trimNames: false,
            quietToLoud: false,
        });
    } else {
        raw = await c.generateQuietPrompt({
            quietPrompt: `${system}\n\n${JSON.stringify(payload)}`,
            quietName: '漫格',
            responseLength: 3200,
        });
    }
    if (runtime?.planToken !== token) return null;
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('模型没有返回分镜内容。请检查当前模型的输出上限，或换一个能稳定输出 JSON 的模型。');
    return raw;
}

function stopGeneration() {
    const job = runtime?.job;
    if (!job?.running) return;
    job.cancelled = true;
    try { job.controller.abort(); } catch { /* 忽略 */ }
    toast('已请求停止，正在收尾。', 'info');
    const stop = runtime.dialog?._refs?.stop;
    if (stop) stop.disabled = true;
}

function startTimer() {
    stopTimer();
    runtime.startedAt = Date.now();
    runtime.timer = setInterval(() => {
        const canvas = runtime?.dialog?.querySelector('.cf-canvas');
        if (canvas) tickElapsed(canvas, Math.round((Date.now() - runtime.startedAt) / 1000));
        updateProgress();
    }, 1000);
}

function stopTimer() {
    if (runtime?.timer) clearInterval(runtime.timer);
    if (runtime) runtime.timer = null;
}

async function generateRange(indexes, { freshSeed = false } = {}) {
    if (!runtime || runtime.destroyed) return;
    const record = runtime?.record;
    if (!record?.panels.length) return;
    if (runtime.job?.running) {
        toast('这一批还没生成完，等它结束再试。', 'warning');
        return;
    }
    const s = settings();
    if (!s.workflow) {
        toast('还没有导入 ComfyUI 工作流。请到扩展设置里导入 API 格式 JSON。', 'warning');
        return;
    }
    const errors = validateBindings(s.workflow, s.bindings);
    if (errors.length) {
        toast(`工作流绑定不完整：${errors[0]}`, 'warning');
        return;
    }
    const targets = indexes.filter(index => record.panels[index]);
    if (!targets.length) return;
    const job = runtime.job = {
        running: true,
        cancelled: false,
        controller: new AbortController(),
        recordId: record.id,
    };
    startTimer();
    for (const index of targets) {
        if (job.cancelled) break;
        if (ctx().chatId !== record.chatId) {
            job.cancelled = true;
            break;
        }
        const panel = record.panels[index];
        // 用户主动「重画」时换种子，否则同种子会得到同一张图。
        if (freshSeed && panel.image) panel.seed = randomSeed();
        panel.status = 'generating';
        panel.error = '';
        renderLive();
        decorateMessages();
        try {
            const cell = layoutCells(record.panels.length, record.layout)[index];
            const size = panelSize(panelAspect(cell), s.baseSize);
            const positive = buildPanelPrompt({
                style: record.style || s.style,
                quality: s.quality,
                cast: record.cast,
                panel,
            });
            const negative = buildNegative(s.negative);
            const seed = Number.isFinite(panel.seed) && panel.seed > 0 ? panel.seed : randomSeed();
            const name = `cf-${Date.now()}-${index + 1}-${seed}`;
            const result = await generatePanel(ctx(), {
                url: s.comfyUrl,
                workflow: s.workflow,
                bindings: s.bindings,
                positive,
                negative,
                seed,
                width: size.width,
                height: size.height,
                name,
                signal: job.controller.signal,
            });
            panel.image = result.path;
            panel.seed = seed;
            panel.width = result.width;
            panel.height = result.height;
            panel.status = 'done';
            panel.error = '';
            panel.updatedAt = Date.now();
            await persistRecord(record).catch(() => {});
        } catch (error) {
            if (job.cancelled || error?.name === 'AbortError') {
                panel.status = panel.image ? 'done' : 'idle';
                panel.error = '';
                break;
            }
            panel.status = 'error';
            panel.error = messageOf(error);
            panel.updatedAt = Date.now();
            await persistRecord(record).catch(() => {});
            renderLive();
            break;
        }
        renderLive();
        decorateMessages();
    }
    job.running = false;
    stopTimer();
    renderDialog();
    decorateMessages();
}

function renderLive() {
    const dialog = runtime?.dialog;
    if (!dialog || !runtime.record) return;
    const canvas = dialog.querySelector('.cf-canvas');
    if (!canvas) return;
    renderSheet(canvas, runtime.record, {
        selected: runtime.selected,
        onSelect: selectPanel,
        onRepaint: (index, freshSeed) => generateRange([index], { freshSeed }).catch(showError),
        onInspect: focusPanel,
    });
    updateProgress();
    updateSideStatus();
    const refs = dialog._refs;
    if (refs) {
        refs.stop.hidden = !runtime.job?.running;
        refs.stop.disabled = Boolean(runtime.job?.cancelled);
        refs.generate.disabled = Boolean(runtime.job?.running);
        refs.layoutSelect.disabled = Boolean(runtime.job?.running);
    }
}

async function replan() {
    const record = runtime?.record;
    if (!record) return;
    if (runtime.planning) {
        toast('正在改编分镜，等这一次结束再重来。', 'warning');
        return;
    }
    if (runtime.job?.running) {
        toast('正在出图，先停止再重新改编。', 'warning');
        return;
    }
    if (record.panels.length && !globalThis.confirm?.('重新改编会替换当前分镜，已生成的图片仍保留在酒馆图片目录。继续？')) return;
    record.panels = [];
    record.cast = [];
    record.title = '';
    try { await persistRecord(record); } catch { /* 新记录可能还没写过 */ }
    renderDialog();
    decorateMessages();
}

// ---------------------------------------------------------------- 导出与复制

async function exportPng() {
    const record = runtime?.record;
    if (!record?.panels.some(panel => panel.image)) {
        toast('还没有图片可以导出。', 'warning');
        return;
    }
    const dialog = runtime.dialog;
    const btn = dialog ? [...dialog.querySelectorAll('.cf-head-actions .cf-btn')].find(node => node.textContent.trim() === '导出 PNG') : null;
    if (btn) btn.disabled = true;
    try {
        const blob = await composePng(record);
        downloadBlob(blob, `漫格-${safeName(record.title)}-${stamp()}.png`);
        toast('已导出整页 PNG。', 'success');
    } finally {
        if (btn) btn.disabled = !runtime?.record?.panels.some(panel => panel?.image);
    }
}

async function copyStoryboard() {
    const record = runtime?.record;
    if (!record?.panels.length) return;
    const data = {
        title: record.title,
        style: record.style,
        cast: record.cast,
        panels: record.panels.map(({ image, status, error, updatedAt, width, height, ...panel }) => panel),
    };
    const text = JSON.stringify(data, null, 2);
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        const area = el('textarea');
        area.value = text;
        document.body.append(area);
        area.select();
        document.execCommand('copy');
        area.remove();
    }
    toast('分镜 JSON 已复制。', 'success');
}

// ---------------------------------------------------------------- 启动

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onEnable, { once: true });
    else onEnable();
}
