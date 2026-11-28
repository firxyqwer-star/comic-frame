// ComfyUI 工作流：导入 API 格式 JSON、自动找节点、填提示词、出图、存图。
// 出图走酒馆后端的 /api/sd/comfy/* 代理，浏览器不需要直连 ComfyUI，也不会碰到 CORS。

export const DEFAULT_WORKFLOW = {
    3: {
        class_type: 'KSampler',
        inputs: {
            seed: 0, steps: 28, cfg: 6, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1,
            model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0],
        },
    },
    4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' } },
    5: { class_type: 'EmptyLatentImage', inputs: { width: 832, height: 1216, batch_size: 1 } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['4', 1] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['4', 1] } },
    8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    9: { class_type: 'SaveImage', inputs: { filename_prefix: 'comic-frame', images: ['8', 0] } },
};

const clone = value => JSON.parse(JSON.stringify(value));
const IMAGE_FORMATS = ['png', 'jpg', 'jpeg', 'webp'];

export function normalizeComfyUrl(value) {
    try {
        const url = new URL(String(value ?? '').trim());
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
        return url.href.replace(/\/+$/u, '');
    } catch {
        throw new Error('请填写 ComfyUI 的 HTTP 或 HTTPS 服务地址，例如 http://127.0.0.1:8188，不要带账号、密码或参数。');
    }
}

