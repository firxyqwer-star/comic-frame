import assert from 'node:assert/strict';

import {
    cleanSource, clipSource, parseStoryboard, buildPanelPrompt, buildNegative,
    stripGenderMarks, storyboardSystem, storyboardPayload, DEFAULT_NEGATIVE,
} from '../storyboard.mjs';
import {
    layoutCells, gridArea, assignBubbles, panelAspect, wrapText, PAGE_ASPECT, LAYOUTS,
} from '../layout.mjs';
import {
    parseWorkflow, autoBind, validateBindings, bindWorkflow, panelSize, randomSeed,
    normalizeImagePath, DEFAULT_WORKFLOW, generatePanel, testComfy,
} from '../comfy.mjs';

let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`ok   ${name}`);
    } catch (error) {
        console.error(`FAIL ${name}`);
        throw error;
    }
}

async function testAsync(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`ok   ${name}`);
    } catch (error) {
        console.error(`FAIL ${name}`);
        throw error;
    }
}

// ---------------------------------------------------------------- 文本与分镜

test('cleanSource 去掉 HTML 与 Markdown 记号，保留引号对白', () => {
    const source = '<div>**雨夜**</div>\n\n*她抬头*，说：“别走。”\n\n\n<!-- 状态 -->';
    const clean = cleanSource(source);
    assert.ok(clean.includes('雨夜'));
    assert.ok(clean.includes('她抬头'));
    assert.ok(clean.includes('“别走。”'));
    assert.ok(!clean.includes('<div>'));
    assert.ok(!clean.includes('**'));
    assert.ok(!/\n{3}/.test(clean));
});

test('clipSource 保留换行，clip 压平空白', () => {
    assert.equal(clipSource('a\n\nb', 100), 'a\n\nb');
    assert.equal(clipSource('abcdef', 3), 'abc');
});

test('parseStoryboard 能解析围栏 JSON、过滤未知人物、规范化对白', () => {
    const raw = '```json\n' + JSON.stringify({
        title: ' 雨夜归途 ',
        cast: [
            { name: '黎雾', tags: '1girl, silver hair' },
            { name: '林舟', tags: '1boy, black hair' },
            { name: '黎雾', tags: 'duplicate' },
        ],
        panels: [
            {
                shot: '近景',
                desc: '黎雾站在门口，雨从檐角落下。',
                cast: ['黎雾', '不存在的人'],
                tags: 'close-up, rain',
                caption: '雨下了一夜',
                sfx: '哗',
                dialogue: [
                    { speaker: '黎雾', text: '走吧。', anchor: 'tl' },
                    { speaker: '林舟', text: '嗯。', anchor: 'zzz' },
                ],
            },
        ],
    }) + '\n```';
    const storyboard = parseStoryboard(raw, { panelCount: 4 });
    assert.equal(storyboard.title, '雨夜归途');
    assert.equal(storyboard.cast.length, 2);
    assert.deepEqual(storyboard.panels[0].cast, ['黎雾']);
    assert.equal(storyboard.panels[0].dialogue.length, 2);
    assert.equal(storyboard.panels[0].dialogue[1].anchor, '');
    assert.equal(storyboard.panels[0].caption, '雨下了一夜');
});

test('parseStoryboard 对垃圾输出抛出中文错误', () => {
    assert.throws(() => parseStoryboard('我觉得可以画三格。'), /不是合法 JSON/);
    assert.throws(() => parseStoryboard('{"cast":[]}'), /没有给出任何分镜/);
});

test('parseStoryboard 修复尾逗号', () => {
    const raw = '{"title":"t","cast":[],"panels":[{"desc":"a","tags":"b",},],}';
    const storyboard = parseStoryboard(raw);
    assert.equal(storyboard.panels.length, 1);
});

test('parseStoryboard 跳过 JSON 前面的思考花括号', () => {
    const raw = '先想一下 {这里不是 JSON}，然后：{"title":"雨","cast":[],"panels":[{"desc":"a","tags":"b"}]} 结束。';
    const storyboard = parseStoryboard(raw);
    assert.equal(storyboard.title, '雨');
    assert.equal(storyboard.panels.length, 1);
});

test('parseStoryboard 去掉对白里重复的说话人前缀，并保留长句', () => {
    const long = '这是一句很长的对白，用来确认不会被截断成省略号，也不会在气泡里丢掉后半句。'.repeat(2);
    const raw = JSON.stringify({
        title: 't',
        cast: [{ name: '黎雾', tags: '' }],
        panels: [{
            shot: '近景', desc: 'd', cast: ['黎雾'], tags: 'x',
            dialogue: [{ speaker: '黎雾', text: `黎雾：${long}`, anchor: 'tl' }],
        }],
    });
    const storyboard = parseStoryboard(raw);
    const line = storyboard.panels[0].dialogue[0];
    assert.ok(!line.text.startsWith('黎雾：'));
    assert.ok(line.text.length > 60);
    assert.ok(!line.text.includes('…'));
});

