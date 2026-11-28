// 漫画页：DOM 预览与 Canvas 导出共用同一份版式与气泡数据。

import { layoutCells, gridArea, assignBubbles, PAGE_ASPECT, wrapText } from './layout.mjs';

const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

function bubbleNode(line) {
    const bubble = el('div', 'cf-bubble');
    if (line.speaker) bubble.append(el('span', 'cf-who', line.speaker));
    bubble.append(el('p', 'cf-say', line.text));
    return bubble;
}

/**
 * 把分镜画成一页漫画。
 * host 会被清空；图像、气泡、旁白、拟声都按 record 当前状态重建。
 */
export function renderSheet(host, record, handlers = {}) {
    host.replaceChildren();
    const panels = Array.isArray(record?.panels) ? record.panels : [];
    if (!panels.length) return null;
    const cells = layoutCells(panels.length, record.layout);
    const sheet = el('div', 'cf-sheet');
    const grid = el('div', 'cf-grid');
    sheet.append(grid);

    panels.forEach((panel, index) => {
        const cell = cells[index];
        const area = gridArea(cell);
        const figure = el('figure', 'cf-panel');
        figure.dataset.index = String(index);
        figure.dataset.status = panel.status || (panel.image ? 'done' : 'idle');
        figure.style.gridColumn = area.gridColumn;
        figure.style.gridRow = area.gridRow;
        if (handlers.selected === index) figure.classList.add('is-selected');
        figure.tabIndex = 0;
        figure.addEventListener('click', () => handlers.onSelect?.(index));
        figure.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            handlers.onSelect?.(index);
        });

        if (panel.image) {
            const img = el('img', 'cf-art');
            img.src = panel.image;
            img.alt = `第 ${index + 1} 格`;
            img.loading = 'lazy';
            img.decoding = 'async';
            img.draggable = false;
            img.addEventListener('error', () => {
                if (!img.isConnected) return;
                img.remove();
                figure.dataset.status = 'missing';
                const overlay = el('div', 'cf-overlay cf-overlay-error');
                overlay.append(el('p', 'cf-overlay-text', '图片文件找不到了，可以重画这一格。'));
                const retry = el('button', 'cf-small', '重画');
                retry.type = 'button';
                retry.addEventListener('click', event => { event.stopPropagation(); handlers.onRepaint?.(index, true); });
                overlay.append(retry);
                figure.append(overlay);
            });
            figure.append(img);
        }

        const anchors = {};
        for (const line of assignBubbles(panel.dialogue)) {
            const wrap = anchors[line.anchor] ??= (() => {
                const node = el('div', 'cf-anchor');
                node.dataset.anchor = line.anchor;
                figure.append(node);
                return node;
            })();
            wrap.append(bubbleNode(line));
        }

        if (panel.caption) figure.append(el('figcaption', 'cf-caption', panel.caption));
        if (panel.sfx) figure.append(el('span', 'cf-sfx', panel.sfx));

        if (panel.status === 'generating' || panel.status === 'queued' || panel.status === 'error' || (!panel.image && panel.status !== 'done')) {
            const overlay = el('div', `cf-overlay cf-overlay-${panel.status || 'idle'}`);
            overlay.dataset.live = '1';
            if (panel.status === 'error') {
                overlay.append(el('p', 'cf-overlay-text', panel.error || '这一格生成失败。'));
                const retry = el('button', 'cf-small', '重试');
                retry.type = 'button';
                retry.addEventListener('click', event => { event.stopPropagation(); handlers.onRepaint?.(index, false); });
                overlay.append(retry);
            } else if (panel.status === 'generating' || panel.status === 'queued') {
                overlay.append(el('span', 'cf-spin'));
                overlay.append(el('span', 'cf-overlay-text', panel.status === 'queued' ? '排队中' : '出图中 0s'));
            } else {
                overlay.append(el('span', 'cf-overlay-text', '待出图'));
                const start = el('button', 'cf-small', '生成本格');
                start.type = 'button';
                start.addEventListener('click', event => { event.stopPropagation(); handlers.onRepaint?.(index, false); });
                overlay.append(start);
            }
            figure.append(overlay);
        }

        const tools = el('div', 'cf-tools');
        const repaint = el('button', 'cf-small', panel.image ? '重画' : '生成');
        repaint.type = 'button';
        repaint.title = panel.image ? '换一个种子重新出图' : '生成这一格';
        repaint.addEventListener('click', event => { event.stopPropagation(); handlers.onRepaint?.(index, Boolean(panel.image)); });
        const inspect = el('button', 'cf-small', '提示词');
        inspect.type = 'button';
        inspect.addEventListener('click', event => { event.stopPropagation(); handlers.onInspect?.(index); });
        tools.append(repaint, inspect);
        figure.append(tools);

        grid.append(figure);
    });

    host.append(sheet);
    return sheet;
}

