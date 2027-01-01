import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const htmlTemplatePath = path.join(ROOT, 'src', 'ui', 'index.html');
const cssInPath = path.join(ROOT, 'src', 'ui', 'globals.css');
const entryPath = path.join(ROOT, 'src', 'ui', 'main.tsx');
const outDir = path.join(ROOT, 'dist');
const outHtmlPath = path.join(outDir, 'app.html');
const manifestPath = path.join(ROOT, 'plugin.json');
const pluginVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version || '1.0.0';
const tailwindBin = path.join(ROOT, 'node_modules', '.bin', 'tailwindcss');

const rawCssCode = execFileSync(tailwindBin, ['-i', cssInPath, '--minify'], {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 20 * 1024 * 1024,
});

const bundleResult = await esbuild.build({
  entryPoints: [entryPath],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  minify: true,
  charset: 'ascii',
  tsconfig: path.join(ROOT, 'tsconfig.json'),
  alias: { '@': path.join(ROOT, 'src', 'ui') },
  define: {
    __GTD_VERSION__: JSON.stringify(pluginVersion),
    'process.env.NODE_ENV': '"production"',
  },
});

// MCP Apps receive one offline document. Each asset is shared by all desks.
// office-challenger is the dedicated 1:1 ephemeral specialist portrait (portrait 6).
const textures = ['office-room', 'office-team', 'office-boss', 'office-challenger'].map((name) => {
  const bytes = fs.readFileSync(path.join(ROOT, 'assets', name + '.webp'));
  return '--gtd-' + name + ':url("data:image/webp;base64,' + bytes.toString('base64') + '")';
});
// Keep motion URLs out of component markup. Reduced motion only loads the atlas.
const deskMotion = [];
for (let portrait = 0; portrait < 7; portrait++) {
  for (const state of ['idle', 'busy']) {
    const key = portrait + '-' + state;
    const gif = fs.readFileSync(path.join(ROOT, 'assets', 'office', key + '.gif'));
    deskMotion.push('.gtd-office-person[data-motion="' + key + '"]{background:url("data:image/gif;base64,'
      + gif.toString('base64') + '") center / contain no-repeat}');
  }
}
const safeCssCode = rawCssCode.replace(/<\/style>/gi, '<\\/style>').replaceAll('\u00b7', ' ')
  + ':root{' + textures.join(';') + '}'
  + '@media (prefers-reduced-motion:no-preference){' + deskMotion.join('') + '}';
const safeJsCode = bundleResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const htmlTemplate = fs.readFileSync(htmlTemplatePath, 'utf8');

const finalHtml = htmlTemplate
  .replace('<!-- INJECT_CSS -->', () => `<style>${safeCssCode}</style>`)
  .replace('<!-- INJECT_JS -->', () => `<script>${safeJsCode}</script>`);

if (finalHtml.includes('<script src=') || finalHtml.includes('<link rel="stylesheet"')) {
  throw new Error('Built HTML must be completely self-contained without external links');
}
if (finalHtml.includes('\u00b7')) {
  throw new Error('Built HTML must NOT contain U+00B7');
}

const bytes = Buffer.byteLength(finalHtml, 'utf8');
if (bytes >= 10 * 1024 * 1024) {
  throw new Error(`Built HTML exceeds 10 MiB limit (${bytes} bytes)`);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');
console.log(`Built ${outHtmlPath} (${(bytes / 1024).toFixed(1)} KiB)`);
