import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = require('/Users/appsilon/repos/jaden/billyjo-inject/deploy/node_modules/playwright'));
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const card = fs.readFileSync(path.join(root, 'cards', '35334.html'), 'utf8');
const browser = await chromium.launch({ headless: true });

try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 1200 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setContent(`<!doctype html><html lang="ko"><head><meta charset="utf-8"></head><body>${card}</body></html>`);
    const result = await page.evaluate(() => ({
      text: document.querySelector('#ai-card-root')?.innerText.replace(/\s+/g, ' ').trim(),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    }));
    assert.match(result.text, /투입·건조·분쇄/);
    assert.match(result.text, /최대 5L/);
    assert.match(result.text, /본사 제로렌탈 · 48개월 조건/);
    assert.match(result.text, /본사 프로모션가 월 9,300원부터/);
    assert.match(result.text, /제휴카드 적용가 월 1,400원부터/);
    assert.match(result.text, /2026\.11\.01 ~ 2026\.12\.31/);
    assert.match(result.text, /빌리조에서 동일 조건으로 상담·신청 가능/);
    assert.match(result.text, /전월 실적 등 카드사 조건 충족 시 적용/);
    assert.doesNotMatch(result.text, /월 26,400원/);
    assert.doesNotMatch(result.text, /정수성능|저수조|직수형|역삼투압|정량출수/);
    assert.equal(result.overflow, false, `${width}px horizontal overflow`);
    assert.deepEqual(errors, [], `${width}px page errors`);
    await page.close();
  }
} finally {
  await browser.close();
}

console.log('food disposer card render: PASS (390px, 1280px)');
