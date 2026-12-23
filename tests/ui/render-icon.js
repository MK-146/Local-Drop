// Renders assets/icon.svg to a PNG: node render-icon.js <out.png> [size]
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

(async () => {
  const size = Number(process.argv[3] || 1024);
  const svg = fs.readFileSync(path.join(__dirname, '../../assets/icon.svg'), 'utf8');
  const browser = await chromium.launch({ channel: process.env.UI_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome') });
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
  await page.screenshot({ path: process.argv[2], omitBackground: true });
  await browser.close();
})();