/** 解析用户粘贴/导入的工作流。接受节点图，也接受 {prompt: 节点图} 的包装。 */
export function parseWorkflow(raw) {
    let value = raw;
    if (typeof raw === 'string') {
        const text = raw.trim();
        if (!text) throw new Error('工作流 JSON 是空的。');
        try { value = JSON.parse(text); } catch { throw new Error('工作流不是合法 JSON。请在 ComfyUI 用「导出 (API)」拿到 API 格式文件。'); }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('工作流必须是 ComfyUI API 格式的节点对象。');
    if (value.prompt && typeof value.prompt === 'object' && !value.class_type) value = value.prompt;
    if (value.nodes && Array.isArray(value.nodes)) throw new Error('这是 ComfyUI 编辑器格式（nodes/links），请改用「导出 (API)」的 JSON。');
    const entries = Object.entries(value);
    if (!entries.length) throw new Error('工作流里没有任何节点。');
    for (const [id, node] of entries) {
        if (!node || typeof node !== 'object' || typeof node.class_type !== 'string' || !node.class_type) throw new Error(`节点 ${id} 缺少 class_type，可能不是 API 格式。`);
        if (!node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) throw new Error(`节点 ${id} 缺少 inputs。`);
    }
    return clone(value);
}

const linkId = (workflow, value) => {
    if (!Array.isArray(value) || value.length < 2) return '';
    const id = String(value[0]);
    return workflow[id] ? id : '';
};

function textKeyOf(node) {
    if (!node?.inputs) return '';
    for (const key of ['text', 'text_g', 'text_l', 'prompt']) {
        if (typeof node.inputs[key] === 'string') return key;
    }
    return '';
}

function followTextNode(workflow, id, depth = 0) {
    const node = workflow[id];
    if (!node || depth > 5) return '';
    if (textKeyOf(node)) return id;
    for (const key of ['conditioning', 'conditioning_1', 'conditioning_2', 'positive', 'negative', 'text', 'clip']) {
        const next = linkId(workflow, node.inputs?.[key]);
        if (!next) continue;
        const found = followTextNode(workflow, next, depth + 1);
        if (found) return found;
    }
    return '';
}

function firstTextNode(workflow, startAt) {
    const entries = Object.entries(workflow);
    for (let i = startAt; i < entries.length; i++) {
        const [id, node] = entries[i];
        if (/CLIPTextEncode|TextEncode|TextEncodeQwen|CLIPText/i.test(node.class_type) && textKeyOf(node)) return id;
    }
    return '';
}

/**
 * 从节点图里自动找出生图需要的绑定。
 * 找不到的项目留空，由用户在设置里手动指定节点 ID。
 */
export function autoBind(workflow) {
    const nodes = Object.entries(workflow);
    const samplerEntry = nodes.find(([, node]) => /KSampler|SamplerCustom/i.test(node.class_type) && (node.inputs?.positive || node.inputs?.negative));
    const samplerId = samplerEntry?.[0] ?? '';
    const sampler = samplerEntry?.[1];

    let positive = sampler ? followTextNode(workflow, linkId(workflow, sampler.inputs?.positive)) : '';
    let negative = sampler ? followTextNode(workflow, linkId(workflow, sampler.inputs?.negative)) : '';
    if (!positive) positive = firstTextNode(workflow, 0);
    if (!negative) negative = firstTextNode(workflow, Object.keys(workflow).indexOf(positive) + 1);
    if (negative && negative === positive) negative = '';

    let seedNode = '';
    if (sampler) {
        if ('seed' in (sampler.inputs ?? {}) || 'noise_seed' in (sampler.inputs ?? {})) seedNode = samplerId;
        else if (sampler.inputs?.noise) seedNode = linkId(workflow, sampler.inputs.noise);
    }
    if (!seedNode) seedNode = nodes.find(([, node]) => 'seed' in (node.inputs ?? {}) || 'noise_seed' in (node.inputs ?? {}))?.[0] ?? '';

    let sizeNode = sampler ? linkId(workflow, sampler.inputs?.latent_image) : '';
    if (!sizeNode) sizeNode = nodes.find(([, node]) => Number.isFinite(node.inputs?.width) && Number.isFinite(node.inputs?.height))?.[0] ?? '';

    const saveNode = nodes.find(([, node]) => /SaveImage/i.test(node.class_type))?.[0] ?? '';
    const checkpointNode = nodes.find(([, node]) => /CheckpointLoader/i.test(node.class_type) && typeof node.inputs?.ckpt_name === 'string')?.[0] ?? '';

    return {
        sampler: samplerId,
        positive,
        negative,
        seed: seedNode,
        size: sizeNode,
        save: saveNode,
        checkpoint: checkpointNode,
        checkpointName: checkpointNode ? workflow[checkpointNode].inputs.ckpt_name : '',
    };
}

/** 校验用户手填的节点 ID 是否真的能承接对应字段。 */
export function validateBindings(workflow, bindings) {
    const errors = [];
    const requireText = (key, label) => {
        const id = bindings[key];
        if (!id) return;
        if (!workflow[id]) errors.push(`${label}节点 ${id} 不存在。`);
        else if (!textKeyOf(workflow[id])) errors.push(`${label}节点 ${id}（${workflow[id].class_type}）没有可写的文本字段。`);
    };
    requireText('positive', '正向提示词');
    requireText('negative', '负向提示词');
    if (bindings.seed && !workflow[bindings.seed]) errors.push(`种子节点 ${bindings.seed} 不存在。`);
    if (bindings.size) {
        const node = workflow[bindings.size];
        if (!node) errors.push(`尺寸节点 ${bindings.size} 不存在。`);
        else if (!Number.isFinite(node.inputs?.width) || !Number.isFinite(node.inputs?.height)) errors.push(`尺寸节点 ${bindings.size} 没有 width / height 字段。`);
    }
    if (bindings.save && !workflow[bindings.save]) errors.push(`保存节点 ${bindings.save} 不存在。`);
    if (!bindings.positive) errors.push('还没指定接收正向提示词的节点。');
    return errors;
}

export function describeBindings(workflow, bindings) {
    const label = key => {
        const id = bindings[key];
        const node = workflow?.[id];
        return node ? `#${id} ${node.class_type}` : '未绑定';
    };
    return [
        { key: 'positive', name: '正向提示词', detail: label('positive') },
        { key: 'negative', name: '负向提示词', detail: label('negative') },
        { key: 'seed', name: '随机种子', detail: label('seed') },
        { key: 'size', name: '出图尺寸', detail: label('size') },
        { key: 'save', name: '保存图片', detail: label('save') },
    ];
}

function replacePlaceholders(value, values) {
    if (typeof value === 'string') {
        let text = value;
        for (const [key, replacement] of Object.entries(values)) {
            if (typeof replacement === 'string' || typeof replacement === 'number') text = text.split(`%${key}%`).join(String(replacement));
        }
        return text;
    }
    if (Array.isArray(value)) return value.map(item => replacePlaceholders(item, values));
    if (value && typeof value === 'object') {
        for (const key of Object.keys(value)) value[key] = replacePlaceholders(value[key], values);
    }
    return value;
}

function writeText(node, text) {
    const key = textKeyOf(node);
    if (!key) return false;
    if (key === 'text_g' || key === 'text_l') {
        if (typeof node.inputs.text_g === 'string') node.inputs.text_g = text;
        if (typeof node.inputs.text_l === 'string') node.inputs.text_l = text;
        return true;
    }
    node.inputs[key] = text;
    return true;
}

/** 生成真正提交给 ComfyUI 的节点图。 */
export function bindWorkflow(workflow, bindings, { positive = '', negative = '', seed = 0, width, height, prefix = 'comic-frame', checkpoint = '' } = {}) {
    const graph = clone(workflow);
    replacePlaceholders(graph, {
        prompt: positive, negative, seed, width, height, filename_prefix: prefix, prefix,
    });

    const positiveNode = bindings.positive ? graph[bindings.positive] : null;
    if (positiveNode) writeText(positiveNode, positive);

    const negativeNode = bindings.negative && bindings.negative !== bindings.positive ? graph[bindings.negative] : null;
    if (negativeNode && negative) writeText(negativeNode, negative);

    if (bindings.seed && graph[bindings.seed]) {
        const inputs = graph[bindings.seed].inputs;
        if ('seed' in inputs) inputs.seed = seed;
        if ('noise_seed' in inputs) inputs.noise_seed = seed;
    }

    if (bindings.size && graph[bindings.size]) {
        const inputs = graph[bindings.size].inputs;
        if (Number.isFinite(width) && Number.isFinite(height)) {
            if ('width' in inputs) inputs.width = width;
            if ('height' in inputs) inputs.height = height;
        }
    }

    if (bindings.save && graph[bindings.save]) {
        const inputs = graph[bindings.save].inputs;
        if ('filename_prefix' in inputs) inputs.filename_prefix = prefix;
    }

    if (checkpoint && bindings.checkpoint && graph[bindings.checkpoint]?.inputs?.ckpt_name !== undefined) {
        graph[bindings.checkpoint].inputs.ckpt_name = checkpoint;
    }

    return graph;
}

/** 按格子宽高比算出图尺寸，64 的倍数，长边不超过 1536。 */
export function panelSize(aspect, base = 768) {
    const safeBase = Math.max(512, Math.min(1024, Math.round(Number(base) || 768)));
    const ratio = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
    let width = ratio >= 1 ? safeBase * ratio : safeBase;
    let height = ratio >= 1 ? safeBase : safeBase / ratio;
    // 超出上限时整体缩小，保住宽高比，别把宽格裁成方块。
    const scale = Math.min(1, 1536 / Math.max(width, height));
    width *= scale;
    height *= scale;
    const snap = value => Math.max(256, Math.min(1536, Math.round(value / 64) * 64));
    return { width: snap(width), height: snap(height) };
}

export function randomSeed() {
    const bytes = new Uint32Array(1);
    (globalThis.crypto ?? { getRandomValues: arr => { arr[0] = Math.floor(Math.random() * 2 ** 31); return arr; } }).getRandomValues(bytes);
    return bytes[0] % 2147483647;
}

async function readError(response) {
    const text = await response.text().catch(() => '');
    const detail = text.replace(/\s+/g, ' ').trim().slice(0, 240);
    return detail ? `（HTTP ${response.status}）${detail}` : `（HTTP ${response.status}）`;
}

export async function testComfy(ctx, url, signal) {
    const response = await fetch('/api/sd/comfy/ping', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ url: normalizeComfyUrl(url) }),
        signal,
    }).catch(error => { throw new Error(`连接 ComfyUI 失败：${error?.message || '网络错误'}。请确认服务已启动、地址正确。`); });
    if (!response.ok) throw new Error(`ComfyUI 没有响应连接测试${await readError(response)}。请确认地址和端口。`);
    return true;
}

