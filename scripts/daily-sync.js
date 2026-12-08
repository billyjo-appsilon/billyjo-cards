#!/usr/bin/env node
/**
 * Daily Card Sync — 매일 새벽 2시 KST (17:00 UTC) GitHub Actions에서 실행.
 *
 * 흐름:
 *   1. 빌리조 카탈로그(homepage + 메인 카테고리 prod_list)에서 prod_view ID 수집
 *   2. cards/ 폴더에 없는 ID = 신규 제품
 *   3. 신규 제품 detail 페이지 스크랩 → name·specs·prices 추출
 *   4. cards/10914.html 템플릿 기반으로 cards/{prodNo}.html 생성
 *   5. 변경분 있으면 git commit + push (workflow가 자동 처리)
 *
 * 사용:
 *   - GitHub Actions: .github/workflows/daily-card-sync.yml에서 호출
 *   - 로컬 테스트: `node scripts/daily-sync.js` (cards/ 변경, git push 안 함)
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CARDS_DIR = path.join(REPO_ROOT, 'cards');
// v0.5.0: 템플릿을 생성물(cards/10914.html)에서 분리 — 한 번 망가져도 누적 전파 안 됨
const TEMPLATE_PATH = path.join(REPO_ROOT, 'scripts', 'template-base.html');

// 회차당 신규 카드 생성 상한. 수집을 ajax 로 고치자 밀려 있던 신규가 3,500건 넘게
// 한 번에 잡혔는데(2026-07-29), 그대로 두면 45분 워크플로 타임아웃을 넘긴다.
// 번호 큰(최근 등록) 순으로 이만큼씩 처리한다.
//
// 150인 이유: 300으로 돌려보니 138건만 저장되고 162건이 page.goto 타임아웃으로 실패했다.
// 사이트가 한 창에 대략 140건 언저리에서 막는다 — 더 시도해봐야 실패만 쌓이고 사이트에
// 부담만 준다. 대신 워크플로를 3시간마다 돌려 총량을 확보한다(실패분은 다음 회차 자동 재시도).
const MAX_NEW_PER_RUN = Number(process.env.MAX_NEW_PER_RUN || 150);

// 카테고리 prod_list URLs (메인 1depth, 2depth는 site map에서 동적 발견)
const CATEGORY_SEED = [
  'https://www.billyjo.co.kr/',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-8',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-6',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-7',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-9',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-87',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-203',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-374',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-532',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-1232',
  'https://www.billyjo.co.kr/html/dh_prod/prod_list/1-1296',
];

function log(msg) {
  console.log('[' + new Date().toISOString() + '] ' + msg);
}

async function collectAllIds(browser) {
  // 카테고리 목록은 ajax(`/html/dh_prod/ajax_prod_list`)로 **카테고리 하나를 통째로** 받는다.
  //
  // 왜 바꿨나(2026-07-29): 예전에는 prod_list 페이지를 열어 렌더된 <a href=prod_view/…> 를
  // 긁었는데, 목록이 ajax 로 채워지는 데다 대기가 500~800ms 라 상당수를 놓쳤고 정렬도
  // 최신순이 아니라 신제품이 첫 화면에 없었다. 그래서 사이트에 6,914개가 노출 중인데
  // 수집은 3,908개에서 멈췄고, 로그는 "new: 0" 으로 정상처럼 보였다.
  // ajax 방식은 126요청·약 2분·실패 0 으로 전량을 가져온다.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await blockNonEssential(ctx);
  const page = await ctx.newPage();
  const allIds = new Set();

  // 1) 홈에서 전 카테고리(cate_no) 수집 — 숨김 카테고리도 DOM 에는 있다
  await gotoWithRetry(page, 'https://www.billyjo.co.kr/');
  const cates = await page.evaluate(() => Array.from(new Set(
    Array.from(document.querySelectorAll('a'))
      .map(a => ((a.getAttribute('href') || '').match(/prod_list\/(\d+-\d+)/) || [])[1])
      .filter(Boolean)
  )));
  log('categories: ' + cates.length);

  // 2) 카테고리별 ajax 호출 — 브라우저 컨텍스트에서 돌려 세션/헤더를 그대로 쓴다
  for (const cate of cates) {
    try {
      const ids = await page.evaluate(async (c) => {
        const body = new URLSearchParams({ ajax: '1', param: `cate_no=${c}&orderb=new` });
        const r = await fetch('/html/dh_prod/ajax_prod_list', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
          body,
        });
        if (!r.ok) return [];
        const j = await r.json();
        const html = (j && j.chg_prod_list) || '';
        return Array.from(new Set(Array.from(html.matchAll(/prod_view\/(\d+)/g)).map(m => m[1])));
      }, cate);
      ids.forEach(id => allIds.add(id));
    } catch (e) { log('cate err ' + cate + ': ' + e.message.slice(0, 60)); }
    await page.waitForTimeout(300);
  }

  await ctx.close();
  log('catalog: ' + allIds.size + ' unique IDs found');
  return Array.from(allIds);
}

// 홈 접속은 한 번 실패하면 전체 동기화가 FATAL 로 끝난다(2026-10-13 12:55 run 38343946543:
// 사이트가 잠깐 느려 30초 타임아웃 → 그 회차 전체 실패). 일시 지연이면 잠시 뒤 다시 열면 된다.
// 수집 브라우저는 상품 본문(DOM)만 필요하다. 빌리조 페이지에 붙은 우리 inject.js 가 실행되면 페이지마다
// admin2 API(추천·직접혜택·페르소나·패키지)를 여러 번 부르고, 광고 픽셀까지 쏜다.
// 2026-10-12·13 신규 56·99건 수집 2분 동안 그 호출이 몰려 admin2 DB 연결(15개)이 차서 운영 API 가
// 2~3분간 500 이었다. 그래서 admin2 API·광고/분석 픽셀·이미지·폰트를 막는다.
// inject.js 자체는 둔다 — 상단 가격(.top_min_price)을 위젯 기준 약정가로 바꿔 주는데(고객이 보는 값),
// 막으면 정가 최저가가 수집돼 카드 가격 기준이 달라진다. admin2 응답이 없어도 그 동기화는 동작함(확인).
const BLOCK_URL = /(admin2-api\.billyjo\.co\.kr|billyjo-admin2[\w-]*\.vercel\.app|googletagmanager\.com|google-analytics\.com|googleadservices\.com|doubleclick\.net|connect\.facebook\.net|facebook\.com\/tr|analytics\.tiktok\.com|karrot-pixel|daangn\.com|wcs\.naver\.net|developers\.kakao\.com|daumcdn\.net\/kas|hackle|clarity\.ms)/i;
const BLOCK_TYPES = new Set(['image', 'font', 'media']);
async function blockNonEssential(ctx) {
  await ctx.route('**/*', (route) => {
    const req = route.request();
    if (BLOCK_TYPES.has(req.resourceType()) || BLOCK_URL.test(req.url())) return route.abort();
    return route.continue();
  });
}

