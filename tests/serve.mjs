// 无依赖静态服务器，只为在浏览器里预览 tests/preview.html。
// 用法：node tests/serve.mjs [端口]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = Number(process.argv[2]) || 8123;
const types = {
    '.html': 'text/html; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
};

createServer(async (request, response) => {
    try {
        const url = new URL(request.url, `http://${request.headers.host}`);
        const pathname = decodeURIComponent(url.pathname === '/' ? '/tests/preview.html' : url.pathname);
        const file = normalize(join(root, pathname));
        if (!file.startsWith(root + sep)) {
            response.writeHead(403).end('forbidden');
            return;
        }
        const body = await readFile(file);
        response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
        response.end(body);
    } catch {
        response.writeHead(404).end('not found');
    }
}).listen(port, '127.0.0.1', () => {
    console.log(`漫格预览：http://127.0.0.1:${port}/tests/preview.html`);
    console.log(`导出预览：http://127.0.0.1:${port}/tests/preview.html?export=1`);
});