test('parseStoryboard 把「角色名（性别）」归一到名册写法', () => {
    const raw = JSON.stringify({
        title: 't',
        cast: [{ name: '黎雾', tags: '1girl' }],
        panels: [{
            shot: '近景', desc: 'd', tags: 'x',
            cast: ['黎雾（女）'],
            dialogue: [{ speaker: '黎雾（女）', text: '黎雾：“别走。”', anchor: 'tl' }],
        }],
    });
    const panel = parseStoryboard(raw).panels[0];
    assert.deepEqual(panel.cast, ['黎雾']);
    assert.equal(panel.dialogue[0].speaker, '黎雾');
    assert.equal(panel.dialogue[0].text, '“别走。”');
});

test('buildPanelPrompt 只带本格出场人物，并去重', () => {
    const prompt = buildPanelPrompt({
        style: 'masterpiece, anime',
        quality: 'highres',
        cast: [
            { name: '黎雾', tags: '1girl, silver hair' },
            { name: '林舟', tags: '1boy, black hair' },
        ],
        panel: { cast: ['黎雾'], tags: 'close-up, rain, masterpiece' },
    });
    assert.ok(prompt.includes('1girl'));
    assert.ok(!prompt.includes('1boy'));
    assert.equal(prompt.split('masterpiece').length - 1, 1);
});

test('buildPanelPrompt 明确空 cast 视为纯景，缺省 cast 时带全名册', () => {
    const cast = [
        { name: 'A', tags: '1girl, red hair' },
        { name: 'B', tags: '1boy, black hair' },
    ];
    assert.equal(buildPanelPrompt({ cast, panel: { cast: [], tags: 'wide shot, empty street' } }), 'wide shot, empty street');
    const missing = buildPanelPrompt({ cast, panel: { tags: 'x' } });
    assert.ok(missing.includes('1girl') && missing.includes('1boy'));
});

test('buildPanelPrompt 在没有英文标签时退回中文说明', () => {
    const prompt = buildPanelPrompt({ cast: [], panel: { desc: '黎雾（女）撑伞站在雨里', tags: '' } });
    assert.ok(prompt.includes('黎雾'));
    assert.ok(!prompt.includes('（女）'));
});

test('buildNegative 去重并保留禁止文字项', () => {
    const negative = buildNegative(DEFAULT_NEGATIVE);
    assert.ok(negative.includes('speech bubble'));
    assert.equal(negative.split('text').length - 1, 1);
});

test('stripGenderMarks 只去性别标注', () => {
    assert.equal(stripGenderMarks('黎雾（女）看着林舟(男)'), '黎雾看着林舟');
    assert.equal(stripGenderMarks('黎雾（学生）'), '黎雾（学生）');
});

test('分镜提示词包含 JSON 结构与对白保真要求', () => {
    const system = storyboardSystem(4);
    assert.ok(system.includes('4 格'));
    assert.ok(system.includes('逐字'));
    assert.ok(system.includes('anchor'));
});

test('storyboardPayload 截断正文并保留换行', () => {
    const payload = storyboardPayload({ source: 'a\n\nb', panelCount: 6 });
    assert.equal(payload.source, 'a\n\nb');
    assert.equal(payload.panels, 6);
});

// ---------------------------------------------------------------- 版式

test('layoutCells 在 1..8 格、四种版式下铺满页面且互不重叠', () => {
    const layouts = Object.keys(LAYOUTS);
    const overlaps = (a, b) => {
        const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        return w > 1e-9 && h > 1e-9;
    };
    for (const name of layouts) {
        for (let count = 1; count <= 8; count++) {
            const cells = layoutCells(count, name);
            assert.equal(cells.length, count, `${name}/${count} 格数`);
            const area = cells.reduce((sum, cell) => sum + cell.w * cell.h, 0);
            assert.ok(Math.abs(area - 1) < 1e-9, `${name}/${count} 面积 ${area}`);
            for (const cell of cells) {
                assert.ok(cell.x >= 0 && cell.y >= 0 && cell.w > 0 && cell.h > 0);
                assert.ok(cell.x + cell.w <= 1.000001 && cell.y + cell.h <= 1.000001);
            }
            for (let i = 0; i < cells.length; i++) {
                for (let j = i + 1; j < cells.length; j++) {
                    assert.ok(!overlaps(cells[i], cells[j]), `${name}/${count} 第 ${i} 与 ${j} 格重叠`);
                }
            }
        }
    }
});

