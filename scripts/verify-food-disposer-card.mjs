import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const card = fs.readFileSync(path.join(root, 'cards', '35334.html'), 'utf8');
const dailySync = fs.readFileSync(path.join(root, 'scripts', 'daily-sync.js'), 'utf8');
const extract = fs.readFileSync(path.join(root, 'scripts', 'enrich-pipeline', 'extract.js'), 'utf8');

for (const required of [
  'SC-D0404-A(타워)',
  '투입·건조·분쇄',
  '최대 5L',
  '3중 복합 탈취 필터',
  '프리스탠드 방식(독립형)',
  'data-bj-offer-contract="35334-smartcara-zero-48"',
  '본사 제로렌탈 · 48개월 조건',
  '월 9,300원부터',
  '월 1,400원부터',
  '2026.11.01 ~ 2026.12.31',
  '빌리조에서 동일 조건으로 상담·신청 가능',
  '전월 실적 등 카드사 조건 충족 시 적용',
]) {
  assert.match(card, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `missing ${required}`);
}

for (const forbidden of [
  '정수성능',
  '데스크형 (저수조)',
  '직수형 슬림',
  'RO 역삼투압',
  '분리세척 코크',
  '정량출수',
  '월 26,400원',
]) {
  assert.doesNotMatch(card, new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `water-purifier copy leaked: ${forbidden}`);
}

assert.match(dailySync, /F15: \['처리성능','탈취·관리','설치·편의'\]/);
assert.match(dailySync, /음식물\\s\*처리\|음식물처리/);
assert.ok(dailySync.indexOf('음식물\\s*처리|음식물처리') < dailySync.indexOf('세탁|건조|스타일러'));
assert.match(extract, /F15: \['처리성능', '탈취·관리', '설치·편의'\]/);
assert.match(extract, /음식물\\s\*처리\|음식물처리/);
assert.ok(extract.indexOf('음식물\\s*처리|음식물처리') < extract.indexOf('세탁|건조|스타일러'));

console.log('food disposer card contract: PASS');
