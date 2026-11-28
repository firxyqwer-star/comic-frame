// 分镜：从一条酒馆回复生成可出图的结构化分镜。
// 这里不碰 DOM，也不发请求，方便在 Node 里直接测试。

export const DEFAULT_STYLE = 'masterpiece, best quality, very aesthetic, anime manga illustration, clean lineart, soft cel shading, cinematic composition, detailed background';
export const DEFAULT_NEGATIVE = 'text, speech bubble, dialogue, caption, watermark, signature, username, logo, lowres, worst quality, bad anatomy, bad hands, extra fingers, missing fingers, extra limbs, jpeg artifacts, blurry, 3d, photorealistic';
export const DEFAULT_QUALITY = 'absurdres, highres';

const ANSI_OR_MARKUP = [
    [/<br\s*\/?>/gi, '\n'],
    [/<\/?[a-z][^>]*>/gi, ''],
    [/^\s{0,3}#{1,6}\s+/gm, ''],
    [/\*\*(.+?)\*\*/g, '$1'],
    [/(^|\s)\*(?!\s)([^*\n]+)\*(?=\s|[，。！？、,.!?]|$)/g, '$1$2'],
    [/^\s*[-*•]\s+/gm, ''],
    [/\r/g, ''],
];

/** 清掉 HTML、Markdown 记号，保留正文与引号对白。 */
export function cleanSource(text) {
    let value = typeof text === 'string' ? text : '';
    for (const [pattern, replacement] of ANSI_OR_MARKUP) value = value.replace(pattern, replacement);
    return value.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function clip(text, max = 120) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** 正文保留换行，只截长度。 */
export function clipSource(text, max = 6000) {
    const value = String(text ?? '').trim();
    return value.length > max ? value.slice(0, max) : value;
}

export function storyboardSystem(panelCount = 4) {
    const count = Math.max(1, Math.min(8, Math.round(Number(panelCount) || 4)));
    return `你是漫画分镜师。把用户给出的酒馆正文改编成 ${count} 格连续漫画，只输出一个 JSON 对象，不要 Markdown、解释或思考过程。

JSON 结构：
{"title":"6-14 字标题","cast":[{"name":"人物名","tags":"英文外观标签"}],"panels":[{"shot":"景别","desc":"中文画面说明","cast":["人物名"],"tags":"英文画面标签","caption":"旁白或空字符串","sfx":"拟声词或空字符串","dialogue":[{"speaker":"人物名","text":"原文对白","anchor":"tl"}]}]}

规则：
1. 只画正文里已经发生的事，不续写、不解释、不写心理分析；正文没提的外貌不要编。
2. tags 用英文逗号标签，6～14 个，写机位（wide shot、close-up、from above）、人物动作与表情、场景、光线。不要写任何文字、气泡、水印。
3. cast[].tags 只写画面里不随剧情变化的外观：发色发型、瞳色、体型、常服主色，用 Danbooru 风格英文标签，例如 "1girl, long silver hair, blue eyes, black coat"。不要写性格与剧情。
4. 每格 cast 填这一格出场的人物名，名字必须出现在 cast 名册里；有人物时至少填一个，纯景才写空数组 []。
5. dialogue 必须逐字取自正文的引号对白，不改写、不补台词；speaker 用人物名。每格最多 2 句，每句不超过 40 字。没有对白就输出空数组。
6. anchor 是气泡位置：tl 左上、tr 右上、bl 左下、br 右下。按人物在画面里的站位选，避免挡住脸。
7. caption 只在画面讲不清时写必要旁白（≤24 字），不要复述对白；sfx 只在有拟声时填。
8. desc 写 40～80 字中文画面说明，供人核对，不会送进画图模型。
9. 分镜要连贯：相邻格景别要有变化，同一场景的服装、位置、道具保持一致。
10. 不要输出 JSON 之外的任何内容。`;
}

export function storyboardPayload({ source = '', character = {}, persona = {}, previous = [], panelCount = 4, repair = '' } = {}) {
    const payload = {
        source: clipSource(source, 6000),
        character: {
            name: clip(character?.name ?? '', 40),
            description: clip(character?.description ?? '', 700),
        },
        persona: { name: clip(persona?.name ?? '', 40) },
        previous: (Array.isArray(previous) ? previous : []).slice(-3).map(text => clip(text, 300)),
        panels: Math.max(1, Math.min(8, Math.round(Number(panelCount) || 4))),
    };
    if (repair) payload.repair = clip(repair, 1200);
    return payload;
}

function str(value, max) {
    return typeof value === 'string' ? clip(value, max) : '';
}

function matchObject(text, start) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const char = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') inString = true;
        else if (char === '{') depth++;
        else if (char === '}') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function extractJsonObject(raw) {
    let text = String(raw ?? '').trim();
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    // 模型可能在 JSON 前面写一段思考，里面也有花括号；优先从 title/cast/panels 开头试。
    const starts = [];
    const pattern = /\{\s*"(?:title|cast|panels)"/g;
    let match;
    while ((match = pattern.exec(text))) starts.push(match.index);
    if (!starts.length) starts.push(text.indexOf('{'));
    for (const start of starts.reverse()) {
        if (start < 0) continue;
        const end = matchObject(text, start);
        if (end < 0) continue;
        const body = text.slice(start, end + 1);
        const attempts = [body, body.replace(/,\s*([}\]])/g, '$1'), body.replace(/[“”]/g, '"')];
        for (const attempt of attempts) {
            try {
                const value = JSON.parse(attempt);
                if (value && typeof value === 'object' && !Array.isArray(value)) return value;
            } catch { /* 继续尝试下一种修复 */ }
        }
    }
    return null;
}

const simplifyName = text => stripGenderMarks(String(text ?? '')).replace(/[（(][^）)]*[）)]/g, '').trim();

