// 漫画页几何：一格一格的版面切分、网格换算、气泡锚点。
// 这里只做纯计算，DOM 与 Canvas 共用同一套结果，保证预览和导出一致。

export const PAGE_ASPECT = 3 / 4; // 页宽 / 页高

export const LAYOUTS = {
    auto: '自动',
    grid: '网格',
    strip: '横条',
    cinema: '电影感',
};

const AUTO = {
    1: [[0, 0, 1, 1]],
    2: [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]],
    3: [[0, 0, 1, 0.58], [0, 0.58, 0.5, 0.42], [0.5, 0.58, 0.5, 0.42]],
    4: [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
    5: [[0, 0, 0.5, 0.55], [0.5, 0, 0.5, 0.55], [0, 0.55, 1 / 3, 0.45], [1 / 3, 0.55, 1 / 3, 0.45], [2 / 3, 0.55, 1 / 3, 0.45]],
    6: [[0, 0, 0.5, 1 / 3], [0.5, 0, 0.5, 1 / 3], [0, 1 / 3, 0.5, 1 / 3], [0.5, 1 / 3, 0.5, 1 / 3], [0, 2 / 3, 0.5, 1 / 3], [0.5, 2 / 3, 0.5, 1 / 3]],
    7: [[0, 0, 0.5, 0.4], [0.5, 0, 0.5, 0.4], [0, 0.4, 0.5, 0.3], [0.5, 0.4, 0.5, 0.3], [0, 0.7, 1 / 3, 0.3], [1 / 3, 0.7, 1 / 3, 0.3], [2 / 3, 0.7, 1 / 3, 0.3]],
    8: [[0, 0, 0.5, 0.25], [0.5, 0, 0.5, 0.25], [0, 0.25, 0.5, 0.25], [0.5, 0.25, 0.5, 0.25], [0, 0.5, 0.5, 0.25], [0.5, 0.5, 0.5, 0.25], [0, 0.75, 0.5, 0.25], [0.5, 0.75, 0.5, 0.25]],
};

const clampCount = value => Math.max(1, Math.min(8, Math.round(Number(value) || 1)));

function equalGrid(count, columns) {
    const cols = Math.max(1, Math.min(count, columns));
    const rows = Math.ceil(count / cols);
    const cells = [];
    for (let i = 0; i < count; i++) {
        const row = Math.floor(i / cols);
        const inRow = Math.min(cols, count - row * cols);
        const col = i % cols;
        const w = 1 / inRow;
        cells.push([col * w, row / rows, w, 1 / rows]);
    }
    return cells;
}

function cinemaCells(count) {
    if (count <= 1) return [[0, 0, 1, 1]];
    if (count === 2) return [[0, 0, 1, 0.62], [0, 0.62, 1, 0.38]];
    if (count === 3) return [[0, 0, 1, 0.56], [0, 0.56, 0.5, 0.44], [0.5, 0.56, 0.5, 0.44]];
    if (count === 4) return [[0, 0, 1, 0.5], [0, 0.5, 1 / 3, 0.5], [1 / 3, 0.5, 1 / 3, 0.5], [2 / 3, 0.5, 1 / 3, 0.5]];
    if (count === 5) return [[0, 0, 1, 0.44], [0, 0.44, 0.5, 0.28], [0.5, 0.44, 0.5, 0.28], [0, 0.72, 0.5, 0.28], [0.5, 0.72, 0.5, 0.28]];
    return equalGrid(count, 3);
}

/**
 * 返回每格在页面里的比例矩形 {x, y, w, h}，按阅读顺序排列。
 * 版面本身不做留白，留白交给 CSS grid gap 或 Canvas 的 gutter 处理。
 */
export function layoutCells(count, name = 'auto') {
    const n = clampCount(count);
    let rects;
    if (name === 'grid') rects = equalGrid(n, n <= 2 ? n : n <= 6 ? 2 : 3);
    else if (name === 'strip') rects = Array.from({ length: n }, (_, i) => [0, i / n, 1, 1 / n]);
    else if (name === 'cinema') rects = cinemaCells(n);
    else rects = AUTO[n];
    return rects.map(([x, y, w, h]) => ({ x, y, w, h }));
}

/** 把比例矩形换算成 24×32 的 CSS grid 行列，避免浮点误差导致的错位。 */
export function gridArea(cell) {
    const cols = 24;
    const rows = 32;
    const c1 = Math.round(cell.x * cols);
    const c2 = Math.max(c1 + 1, Math.round((cell.x + cell.w) * cols));
    const r1 = Math.round(cell.y * rows);
    const r2 = Math.max(r1 + 1, Math.round((cell.y + cell.h) * rows));
    return {
        gridColumn: `${c1 + 1} / ${c2 + 1}`,
        gridRow: `${r1 + 1} / ${r2 + 1}`,
    };
}

/** 单格的宽高比，用来决定出图像素尺寸。 */
export function panelAspect(cell, pageAspect = PAGE_ASPECT) {
    if (!cell || !cell.h) return 1;
    return (cell.w * pageAspect) / cell.h;
}

const ANCHORS = ['tl', 'tr', 'bl', 'br'];

/**
 * 给对白安排气泡锚点。模型给了合法锚点就用模型的，否则按顺序轮换。
 * 每格最多 3 个气泡，再多请回分镜阶段拆格。
 */
export function assignBubbles(dialogues) {
    if (!Array.isArray(dialogues)) return [];
    return dialogues.slice(0, 3).map((line, i) => ({
        speaker: typeof line?.speaker === 'string' ? line.speaker : '',
        text: typeof line?.text === 'string' ? line.text : '',
        anchor: ANCHORS.includes(line?.anchor) ? line.anchor : ANCHORS[i % ANCHORS.length],
    })).filter(line => line.text.trim());
}

/** 导出时用：把一段对白按宽度折行，中文按字折，英文尽量整词换行。 */
export function wrapText(measure, text, maxWidth) {
    const lines = [];
    let line = '';
    const push = () => { if (line) lines.push(line); line = ''; };
    for (const char of String(text ?? '')) {
        if (char === '\n') { push(); continue; }
        const next = line + char;
        if (line && measure(next) > maxWidth) {
            // 英文单词不劈开：如果断点前是连续拉丁字母，把整词挪到下一行。
            const latin = /[A-Za-z0-9'’-]/;
            if (latin.test(char)) {
                const cut = line.search(/[A-Za-z0-9'’-]+$/);
                if (cut > 0) {
                    lines.push(line.slice(0, cut).trimEnd());
                    line = line.slice(cut);
                } else {
                    push();
                }
            } else {
                push();
            }
            line += char;
        } else {
            line = next;
        }
    }
    push();
    return lines.length ? lines : [''];
}
