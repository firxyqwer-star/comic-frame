// 测试用分镜与占位图，仅供 tests/preview.html 在浏览器里渲染。

function svg(label, sky, ground, accent) {
    const source = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800">
        <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="${sky}"/><stop offset="1" stop-color="${ground}"/>
        </linearGradient></defs>
        <rect width="800" height="800" fill="url(#g)"/>
        <circle cx="620" cy="150" r="86" fill="${accent}" opacity="0.85"/>
        <rect x="0" y="620" width="800" height="180" fill="#161310" opacity="0.35"/>
        <path d="M0 620 L220 470 L430 640 L620 520 L800 660 L800 800 L0 800 Z" fill="#0f0d0b" opacity="0.55"/>
        <text x="40" y="740" font-family="sans-serif" font-size="42" fill="#fff7e8" opacity="0.8">${label}</text>
    </svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
}

export function makePreviewImages() {
    return [
        svg('PANEL 1', '#6a7f96', '#2c3440', '#e0b36a'),
        svg('PANEL 2', '#8a6a5c', '#332521', '#d97a52'),
        svg('PANEL 3', '#5f7d74', '#222e2b', '#c9d8a8'),
        svg('PANEL 4', '#6d647f', '#2a2433', '#b8a4e0'),
    ];
}

export function previewRecord(images) {
    return {
        id: 'preview',
        title: '雨夜归途',
        layout: 'auto',
        cast: [{ name: '黎雾', tags: '1girl, silver hair' }],
        panels: [
            {
                shot: '远景',
                desc: '雨夜的旧街，黎雾撑伞站在路灯下。',
                caption: '雨下了一夜，街口的灯坏了三次。',
                sfx: '',
                dialogue: [],
                image: images[0],
                status: 'done',
            },
            {
                shot: '近景',
                desc: '黎雾抬头，雨水顺着伞骨滴落。',
                caption: '',
                sfx: '',
                dialogue: [{ speaker: '黎雾', text: '“别走。”', anchor: 'tl' }],
                image: images[1],
                status: 'done',
            },
            {
                shot: '特写',
                desc: '林舟回头，手还搭在门把上。',
                caption: '',
                sfx: '哗啦',
                dialogue: [{ speaker: '林舟', text: '“我很快就回来，等雨停。”', anchor: 'br' }],
                image: images[2],
                status: 'done',
            },
            {
                shot: '中景',
                desc: '两人隔着半开的门，谁也没有再动。',
                caption: '',
                sfx: '',
                dialogue: [
                    { speaker: '黎雾', text: '“你每次都这么说。”', anchor: 'tl' },
                    { speaker: '林舟', text: '“这次是真的。”', anchor: 'br' },
                ],
                image: images[3],
                status: 'done',
            },
        ],
    };
}