/** 模型常把「黎雾（女）」写进 cast / speaker，这里统一回名册里的写法。 */
function canonicalName(value, castNames) {
    const raw = str(value, 40).trim();
    if (!raw) return '';
    if (castNames.includes(raw)) return raw;
    const simple = simplifyName(raw);
    if (!simple) return '';
    return castNames.find(name => simplifyName(name) === simple)
        || castNames.find(name => simple.length > 1 && (simple.includes(name) || name.includes(simple)))
        || '';
}

function normalizeDialogue(value, castNames) {
    const list = Array.isArray(value) ? value : [];
    const result = [];
    for (const item of list) {
        let text = String(typeof item === 'string' ? item : item?.text ?? '').trim().slice(0, 300);
        if (!text) continue;
        const rawSpeaker = str(item?.speaker, 40);
        const speaker = canonicalName(rawSpeaker, castNames) || rawSpeaker;
        // 模型偶尔把「黎雾：」也塞进 text，去掉重复的说话人前缀。
        for (const prefix of speaker ? [`${speaker}：`, `${speaker}:`, `${rawSpeaker}：`, `${rawSpeaker}:`] : []) {
            if (text.startsWith(prefix)) {
                text = text.slice(prefix.length).trim();
                break;
            }
        }
        if (!text) continue;
        const anchor = ['tl', 'tr', 'bl', 'br'].includes(item?.anchor) ? item.anchor : '';
        result.push({ speaker: speaker || (castNames.length === 1 ? castNames[0] : ''), text, anchor });
        if (result.length >= 3) break;
    }
    return result;
}

function normalizePanel(value, index, castNames) {
    const panel = value && typeof value === 'object' ? value : {};
    const cast = Array.isArray(panel.cast)
        ? [...new Set(panel.cast.map(name => canonicalName(name, castNames)).filter(Boolean))]
        : undefined;
    return {
        shot: str(panel.shot, 16) || '中景',
        desc: str(panel.desc, 300) || `第 ${index + 1} 格`,
        tags: str(panel.tags, 900),
        cast,
        caption: str(panel.caption, 24),
        sfx: str(panel.sfx, 12),
        dialogue: normalizeDialogue(panel.dialogue, castNames),
    };
}