/**
 * 生成一格图片并保存到酒馆图片目录。
 * 返回 { path, seed, width, height }，失败时抛出可直接展示的错误。
 */
export async function generatePanel(ctx, { url, workflow, bindings, positive, negative, seed, width, height, name, signal }) {
    const graph = bindWorkflow(workflow, bindings, { positive, negative, seed, width, height, prefix: `comic-frame/${name}`, checkpoint: bindings.checkpointName });
    // 酒馆后端的 ComfyUI 代理接收的是 ComfyUI /prompt 的完整请求体字符串。
    const response = await fetch('/api/sd/comfy/generate', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ url: normalizeComfyUrl(url), prompt: JSON.stringify({ prompt: graph }) }),
        signal,
    }).catch(error => {
        if (error?.name === 'AbortError') throw error;
        throw new Error(`提交出图任务失败：${error?.message || '网络错误'}。请检查酒馆后端是否能访问 ComfyUI。`);
    });
    if (!response.ok) throw new Error(`ComfyUI 出图失败${await readError(response)}。请检查工作流节点、模型文件和显存。`);

    const image = await response.json().catch(() => null);
    if (!image || typeof image.data !== 'string' || !image.data || !IMAGE_FORMATS.includes(image.format)) {
        throw new Error('ComfyUI 没有返回有效图片。请确认工作流最后有 SaveImage 节点并且真的产出了图片。');
    }

    const saved = await fetch('/api/images/upload', {
        method: 'POST',
        headers: ctx.getRequestHeaders(),
        body: JSON.stringify({ image: image.data, format: image.format, ch_name: 'comic-frame', filename: name }),
    }).catch(error => { throw new Error(`图片已生成，但保存请求失败：${error?.message || '网络错误'}。`); });
    if (!saved.ok) throw new Error(`图片已生成，但保存失败${await readError(saved)}。请检查酒馆磁盘空间。`);

    const payload = await saved.json().catch(() => null);
    return { path: normalizeImagePath(payload?.path), seed, width, height };
}

export function normalizeImagePath(value) {
    const invalid = () => new Error('图片保存接口没有返回可用的本地路径。');
    if (typeof value !== 'string') throw invalid();
    const path = value.startsWith('user/images/') ? `/${value}` : value;
    if (!path.startsWith('/user/images/') || /[?#\\\u0000-\u001f]/u.test(path)) throw invalid();
    let parts;
    try { parts = path.split('/').map(part => decodeURIComponent(part)); } catch { throw invalid(); }
    if (!parts.at(-1) || parts.some(part => part === '.' || part === '..' || /[/\\\u0000-\u001f]/u.test(part))) throw invalid();
    return parts.map(part => encodeURIComponent(part)).join('/');
}