async function gotoWithRetry(page, url, attempts = 3, waitMs = 20000) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (e) {
      if (i === attempts) throw e;
      log(`goto 실패(${i}/${attempts}) ${url} — ${e.message.split('\n')[0].slice(0, 80)} · ${waitMs / 1000}s 후 재시도`);
      await page.waitForTimeout(waitMs);
    }
  }
}

async function scrapeOne(page, pid) {
  try {
    await page.goto('https://www.billyjo.co.kr/html/dh_prod/prod_view/' + pid, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1200);
    return await page.evaluate(() => {
      const name = (document.querySelector('.prod_name > b') || {}).textContent || '';
      const model = (document.querySelector('.prod_name .model_name small') || {}).textContent || '';
      const specs = {};
      Array.from(document.querySelectorAll('.prod_table_wrap tr')).forEach(tr => {
        const th = tr.querySelector('th'), td = tr.querySelector('td');
        if (th && td) specs[th.textContent.trim()] = td.textContent.trim();
      });
      const prices = Array.from(document.querySelectorAll('a[id*="_price_of_"][data-month][data-price]')).map(el => ({
        month: el.dataset.month, price: el.dataset.price,
        dcprice: el.dataset.dcprice, card_dis: el.dataset.card_dis,
        supname: el.dataset.supname,
      }));
      const topMin = (document.querySelector('.top_min_price') || {}).innerText || '';
      const cardMinus = (document.querySelector('.top_min_price_minus_card') || {}).innerText || '';
      return { name, model, specs, prices, topMin, cardMinus };
    });
  } catch (e) {
    return { error: e.message.slice(0, 100) };
  }
}

