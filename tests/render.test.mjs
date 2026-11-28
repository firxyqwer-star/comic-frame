// 没有浏览器时，用一个极简 DOM 跑通 renderSheet，检查结构与状态分支不会抛错。
import assert from 'node:assert/strict';

class El {
    constructor(tag) {
        this.tagName = String(tag).toUpperCase();
        this.children = [];
        this.className = '';
        this.dataset = {};
        this.style = {};
        this.attrs = {};
        this.listeners = {};
        this.parentNode = null;
        this.text = '';
        this.hidden = false;
        this.disabled = false;
    }

    set textContent(value) {
        this.text = String(value ?? '');
        this.children = [];
    }

    get textContent() {
        return this.text + this.children.map(child => child.textContent).join('');
    }

    append(...nodes) {
        for (const node of nodes) {
            if (node == null) continue;
            const child = typeof node === 'string' ? Object.assign(new El('#text'), { text: node }) : node;
            child.parentNode = this;
            this.children.push(child);
        }
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    addEventListener(type, handler) {
        (this.listeners[type] ??= []).push(handler);
    }

    setAttribute(name, value) {
        this.attrs[name] = String(value);
    }

    remove() {
        if (!this.parentNode) return;
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
    }

    get isConnected() {
        let node = this;
        while (node.parentNode) node = node.parentNode;
        return node === globalThis.document.documentElement;
    }
}

globalThis.document = {
    documentElement: new El('html'),
    createElement: tag => new El(tag),
};

const { renderSheet } = await import('../render.mjs');

const record = {
    layout: 'auto',
    panels: [
        { status: 'done', image: '/user/images/comic-frame/a.png', caption: '雨下了一夜', dialogue: [] },
        { status: 'done', image: '/user/images/comic-frame/b.png', dialogue: [{ speaker: '黎雾', text: '“别走。”', anchor: 'tl' }] },
        { status: 'error', image: '', error: '显存不足', dialogue: [{ speaker: '林舟', text: '“我很快回来。”', anchor: 'br' }], sfx: '哗啦' },
        { status: 'idle', image: '', dialogue: [{ speaker: '黎雾', text: '“你每次都这么说。”', anchor: 'tl' }, { speaker: '林舟', text: '“这次是真的。”', anchor: 'br' }] },
    ],
};

const host = new El('div');
document.documentElement.append(host);
const sheet = renderSheet(host, record, {});

assert.ok(sheet, '应该生成漫画页');
const grid = sheet.children[0];
assert.equal(grid.className, 'cf-grid');
assert.equal(grid.children.length, 4, '四格');

const [first, second, third, fourth] = grid.children;
assert.equal(first.dataset.status, 'done');
assert.ok(first.children.some(child => child.className === 'cf-caption'), '第一格有旁白');
assert.ok(first.children.some(child => child.className === 'cf-art'), '第一格有图');

const secondAnchors = second.children.filter(child => child.className === 'cf-anchor');
assert.equal(secondAnchors.length, 1);
assert.equal(secondAnchors[0].dataset.anchor, 'tl');
assert.equal(secondAnchors[0].children[0].className, 'cf-bubble');
assert.equal(secondAnchors[0].children[0].textContent, '黎雾“别走。”');

assert.equal(third.dataset.status, 'error');
assert.ok(third.children.some(child => child.className === 'cf-overlay cf-overlay-error'));
assert.ok(third.children.some(child => child.className === 'cf-sfx'));
assert.equal(third.children.filter(child => child.className === 'cf-anchor').length, 1);

assert.equal(fourth.dataset.status, 'idle');
assert.equal(fourth.children.filter(child => child.className === 'cf-anchor').length, 2);
assert.ok(fourth.children.some(child => child.className === 'cf-overlay cf-overlay-idle'));

for (const panel of grid.children) {
    const tools = panel.children.find(child => child.className === 'cf-tools');
    assert.ok(tools, '每格有工具条');
    assert.equal(tools.children.length, 2);
}

// 空分镜：清空容器并返回 null
const empty = new El('div');
empty.append(new El('span'));
assert.equal(renderSheet(empty, { layout: 'auto', panels: [] }), null);
assert.equal(empty.children.length, 0);

console.log('renderSheet 结构测试通过：4 格、气泡、旁白、拟声、错误与待生成状态、工具条。');
