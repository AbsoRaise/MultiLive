import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const result = await build({
  root: fileURLToPath(new URL('./', import.meta.url)),
  configFile: false,
  plugins: [react()],
  build: {
    write: false,
    assetsInlineLimit: () => true,
    cssCodeSplit: false,
    modulePreload: false,
    rolldownOptions: { input: fileURLToPath(new URL('./prototype.html', import.meta.url)) },
  },
});

if (Array.isArray(result) || !('output' in result)) throw new Error('Expected one prototype build.');
const html = result.output.find((file) => file.type === 'asset' && file.fileName === 'prototype.html');
const script = result.output.find((file) => file.type === 'chunk' && file.isEntry);
const stylesheet = result.output.find((file) => file.type === 'asset' && file.fileName.endsWith('.css'));

if (!html || !script || !stylesheet || result.output.length !== 3 || script.imports.length || script.dynamicImports.length) {
  throw new Error('The prototype must build into one HTML entry, one script and one stylesheet with embedded assets.');
}

const scriptTag = `<script type="module" crossorigin src="/${script.fileName}"></script>`;
const styleTag = `<link rel="stylesheet" crossorigin href="/${stylesheet.fileName}">`;
const markup = String(html.source);
if (!markup.includes(scriptTag) || !markup.includes(styleTag)) throw new Error('Vite changed the prototype HTML output.');

const document = markup
  .replace(scriptTag, () => `<script type="module">${script.code.replace(/<\/script/gi, (tag) => `<\\/${tag.slice(2)}`)}</script>`)
  .replace(styleTag, () => `<style>${String(stylesheet.source).replace(/<\/style/gi, (tag) => `\\3c ${tag.slice(1)}`)}</style>`);
const destination = new URL('../../MultiLive.html', import.meta.url);
await writeFile(destination, document, 'utf8');
console.log(`Standalone prototype: ${fileURLToPath(destination)} (${Math.round(Buffer.byteLength(document) / 1024)} KiB)`);