test('gridArea 落在 24x32 网格内', () => {
    for (const cell of layoutCells(5, 'auto')) {
        const area = gridArea(cell);
        const [c1, c2] = area.gridColumn.split('/').map(value => Number(value.trim()));
        const [r1, r2] = area.gridRow.split('/').map(value => Number(value.trim()));
        assert.ok(c1 >= 1 && c2 <= 25 && c2 > c1);
        assert.ok(r1 >= 1 && r2 <= 33 && r2 > r1);
    }
});

test('panelAspect 按页面比例换算', () => {
    const cell = { x: 0, y: 0, w: 0.5, h: 0.5 };
    assert.equal(panelAspect(cell), PAGE_ASPECT);
    const wide = { x: 0, y: 0, w: 1, h: 0.5 };
    assert.ok(panelAspect(wide) > 1);
});

test('assignBubbles 使用合法锚点并轮换非法锚点', () => {
    const bubbles = assignBubbles([
        { speaker: 'A', text: '一', anchor: 'br' },
        { speaker: 'B', text: '二', anchor: 'xx' },
        { speaker: 'C', text: '三', anchor: '' },
        { speaker: 'D', text: '四' },
    ]);
    assert.equal(bubbles.length, 3);
    assert.equal(bubbles[0].anchor, 'br');
    assert.equal(bubbles[1].anchor, 'tr');
    assert.equal(bubbles[2].anchor, 'bl');
});

test('wrapText 按宽度折行并保留空行能力', () => {
    const measure = text => [...text].length * 10;
    const lines = wrapText(measure, '一二三四五六七', 30);
    assert.ok(lines.length >= 3);
    for (const line of lines) assert.ok([...line].length * 10 <= 30);
});

// ---------------------------------------------------------------- ComfyUI

test('parseWorkflow 接受节点图与 {prompt} 包装，拒绝编辑器格式', () => {
    const graph = parseWorkflow(JSON.stringify(DEFAULT_WORKFLOW));
    assert.equal(Object.keys(graph).length, Object.keys(DEFAULT_WORKFLOW).length);
    const wrapped = parseWorkflow(JSON.stringify({ prompt: DEFAULT_WORKFLOW }));
    assert.equal(Object.keys(wrapped).length, Object.keys(DEFAULT_WORKFLOW).length);
    assert.throws(() => parseWorkflow('{}'), /没有任何节点/);
    assert.throws(() => parseWorkflow(JSON.stringify({ nodes: [], links: [] })), /编辑器格式/);
    assert.throws(() => parseWorkflow('not json'), /不是合法 JSON/);
});

test('autoBind 识别默认工作流的关键节点', () => {
    const workflow = JSON.parse(JSON.stringify(DEFAULT_WORKFLOW));
    const bindings = autoBind(workflow);
    assert.equal(bindings.positive, '6');
    assert.equal(bindings.negative, '7');
    assert.equal(bindings.seed, '3');
    assert.equal(bindings.size, '5');
    assert.equal(bindings.save, '9');
    assert.equal(bindings.checkpoint, '4');
    assert.deepEqual(validateBindings(workflow, bindings), []);
});

test('bindWorkflow 写入提示词、种子、尺寸、文件名前缀', () => {
    const workflow = JSON.parse(JSON.stringify(DEFAULT_WORKFLOW));
    const bindings = autoBind(workflow);
    const graph = bindWorkflow(workflow, bindings, {
        positive: '1girl, rain', negative: 'text', seed: 42, width: 768, height: 1024, prefix: 'comic-frame/test',
    });
    assert.equal(graph['6'].inputs.text, '1girl, rain');
    assert.equal(graph['7'].inputs.text, 'text');
    assert.equal(graph['3'].inputs.seed, 42);
    assert.equal(graph['5'].inputs.width, 768);
    assert.equal(graph['5'].inputs.height, 1024);
    assert.equal(graph['9'].inputs.filename_prefix, 'comic-frame/test');
    assert.equal(workflow['6'].inputs.text, '', '原始工作流不能被修改');
});

test('bindWorkflow 支持 %placeholder% 与 text_g/text_l', () => {
    const workflow = {
        1: { class_type: 'CLIPTextEncodeSDXL', inputs: { text_g: '%prompt%', text_l: '%prompt%' } },
        2: { class_type: 'SaveImage', inputs: { filename_prefix: '%prefix%' } },
    };
    const bindings = { positive: '1', negative: '', seed: '', size: '', save: '2', checkpoint: '' };
    const graph = bindWorkflow(workflow, bindings, { positive: 'p', seed: 1, prefix: 'x' });
    assert.equal(graph['1'].inputs.text_g, 'p');
    assert.equal(graph['1'].inputs.text_l, 'p');
    assert.equal(graph['2'].inputs.filename_prefix, 'x');
});

