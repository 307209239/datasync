// Build ui/index.html from the sources in ui-src/.
// Usage: node scripts/build-ui.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "ui-src");

const css = readFileSync(join(src, "style.css"), "utf8").trim();
const i18n = readFileSync(join(src, "i18n.js"), "utf8").trim();
const tools = readFileSync(join(src, "tools.js"), "utf8").trim();
const app = readFileSync(join(src, "app.js"), "utf8").trim();

for (const [name, text] of [
  ["style.css", css],
  ["i18n.js", i18n],
  ["tools.js", tools],
  ["app.js", app],
]) {
  if (/<\/script/i.test(text) || /<\/style/i.test(text)) {
    throw new Error(`${name} contains a closing </script> or </style> tag; refusing to inline`);
  }
}

const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DBX Data Sync</title>
    <style>
${css}
    </style>
  </head>
  <body>
    <div id="app"></div>
    <div id="modal-root"></div>
    <div id="toast-root"></div>
    <script>
${i18n}

${tools}

${app}
    </script>
  </body>
</html>
`;

mkdirSync(join(root, "ui"), { recursive: true });
writeFileSync(join(root, "ui", "index.html"), html, "utf8");
console.log(`ui/index.html written (${Buffer.byteLength(html, "utf8")} bytes)`);