/** 每秒刷新当前格子的等待秒数，不重建整页。 */
export function tickElapsed(host, seconds) {
    for (const node of host.querySelectorAll('.cf-panel[data-status="generating"] .cf-overlay-text')) {
        node.textContent = `出图中 ${seconds}s`;
    }
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('图片加载失败'));
        image.src = src;
    });
}

function roundedRect(ctx, x, y, w, h, radius) {
    const r = Math.min(radius, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

function drawCover(ctx, image, x, y, w, h) {
    const ratio = image.width / image.height;
    const target = w / h;
    let sx = 0; let sy = 0; let sw = image.width; let sh = image.height;
    if (ratio > target) { sw = image.height * target; sx = (image.width - sw) / 2; }
    else { sh = image.width / target; sy = (image.height - sh) / 2; }
    ctx.drawImage(image, sx, sy, sw, sh, x, y, w, h);
}

function drawBubbles(ctx, dialogues, rect, ink, topOffset = 0) {
    const groups = { tl: [], tr: [], bl: [], br: [] };
    for (const line of assignBubbles(dialogues)) groups[line.anchor].push(line);
    const inset = Math.round(Math.max(10, rect.w * 0.022));
    const fontSize = Math.round(Math.max(13, Math.min(21, rect.w * 0.042)));
    const lineHeight = Math.round(fontSize * 1.36);
    const padX = Math.round(fontSize * 0.72);
    const padY = Math.round(fontSize * 0.55);
    const radius = Math.round(fontSize * 0.72);
    const maxWidth = Math.max(110, rect.w * 0.47);
    const tail = Math.round(fontSize * 0.48);
    const tailLen = Math.round(fontSize * 0.82);
    ctx.textBaseline = 'top';
    ctx.font = `600 ${fontSize}px "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif`;

    for (const [anchor, lines] of Object.entries(groups)) {
        if (!lines.length) continue;
        const top = anchor.startsWith('t');
        const left = anchor.endsWith('l');
        let cursor = top ? rect.y + inset + topOffset : rect.y + rect.h - inset;
        for (const line of lines) {
            const wrapWidth = maxWidth - padX * 2;
            const textLines = wrapText(text => ctx.measureText(text).width, line.text, wrapWidth);
            const width = Math.min(maxWidth, Math.max(...textLines.map(text => ctx.measureText(text).width)) + padX * 2);
            const speakerH = line.speaker ? Math.round(fontSize * 0.95) : 0;
            const height = textLines.length * lineHeight + padY * 2 + speakerH;
            const x = left ? rect.x + inset : rect.x + rect.w - inset - width;

            let y;
            if (top) y = cursor;
            else { y = cursor - height; cursor = y - 8; }

            const tailX = Math.max(x + tail * 2.2, Math.min(x + width - tail * 2.2, x + width / 2));
            ctx.beginPath();
            if (top) {
                ctx.moveTo(tailX - tail, y + height - 2);
                ctx.lineTo(tailX, y + height + tailLen);
                ctx.lineTo(tailX + tail, y + height - 2);
            } else {
                ctx.moveTo(tailX - tail, y + 2);
                ctx.lineTo(tailX, y - tailLen);
                ctx.lineTo(tailX + tail, y + 2);
            }
            ctx.closePath();
            ctx.fillStyle = '#fffdf7';
            ctx.fill();
            ctx.strokeStyle = ink;
            ctx.lineWidth = 2.5;
            ctx.stroke();

            roundedRect(ctx, x, y, width, height, radius);
            ctx.fillStyle = '#fffdf7';
            ctx.fill();
            ctx.strokeStyle = ink;
            ctx.lineWidth = 3;
            ctx.stroke();

            let textY = y + padY;
            if (line.speaker) {
                ctx.font = `700 ${Math.round(fontSize * 0.68)}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
                ctx.fillStyle = '#6b665c';
                ctx.fillText(line.speaker, x + padX, textY);
                ctx.font = `600 ${fontSize}px "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif`;
                textY += speakerH;
            }
            ctx.fillStyle = ink;
            textLines.forEach((text, i) => ctx.fillText(text, x + padX, textY + i * lineHeight));
            if (top) cursor = y + height + 9;
        }
    }
}

function drawCaption(ctx, text, rect, ink) {
    const inset = Math.round(Math.max(10, rect.w * 0.022));
    const fontSize = Math.round(Math.max(12, Math.min(18, rect.w * 0.032)));
    const lineHeight = Math.round(fontSize * 1.36);
    ctx.font = `600 ${fontSize}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    ctx.textBaseline = 'top';
    const lines = wrapText(value => ctx.measureText(value).width, text, rect.w - inset * 2 - 20);
    const width = Math.max(...lines.map(line => ctx.measureText(line).width)) + 20;
    const height = lines.length * lineHeight + 12;
    const x = rect.x + inset;
    const y = rect.y + inset;
    ctx.fillStyle = 'rgba(255,253,247,0.94)';
    ctx.fillRect(x, y, Math.min(width, rect.w - inset * 2), height);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, Math.min(width, rect.w - inset * 2), height);
    ctx.fillStyle = ink;
    lines.forEach((line, i) => ctx.fillText(line, x + 10, y + 7 + i * lineHeight));
}

function drawSfx(ctx, text, rect, ink, side = 'right') {
    const fontSize = Math.round(Math.min(42, Math.max(24, rect.w * 0.09)));
    ctx.save();
    const x = side === 'left' ? rect.x + 34 : rect.x + rect.w - 22;
    ctx.translate(x, rect.y + rect.h - 32);
    ctx.rotate(-8 * Math.PI / 180);
    ctx.textAlign = side === 'left' ? 'left' : 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.font = `900 ${fontSize}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    ctx.lineJoin = 'round';
    ctx.lineWidth = 9;
    ctx.strokeStyle = '#fffdf7';
    ctx.strokeText(text, 0, 0);
    ctx.fillStyle = ink;
    ctx.fillText(text, 0, 0);
    ctx.restore();
}

function placeholder(ctx, rect, label, ink) {
    ctx.save();
    ctx.fillStyle = '#e8e3d8';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 8]);
    ctx.strokeRect(rect.x + 1, rect.y + 1, rect.w - 2, rect.h - 2);
    ctx.setLineDash([]);
    ctx.fillStyle = '#8a8378';
    ctx.font = '600 20px "Noto Sans SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(label, rect.x + rect.w / 2, rect.y + rect.h / 2);
    ctx.restore();
}