test('validateBindings 报出缺失与类型不对的节点', () => {
    const workflow = JSON.parse(JSON.stringify(DEFAULT_WORKFLOW));
    const errors = validateBindings(workflow, { positive: '404', size: '6' });
    assert.ok(errors.some(item => item.includes('404')));
    assert.ok(errors.some(item => item.includes('width')));
});

test('panelSize 输出 64 的倍数并保持大致比例', () => {
    for (const aspect of [0.55, 0.75, 1, 1.5, 2.2]) {
        const size = panelSize(aspect, 768);
        assert.equal(size.width % 64, 0);
        assert.equal(size.height % 64, 0);
        assert.ok(size.width <= 1536 && size.height <= 1536);
        const actual = size.width / size.height;
        assert.ok(Math.abs(actual - aspect) < 0.12, `${aspect} -> ${actual}`);
    }
});

test('randomSeed 为正整数', () => {
    for (let i = 0; i < 20; i++) {
        const seed = randomSeed();
        assert.ok(Number.isInteger(seed) && seed >= 0 && seed < 2147483647);
    }
});

test('normalizeImagePath 只接受酒馆图片目录', () => {
    assert.equal(normalizeImagePath('user/images/comic-frame/a.png'), '/user/images/comic-frame/a.png');
    assert.equal(normalizeImagePath('/user/images/comic-frame/a b.png'), '/user/images/comic-frame/a%20b.png');
    assert.throws(() => normalizeImagePath('/etc/passwd'));
    assert.throws(() => normalizeImagePath('/user/images/../x.png'));
    assert.throws(() => normalizeImagePath('javascript:alert(1)'));
});

// ---------------------------------------------------------------- 网络请求形状

await testAsync('generatePanel 按酒馆 ComfyUI 代理的约定提交并保存图片', async () => {
    const workflow = JSON.parse(JSON.stringify(DEFAULT_WORKFLOW));
    const bindings = autoBind(workflow);
    const calls = [];
    const originalFetch = globalThis.fetch;
    const headers = { 'X-CSRF-Token': 'token' };
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null, headers: init?.headers });
        if (String(url).endsWith('/api/sd/comfy/generate')) {
            return { ok: true, json: async () => ({ data: 'aGVsbG8=', format: 'png' }) };
        }
        if (String(url).endsWith('/api/images/upload')) {
            return { ok: true, json: async () => ({ path: 'user/images/comic-frame/cf-1.png' }) };
        }
        throw new Error(`unexpected ${url}`);
    };
    try {
        const result = await generatePanel({ getRequestHeaders: () => headers }, {
            url: 'http://127.0.0.1:8188/',
            workflow,
            bindings,
            positive: '1girl, rain',
            negative: 'text',
            seed: 7,
            width: 768,
            height: 1024,
            name: 'cf-test',
            signal: undefined,
        });
        assert.equal(calls.length, 2);
        assert.equal(calls[0].url, '/api/sd/comfy/generate');
        assert.equal(calls[0].headers, headers);
        assert.equal(calls[0].body.url, 'http://127.0.0.1:8188');
        const payload = JSON.parse(calls[0].body.prompt);
        assert.equal(payload.prompt['6'].inputs.text, '1girl, rain');
        assert.equal(payload.prompt['7'].inputs.text, 'text');
        assert.equal(payload.prompt['3'].inputs.seed, 7);
        assert.equal(payload.prompt['5'].inputs.width, 768);
        assert.equal(payload.prompt['5'].inputs.height, 1024);
        assert.equal(payload.prompt['9'].inputs.filename_prefix, 'comic-frame/cf-test');

        assert.equal(calls[1].url, '/api/images/upload');
        assert.deepEqual(calls[1].body, { image: 'aGVsbG8=', format: 'png', ch_name: 'comic-frame', filename: 'cf-test' });
        assert.deepEqual(result, { path: '/user/images/comic-frame/cf-1.png', seed: 7, width: 768, height: 1024 });
    } finally {
        globalThis.fetch = originalFetch;
    }
});

await testAsync('testComfy 用 ping 接口并校验地址', async () => {
    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(init.body) });
        return { ok: true, text: async () => '' };
    };
    try {
        await testComfy({ getRequestHeaders: () => ({}) }, 'http://127.0.0.1:8188/');
        assert.equal(calls[0].url, '/api/sd/comfy/ping');
        assert.deepEqual(calls[0].body, { url: 'http://127.0.0.1:8188' });
        await assert.rejects(() => testComfy({ getRequestHeaders: () => ({}) }, 'not a url'), /HTTP 或 HTTPS/);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

console.log(`\n${passed} 项测试全部通过。`);