async function scrapeNew(browser, missingIds) {
  if (missingIds.length === 0) return {};
  const results = {};
  const CONCURRENCY = 4;
  let idx = 0;
  async function worker() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await blockNonEssential(ctx);
    const page = await ctx.newPage();
    while (idx < missingIds.length) {
      const i = idx++;
      const pid = missingIds[i];
      const d = await scrapeOne(page, pid);
      results[pid] = d;
      if ((i + 1) % 25 === 0) log('scraped ' + (i + 1) + '/' + missingIds.length);
    }
    await ctx.close();
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  return results;
}

// === Generator (generate-cards.js 로직 인라인) ===
const FAMILIES = {
  F01: ['정수성능','위생관리','편의기능'], F02: ['세정성능','위생관리','편의기능'],
  F03: ['냉방·정화 성능','위생관리','AI·편의'], F04: ['청소성능','배터리·내구','편의기능'],
  F05: ['보관성능','냉각·에너지','편의기능'], F06: ['세탁·건조성능','위생관리','편의기능'],
  F07: ['세척·조리성능','위생관리','편의기능'], F08: ['화질·음향','연결성','편의기능'],
  F09: ['마사지·운동성능','안전·내구','편의·디자인'], F10: ['케어성능','위생관리','편의기능'],
  F11: ['편안함·내구','소재·위생','디자인·기능'], F12: ['주행성능','배터리·안전','편의기능'],
  F13: ['보안성능','연결·내구','편의기능'], F14: ['업무성능','내구·보안','관리·편의'],
  F15: ['처리성능','탈취·관리','설치·편의'],
};
function detectFamily(name) {
  const n = name || '';
  if (/정수기|연수기|샤워기/.test(n)) return 'F01';
  if (/비데/.test(n)) return 'F02';
  if (/공기청정|에어컨|냉난방|제습기|환기|보일러|공청기/.test(n)) return 'F03';
  if (/청소기|로봇청소/.test(n)) return 'F04';
  if (/냉장|김치|냉동|와인셀러|얼음/.test(n)) return 'F05';
  if (/음식물\s*처리|음식물처리/.test(n)) return 'F15';
  if (/세탁|건조|스타일러/.test(n)) return 'F06';
  if (/식기세척|커피머신|인덕션|에어프라이|레인지|밥솥/.test(n)) return 'F07';
  if (/TV|노트북|모니터|빔프로젝터/.test(n)) return 'F08';
  if (/안마|런닝|헬스기|운동/.test(n)) return 'F09';
  if (/드라이기|이미용|의류청정|의류케어/.test(n)) return 'F10';
  if (/소파|침대|매트리스|모션베드|가구/.test(n)) return 'F11';
  if (/자전거|스쿠터|자동차|캐스퍼/.test(n)) return 'F12';
  if (/CCTV|도어락|AI로봇/.test(n)) return 'F13';
  if (/POS|키오스크|자판기|서빙로봇/.test(n)) return 'F14';
  return 'F01';
}
function letterOf(s) {
  if (s == null) return null;
  if (s >= 90) return 'S'; if (s >= 85) return 'A+'; if (s >= 80) return 'A';
  if (s >= 70) return 'B+'; if (s >= 60) return 'B'; if (s >= 50) return 'C+';
  if (s >= 40) return 'C'; return null;
}
function classOf(letter) {
  return ({ S:'g-S','A+':'g-Aplus',A:'g-A','B+':'g-Bplus',B:'g-B','C+':'g-Cplus',C:'g-C' })[letter] || 'g-d';
}
function colorVarOf(letter) {
  return ({ S:'--g-1','A+':'--g-1-5',A:'--g-2','B+':'--g-2-5',B:'--g-3','C+':'--g-3-5',C:'--g-4' })[letter] || '--g-d';
}
function labelOf(letter) {
  return ({ S:'최고','A+':'적극추천',A:'추천','B+':'우수',B:'좋음','C+':'적합',C:'보통' })[letter] || '평가 없음';
}
function scorePriceFromTopMin(topMinStr) {
  const m = (topMinStr || '').match(/(\d+(?:,\d+)*)/);
  if (!m) return 75;
  const n = parseInt(m[1].replace(/,/g, ''), 10);
  if (n < 20000) return 92;
  if (n < 30000) return 85;
  if (n < 50000) return 78;
  if (n < 80000) return 68;
  return 58;
}
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderCard(pid, d, template) {
  const family = detectFamily(d.name);
  const titles = FAMILIES[family];

  const priceScore = scorePriceFromTopMin(d.topMin);
  const perfScore = 80, hygieneScore = 70, convScore = 72;
  const overallNum = ((priceScore + perfScore + hygieneScore + convScore) / 4).toFixed(1);
  const overallLetter = letterOf(parseFloat(overallNum));
  const priceLetter = letterOf(priceScore);
  const perfLetter = letterOf(perfScore);
  const hygieneLetter = letterOf(hygieneScore);
  const convLetter = letterOf(convScore);
  const dasharray = Math.round(parseFloat(overallNum) * 1.65);

  // 8칸 specs
  const specRows = [{ label: '렌탈료', value: d.topMin || '—' }];
  Object.keys(d.specs).slice(0, 7).forEach(k => specRows.push({ label: k, value: d.specs[k] }));
  while (specRows.length < 6) specRows.push({ label: '', value: '' });
  const specsHtml = specRows.slice(0, 8).filter(s => s.label).map(s =>
    '<div class="sc"><div class="sl">' + escapeHtml(s.label) + '</div><div class="sv">' + escapeHtml(s.value) + '</div></div>'
  ).join('\n            ');

  // Generic personas (family-aware)
  const personasHtml =
    '<div class="p">' +
      '<div class="p-top"><i class="ti ti-home"></i><span class="rec-p-level-1">매우 추천</span></div>' +
      '<div class="rec-p-title">합리적 가격 선호 1인·신혼</div>' +
      '<div class="p-d">' + escapeHtml(d.topMin || '월 합리적 가격') + ' 부담 없는 진입, 핵심 기능 충분</div>' +
      '<div class="feat-btns"><span class="feat-btn">가성비</span><span class="feat-btn">컴팩트</span><span class="feat-btn">기본 기능</span></div>' +
    '</div>' +
    '<div class="p">' +
      '<div class="p-top"><i class="ti ti-users"></i><span class="rec-p-level-1">매우 추천</span></div>' +
      '<div class="rec-p-title">3-4인 가족 표준 사용</div>' +
      '<div class="p-d">' + escapeHtml(family === 'F05' ? '용량 충분' : family === 'F06' ? '대용량 세탁' : '가족 단위 일상 사용') + '에 적합</div>' +
      '<div class="feat-btns"><span class="feat-btn">표준 용량</span><span class="feat-btn">검증된 브랜드</span><span class="feat-btn">A/S 안심</span></div>' +
    '</div>' +
    '<div class="p">' +
      '<div class="p-top"><i class="ti ti-shield-check"></i><span class="rec-p-level-2">추천</span></div>' +
      '<div class="rec-p-title">신뢰성 우선 사용자</div>' +
      '<div class="p-d">대기업 브랜드 + 검증된 모델 선호 — A/S·내구성 우선</div>' +
      '<div class="feat-btns"><span class="feat-btn">브랜드</span><span class="feat-btn">A/S</span><span class="feat-btn">내구성</span></div>' +
    '</div>';

  // 활성(on) pill 값만 추출 — 제품 고유 요약문 구성용
  function onVals(items) { return items.filter(i => i.on).map(i => i.v); }
  function joinStrong(arr) { return arr.map(v => '<strong>' + escapeHtml(v) + '</strong>').join(' · '); }

  // F01 정수기 — 패밀리별 Step (제품 고유 요약 sum + 상세 필드 html)
  function f01StepFields(stepIdx, specs) {
    // 빌리조 본사 page 스펙에서 키워드 매칭으로 활성 pill 선택
    function pickOn(values, pool) {
      const matched = new Set();
      const blob = (Object.values(specs).join(' ') + ' ' + (specs['기능'] || '') + ' ' + (specs['타입'] || '')).toLowerCase();
      pool.forEach(p => { if (blob.includes(p.toLowerCase())) matched.add(p); });
      return values.map(v => matched.has(v) ? { v, on: true } : { v, on: false });
    }
    function pillsHtml(items) {
      return items.map(i => '<span class="pill' + (i.on ? ' on' : '') + '">' + escapeHtml(i.v) + '</span>').join('');
    }
    if (stepIdx === 0) {
      // 정수성능: 출수 종류 + 필터 종류 + 필터 단계
      const outputs = pickOn(['냉수', '온수', '정수', '얼음', '살균수'], ['냉수', '온수', '정수', '얼음', '살균']);
      const filterTypes = pickOn(['RO 역삼투압', 'UF 중공사막', '나노필터'], ['RO', '역삼투압', '중공사막', 'UF', '나노']);
      const filterStages = pickOn(['1단', '2단', '3단', '4단+'], specs['필터단계'] ? [specs['필터단계']] : ['4단']);
      const onFil = onVals(filterTypes), onOut = onVals(outputs);
      let sum = onFil.length ? joinStrong(onFil) + ' 필터' : '정수 전용 필터';
      sum += onOut.length ? '로 ' + onOut.join('·') + ' 출수 지원.' : ' 적용.';
      return { sum, fields:
        '<div class="field"><div class="field-l">출수 종류</div><div class="pills">' + pillsHtml(outputs) + '</div></div>' +
        '<div class="field"><div class="field-l">필터 종류</div><div class="pills">' + pillsHtml(filterTypes) + '</div></div>' +
        '<div class="field"><div class="field-l">필터 단계</div><div class="pills">' + pillsHtml(filterStages) + '</div></div>' };
    }
    if (stepIdx === 1) {
      // 위생관리: 살균 방식 + 위생 기능 + 저수조 재질
      const sterilize = pickOn(['UV 살균', '자동살균', '고온살균', '전해수'], ['UV', '자동살균', '고온', '전해']);
      const hygiene = pickOn(['분리세척 코크', '무빙코크', '자동잔수비움'], ['분리세척', '무빙', '잔수']);
      const tank = pickOn(['스테인리스', '트라이탄', 'PP 항균', '직수형'], ['스테인리스', '트라이탄', 'PP', '항균', '직수']);
      const onSter = onVals(sterilize), onHyg = onVals(hygiene), onTank = onVals(tank);
      let sum = onSter.length ? joinStrong(onSter) + ' 적용' : '정기 방문 위생 케어';
      if (onHyg.length) sum += ' + ' + onHyg.join('·');
      else if (onTank.length) sum += ' · ' + onTank.join('·');
      sum += '.';
      return { sum, fields:
        '<div class="field"><div class="field-l">살균 방식</div><div class="pills">' + pillsHtml(sterilize) + '</div></div>' +
        '<div class="field"><div class="field-l">위생 기능</div><div class="pills">' + pillsHtml(hygiene) + '</div></div>' +
        '<div class="field"><div class="field-l">저수조 재질</div><div class="pills">' + pillsHtml(tank) + '</div></div>' };
    }
    // step 2 (편의기능): 정량출수 + IoT + 알림
    const convenience = pickOn(['정량출수', '필터교환알림', 'IoT 앱', '맞춤출수', '자가진단'], ['정량', '교환알림', 'IoT', '앱', '맞춤', '자가진단']);
    const display = pickOn(['LED 디스플레이', 'OLED 디스플레이', '터치패널'], ['LED', 'OLED', '터치']);
    const onConv = onVals(convenience), onDisp = onVals(display);
    let sum = onConv.length ? joinStrong(onConv.slice(0, 3)) + ' 등 편의 기능' : '표준 편의 기능';
    if (onDisp.length) sum += ' · ' + onDisp[0];
    sum += '.';
    return { sum, fields:
      '<div class="field"><div class="field-l">편의 기능</div><div class="pills">' + pillsHtml(convenience) + '</div></div>' +
      '<div class="field"><div class="field-l">디스플레이</div><div class="pills">' + pillsHtml(display) + '</div></div>' };
  }

  // 패밀리 fallback — 일반 카테고리는 실제 스크랩 스펙 키-값을 spec-line으로 노출 + 요약
  function genericStepFields(stepIdx, specs) {
    const keys = Object.keys(specs).filter(k => specs[k] && specs[k].length < 40);
    // step별로 3개씩 spec 분배 — 첫 3개는 hero/spec grid에서 이미 노출되므로 다음 것부터
    const start = 3 + stepIdx * 3;
    const slice = keys.slice(start, start + 3);
    if (slice.length === 0) {
      return { sum: '카탈로그 기준 표준 사양 — 상세는 펼쳐서 확인하세요.',
        fields: '<div class="field"><div class="field-l">주요 특징</div><div class="pills"><span class="pill on">기본 기능</span></div></div>' };
    }
    const sum = slice.slice(0, 2).map(k => '<strong>' + escapeHtml(specs[k]) + '</strong> ' + escapeHtml(k)).join(' · ') + '.';
    const fields = slice.map(k =>
      '<div class="spec-line"><span class="sll">' + escapeHtml(k) + '</span><span class="slv">' + escapeHtml(specs[k]) + '</span></div>'
    ).join('');
    return { sum, fields: '<div class="field">' + fields + '</div>' };
  }

  function stepBlock(n, title, letter, specs, family) {
    const stepIdx = n - 1;
    const step = family === 'F01' ? f01StepFields(stepIdx, specs) : genericStepFields(stepIdx, specs);
    const gradeClass = classOf(letter);
    const gradeHtml = letter
      ? '<span class="grade-badge ' + gradeClass + '" style="margin-left:auto">' + labelOf(letter) + '<small>' + letter + '</small></span>'
      : '<span class="g-d" style="margin-left:auto">평가 없음</span>';
    return '<!-- step-' + n + '-start -->\n' +
           '            <div class="step-h"><span class="step-n">' + n + '</span><span class="step-title">' + escapeHtml(title) + '</span>' + gradeHtml + '</div>\n' +
           '            <div class="step-sum">' + step.sum + '</div>\n' +
           '            <details class="step-details">\n' +
           '              <summary>자세히 보기</summary>\n' +
           '              ' + step.fields + '\n' +
           '            </details>\n' +
           '            <!-- step-' + n + '-end -->';
  }

  const chips =
    '<span class="strength-chip"><i class="ti ti-currency-won"></i>' + escapeHtml(d.topMin || '가성비') + '</span>' +
    (d.specs['관리방식'] || d.specs['관리'] ? '<span class="strength-chip"><i class="ti ti-tool"></i>' + escapeHtml(d.specs['관리방식'] || d.specs['관리']) + '</span>' : '') +
    (d.specs['용량'] ? '<span class="strength-chip"><i class="ti ti-box"></i>' + escapeHtml(d.specs['용량']) + '</span>' : '') +
    (d.specs['규격'] ? '<span class="strength-chip"><i class="ti ti-ruler-measure"></i>' + escapeHtml((d.specs['규격'] || '').slice(0, 25)) + '</span>' : '') +
    '<span class="strength-chip"><i class="ti ti-shield-check"></i>' + (d.specs['브랜드'] || '검증 브랜드') + '</span>';

  const metaParts = [];
  if (d.specs['타입'] || d.specs['형태']) metaParts.push(d.specs['타입'] || d.specs['형태']);
  if (d.specs['용량']) metaParts.push(d.specs['용량']);
  if (d.specs['규격']) metaParts.push(d.specs['규격'].slice(0, 25));
  const meta = '모델명: <span class="model-num">' + escapeHtml((d.model || '').split('_')[0] || d.model) + '</span> · ' + metaParts.join(' · ');

  let html = template;
  html = html.replace(/<!-- AI 카드 v0\.4\.[\d]+ \([\s\S]*?-->/,
    '<!-- AI 카드 v0.4.5 (' + pid + ' / ' + ((d.model || d.name).slice(0, 30)) + ') — daily-sync auto (' + family + ') -->\n<!-- 라이브: https://www.billyjo.co.kr/html/dh_prod/prod_view/' + pid + ' -->');
  html = html.replace(/<div class="name">[\s\S]*?<\/div>\s*<div class="meta">[\s\S]*?<\/div>/,
    '<div class="name">' + escapeHtml(d.name) + '</div>\n              <div class="meta">' + meta + '</div>');
  html = html.replace(/stroke="var\(--g-[\d-]+\)" stroke-width="6" stroke-linecap="round" stroke-dasharray="\d+ 165"/,
    'stroke="var(' + colorVarOf(overallLetter) + ')" stroke-width="6" stroke-linecap="round" stroke-dasharray="' + dasharray + ' 165"');
  html = html.replace(/fill="var\(--g-[\d-]+\)" style="font-family:'Pretendard',sans-serif;font-weight:700">[\w+]+/,
    'fill="var(' + colorVarOf(overallLetter) + ')" style="font-family:\'Pretendard\',sans-serif;font-weight:700">' + overallLetter);
  html = html.replace(/<div class="mgrid">[\s\S]*?<\/div>\s*<\/div>\s*\n\s*<!-- SLOT 3/,
    '<div class="mgrid">' +
      '<div class="m"><span class="ml">렌탈료</span><span class="grade-badge ' + classOf(priceLetter) + '">' + labelOf(priceLetter) + '<small>' + priceLetter + '</small></span></div>' +
      '<div class="m"><span class="ml">' + titles[0] + '</span><span class="grade-badge ' + classOf(perfLetter) + '">' + labelOf(perfLetter) + '<small>' + perfLetter + '</small></span></div>' +
      '<div class="m"><span class="ml">' + titles[1] + '</span><span class="grade-badge ' + classOf(hygieneLetter) + '">' + labelOf(hygieneLetter) + '<small>' + hygieneLetter + '</small></span></div>' +
      '<div class="m"><span class="ml">' + titles[2] + '</span><span class="grade-badge ' + classOf(convLetter) + '">' + labelOf(convLetter) + '<small>' + convLetter + '</small></span></div>' +
    '</div>\n          </div>\n\n          <!-- SLOT 3');
  html = html.replace(/<div class="specs">[\s\S]*?<\/div>\s*\n\s*<!-- SLOT 4/,
    '<div class="specs">\n            ' + specsHtml + '\n          </div>\n\n          <!-- SLOT 4');
  html = html.replace(/<div class="strengths">[\s\S]*?<\/div>/,
    '<div class="strengths">' + chips + '</div>');
  if (family === 'F15') {
    const foodPills = [
      d.specs['처리방식'], d.specs['처리용량'] || d.specs['용량'],
      d.specs['설치방식'] || d.specs['설치형태'], d.specs['탈취방식'],
    ].filter(Boolean).map((value) => '<span class="pill on">' + escapeHtml(value) + '</span>').join('');
    html = html.replace(
      /<div class="sec-t">기본정보 · 설치 형태<\/div>\s*<div class="pills">[\s\S]*?<\/div>/,
      '<div class="sec-t">기본정보 · 처리 방식</div>\n            <div class="pills">' +
        (foodPills || '<span class="pill on">음식물 처리기</span>') + '</div>'
    );
  }
  html = html.replace(/<div class="persona">[\s\S]*?<\/div>\s*\n\s*<\/div>\s*\n\s*<!-- SLOT 6/,
    '<div class="persona">\n              ' + personasHtml + '\n            </div>\n          </div>\n\n          <!-- SLOT 6');
  // v0.5.0: 앵커 주석 기반 정규식으로 step block 교체 — 비-탐욕 종료가 내부 <details>에서 끊기던 버그 차단.
  // template-base.html에는 <!-- step-N-start -->...<!-- step-N-end --> 구조.
  // {{STEP_N_TITLE}} placeholder도 함께 치환.
  [1, 2, 3].forEach((n, i) => {
    const stepLetter = i === 0 ? perfLetter : i === 1 ? hygieneLetter : convLetter;
    const block = stepBlock(n, titles[i], stepLetter, d.specs, family);
    html = html.replace(
      new RegExp('<!-- step-' + n + '-start -->[\\s\\S]*?<!-- step-' + n + '-end -->'),
      block
    );
    // {{STEP_N_TITLE}} placeholder 잔여물 제거 (replace 안 됐을 경우 안전망)
    html = html.replace(new RegExp('{{STEP_' + n + '_TITLE}}', 'g'), titles[i]);
  });

  return html;
}

(async () => {
  log('=== Daily Card Sync Start ===');
  log('CARDS_DIR: ' + CARDS_DIR);

  const browser = await chromium.launch({ headless: true });
  try {
    const allIds = await collectAllIds(browser);
    const existing = new Set(fs.readdirSync(CARDS_DIR).filter(f => f.endsWith('.html')).map(f => f.replace('.html', '')));
    const missingAll = allIds.filter(id => !existing.has(id));
    // 최근 등록(번호 큰) 순으로 상한만큼만 — 밀린 물량이 많아도 타임아웃 없이 며칠에 걸쳐 따라잡는다.
    const missing = missingAll
      .slice()
      .sort((a, b) => Number(b) - Number(a))
      .slice(0, MAX_NEW_PER_RUN);
    log('existing: ' + existing.size + ' / new: ' + missingAll.length +
        ' / this run: ' + missing.length + (missingAll.length > missing.length
          ? ' (남은 ' + (missingAll.length - missing.length) + '건은 다음 회차)' : ''));

    if (missing.length === 0) {
      log('No new products — nothing to do.');
      return;
    }

    log('Scraping ' + missing.length + ' new products...');
    const scraped = await scrapeNew(browser, missing);

    log('Loading template...');
    const template = fs.readFileSync(TEMPLATE_PATH, 'utf-8');

    // 안전 가드: 기존 cards/{pid}.html이 hero refined 마커("hero refined")를 포함하면
    // 절대 overwrite 안 함 (missing pid만 처리하므로 사실 발생 안 함 — 이중 안전망)
    let saved = 0, skipped = 0, protectedFiles = 0;
    for (const pid of Object.keys(scraped)) {
      const d = scraped[pid];
      if (d.error || !d.name) { skipped++; log('skip ' + pid + ': ' + (d.error || 'no name')); continue; }
      const outPath = path.join(CARDS_DIR, pid + '.html');
      if (fs.existsSync(outPath)) {
        const head = fs.readFileSync(outPath, 'utf-8').slice(0, 500);
        if (/hero refined/.test(head)) {
          protectedFiles++;
          log('protect refined: ' + pid);
          continue;
        }
      }
      const html = renderCard(pid, d, template);
      fs.writeFileSync(outPath, html);
      saved++;
    }
    log('protected: ' + protectedFiles);
    log('Saved: ' + saved + ' / Skipped: ' + skipped);
    log('=== Done ===');
  } finally {
    await browser.close();
  }
})().catch(e => { log('FATAL: ' + e.message); process.exit(1); });