/**
 * 解析模型输出。失败时抛出可直接展示给用户的中文错误。
 * 不做“猜分镜”的兜底，避免把半截内容画成漫画。
 */
export function parseStoryboard(raw, { panelCount = 4 } = {}) {
    const data = extractJsonObject(raw);
    if (!data) throw new Error('模型返回的不是合法 JSON，分镜没有生成。可以点「重新改编」再试一次。');
    const cast = [];
    if (Array.isArray(data.cast)) {
        for (const item of data.cast) {
            const name = str(item?.name, 40).trim();
            if (!name || cast.some(entry => entry.name === name)) continue;
            cast.push({ name, tags: str(item?.tags, 500) });
        }
    }
    const castNames = cast.map(entry => entry.name);
    const rawPanels = Array.isArray(data.panels) ? data.panels : [];
    if (!rawPanels.length) throw new Error('模型没有给出任何分镜格，请重试或换一个更擅长结构化输出的模型。');
    const panels = rawPanels.slice(0, 8).map((panel, index) => normalizePanel(panel, index, castNames));
    return {
        title: str(data.title, 24).trim() || '无题',
        cast,
        panels,
        requested: Math.max(1, Math.min(8, Math.round(Number(panelCount) || panels.length))),
    };
}

function pushTags(bucket, value) {
    for (const raw of String(value ?? '').split(',')) {
        const tag = raw.replace(/\s+/g, ' ').trim();
        if (!tag) continue;
        const key = tag.toLowerCase();
        if (!bucket.seen.has(key)) {
            bucket.seen.add(key);
            bucket.list.push(tag);
        }
    }
}

/** 组合单格正向提示词：画风 + 质量词 + 出场人物外观 + 本格画面标签。 */
export function buildPanelPrompt({ style = '', quality = '', cast = [], panel = {} } = {}) {
    const bucket = { list: [], seen: new Set() };
    pushTags(bucket, style);
    pushTags(bucket, quality);
    const names = Array.isArray(panel.cast) ? new Set(panel.cast) : null;
    for (const person of Array.isArray(cast) ? cast : []) {
        // cast 缺省时把名册里的外观都带上（模型没按格式写）；明确写空数组则视为纯景。
        if (!names || names.has(person.name)) pushTags(bucket, person.tags);
    }
    if (typeof panel.tags === 'string' && panel.tags.trim()) pushTags(bucket, panel.tags);
    // 模型偷懒没给英文标签时，至少把中文画面说明送进去，聊胜于无。
    else if (typeof panel.desc === 'string') pushTags(bucket, stripGenderMarks(panel.desc));
    return bucket.list.join(', ');
}

export function buildNegative(base = DEFAULT_NEGATIVE) {
    const bucket = { list: [], seen: new Set() };
    pushTags(bucket, base);
    pushTags(bucket, DEFAULT_NEGATIVE);
    return bucket.list.join(', ');
}

/**
 * 提示词显示用：去掉全角括号里的性别标注，图像模型读不懂「黎雾（女）」。
 * 只作用于送图文本，不改动分镜数据。
 */
export function stripGenderMarks(text) {
    return String(text ?? '').replace(/[（(](?:女|男|女性|男性|性别未知)[）)]/gu, '');
}

export function summarizeStoryboard(storyboard) {
    const panels = Array.isArray(storyboard?.panels) ? storyboard.panels : [];
    const lines = panels.map((panel, i) => {
        const dialogue = panel.dialogue.map(line => `${line.speaker || '旁白'}：${line.text}`).join(' / ');
        return `第 ${i + 1} 格｜${panel.shot}\n画面：${panel.desc}\n标签：${panel.tags}${dialogue ? `\n对白：${dialogue}` : ''}`;
    });
    return [`标题：${storyboard?.title || '无题'}`, ...lines].join('\n\n');
}