/** 导出整页 PNG，返回 Blob。字体、气泡、旁白、拟声都会被真正画进图片。 */
export async function composePng(record, { width = 1400 } = {}) {
    const panels = Array.isArray(record?.panels) ? record.panels : [];
    if (!panels.length) throw new Error('还没有可以导出的分镜。');
    const height = Math.round(width / PAGE_ASPECT);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const ink = '#15130f';
    const paper = '#f7f4ea';
    ctx.fillStyle = paper;
    ctx.fillRect(0, 0, width, height);

    if (document.fonts?.ready) await document.fonts.ready.catch(() => {});
    const cells = layoutCells(panels.length, record.layout);
    const pad = Math.round(width * 0.022);
    const gutter = Math.round(width * 0.008);
    const innerW = width - pad * 2;
    const innerH = height - pad * 2;

    for (const [index, panel] of panels.entries()) {
        const cell = cells[index];
        const rect = {
            x: pad + cell.x * innerW + gutter / 2,
            y: pad + cell.y * innerH + gutter / 2,
            w: cell.w * innerW - gutter,
            h: cell.h * innerH - gutter,
        };
        ctx.save();
        ctx.beginPath();
        ctx.rect(rect.x, rect.y, rect.w, rect.h);
        ctx.clip();
        if (panel.image) {
            try {
                const image = await loadImage(panel.image);
                drawCover(ctx, image, rect.x, rect.y, rect.w, rect.h);
            } catch {
                placeholder(ctx, rect, '图片读取失败', ink);
            }
        } else {
            placeholder(ctx, rect, '未生成', ink);
        }
        // 有旁白条时，上方气泡整体下移，别被旁白盖住。
        const captionOffset = panel.caption ? 18 + Math.min(3, Math.ceil(panel.caption.length / 18)) * 23 : 0;
        drawBubbles(ctx, panel.dialogue, rect, ink, captionOffset);
        if (panel.caption) drawCaption(ctx, panel.caption, rect, ink);
        if (panel.sfx) {
            const sfxLeft = assignBubbles(panel.dialogue).some(line => line.anchor === 'br');
            drawSfx(ctx, panel.sfx, rect, ink, sfxLeft ? 'left' : 'right');
        }
        ctx.restore();
        ctx.strokeStyle = ink;
        ctx.lineWidth = 4;
        ctx.strokeRect(rect.x + 2, rect.y + 2, rect.w - 4, rect.h - 4);
    }

    return await new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('导出 PNG 失败。')), 'image/png'));
}

export function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = el('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}
