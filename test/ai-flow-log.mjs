import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

async function checkPendingReuse(pending) {
  const bundle = await build({
    stdin: { contents: "export { scan } from './src/content.js';", resolveDir: process.cwd() },
    bundle: true, format: 'iife', globalName: 'flow', write: false,
  });
  const browser = await chromium.launch(process.env.CHROME
    ? { executablePath: process.env.CHROME } : { channel: 'chromium' });
  try {
    const page = await browser.newPage();
    const link = '<section><a class="store-badge" data-track="store" href="/page/mlink?store=appstore">'
      + '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7"/></svg></a></section>';
    await page.route('https://example.com/**', (route) => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><html lang="ko"><body>' + link + link + '</body></html>',
    }));
    await page.addInitScript((holdDecode) => {
      window.aiTables = [];
      window.inferMessages = [];
      if (holdDecode) {
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = async function () {
          if (this.src.startsWith('data:image/svg+xml,') && !window.releaseDecode) {
            await new Promise((resolve) => { window.releaseDecode = resolve; });
          }
          return decode.call(this);
        };
      }
      let detailGroup = false;
      const group = console.groupCollapsed.bind(console);
      const table = console.table.bind(console);
      const end = console.groupEnd.bind(console);
      console.groupCollapsed = (title, ...args) => {
        detailGroup = title === '[FocusBridge AI] 응답 결과';
        group(title, ...args);
      };
      console.table = (rows, ...args) => {
        if (detailGroup) aiTables.push(rows.map((row) => ({ ...row })));
        table(rows, ...args);
      };
      console.groupEnd = () => { detailGroup = false; end(); };
      window.chrome = { runtime: { id: 'test-extension', sendMessage: async (message) => {
        if (message.type === 'focusbridge:previous:lookup') return { ok: true, records: [] };
        if (message.type === 'focusbridge:ai:infer') {
          inferMessages.push(message);
          return new Promise((resolve) => {
            window.releaseInference = () => resolve({ status: 'ok', model: 'gemini-3.5-flash-lite',
              httpStatus: 200, requestCount: inferMessages.length,
              results: message.items.map(({ payload }) => ({ requestId: payload.requestId, label: '포털 열기' })) });
          });
        }
        if (message.type === 'focusbridge:ai:save') return { results: message.ids.map((requestId) => ({ requestId, status: 'saved' })) };
        return { images: [], status: 'capture-disabled' };
      } } };
    }, pending === 'image preparation');
    await page.goto('https://example.com/first-log');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    if (pending === 'image preparation') {
      await page.waitForFunction(() => typeof window.releaseDecode === 'function');
      await page.evaluate(async () => { await flow.scan(); releaseDecode(); });
    }
    await page.waitForFunction(() => typeof releaseInference === 'function');
    assert.equal(await page.evaluate(() => aiTables.length), 0);

    if (pending === 'API response') await page.evaluate(async () => { await flow.scan(); });
    await page.evaluate(() => releaseInference());
    await page.waitForFunction(() => window.__focusBridge?.report.length === 2
      && __focusBridge.report.every((row) => row.aiReused === true && row.labelApplied)
      && aiTables.length > 0);
    const first = await page.evaluate(() => ({ tables: aiTables, requests: inferMessages.length,
      images: inferMessages[0].items.filter((item) => item.image).length,
      storage: __focusBridge.report.map((row) => row.aiStorage) }));
    assert.equal(first.requests, 1);
    assert.equal(first.images, 1);
    assert.deepEqual(first.storage, ['ineligible', 'ineligible']);
    assert.equal(first.tables.length, 1);
    assert.equal(first.tables[0].length, 1);
    assert.equal(first.tables[0][0].imageSource, 'svg');
    assert.equal(first.tables[0][0].reused, true);
    assert.equal(first.tables[0][0].requests, 1);
    assert.equal(first.tables[0][0].label, '포털 열기');

    await page.evaluate(async () => { await flow.scan(); });
    await page.waitForFunction(() => __focusBridge.report.every((row) => row.aiReused === true && row.labelApplied));
    assert.equal(await page.evaluate(() => aiTables.length), 1);
    assert.equal(await page.evaluate(() => inferMessages.length), 1);
  } finally { await browser.close(); }
}

for (const pending of ['image preparation', 'API response']) {
  test(`a newer scan reuses pending ${pending} and logs the image source once`, () => checkPendingReuse(pending));
}

test('animated SVGs do not delay AI and a changed destination rejects the old label', async () => {
  const bundle = await build({ entryPoints: ['src/content.js'], bundle: true, format: 'iife', write: false });
  const browser = await chromium.launch(process.env.CHROME
    ? { executablePath: process.env.CHROME } : { channel: 'chromium' });
  try {
    const page = await browser.newPage();
    await page.route('https://example.com/**', (route) => route.fulfill({
      contentType: 'text/html', body: `<!doctype html><main>
        <a id="widget" href="/widget?mode=first"><svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
          <defs><clipPath id="__lottie_element_1"><rect width="20" height="20"/></clipPath></defs>
          <g><path d="M 1 1 H 10 V 10 H 1 Z"/></g></svg></a></main>`,
    }));
    await page.addInitScript(() => {
      window.requests = [];
      window.saves = [];
      window.chrome = { runtime: { id: 'test-extension', async sendMessage(message) {
        if (message.type === 'focusbridge:previous:lookup') {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { ok: true, records: [] };
        }
        if (message.type === 'focusbridge:ai:infer') return new Promise((resolve) => requests.push({
          message,
          reply(label) {
            resolve({ status: 'ok', results: message.items.map(({ payload }) => ({ requestId: payload.requestId, label })) });
          },
        }));
        if (message.type === 'focusbridge:ai:save') saves.push(message);
        if (message.type === 'focusbridge:ai:capture-icons') {
          const screenshot = document.createElement('canvas');
          screenshot.width = screenshot.height = 4;
          const png = screenshot.toDataURL().split(',')[1];
          return { status: 'captured', images: message.rects.map(() => png) };
        }
        return { images: [] };
      } } };
    });
    await page.goto('https://example.com/animated');
    await page.evaluate(() => {
      window.framesDrawn = 0;
      window.animation = setInterval(() => {
        const frame = ++framesDrawn;
        const group = document.querySelector('#widget g');
        group.setAttribute('transform', `translate(${frame % 5} 0)`);
        group.style.display = frame % 2 ? 'none' : 'block';
        group.querySelector('path').setAttribute('d', `M 1 1 H 10 V ${(10 + frame / 1000).toFixed(3)} H 1 Z`);
      }, 30);
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.waitForFunction(() => requests.length === 1 && framesDrawn >= 10);
    assert.match(await page.evaluate(() => requests[0].message.items[0].image), /^iVBORw0KGgo/);
    assert.equal(await page.evaluate(() => requests[0].message.items[0].fingerprint?.eligible), true);
    await page.evaluate(() => requests[0].reply('첫 번째 기능'));
    await page.waitForFunction(() => document.querySelector('#widget').getAttribute('aria-label') === '첫 번째 기능');
    assert.equal(await page.evaluate(() => saves.length), 0);

    await page.evaluate(() => document.querySelector('#widget').setAttribute('href', '/widget?mode=second'));
    await page.waitForFunction(() => requests.length === 2);
    await page.evaluate(() => {
      document.querySelector('#widget').setAttribute('href', '/widget?mode=third');
      requests[1].reply('이전 주소의 기능');
    });
    await page.waitForFunction(() => requests.length === 3);
    assert.equal(await page.locator('#widget').getAttribute('aria-label'), null);
    await page.evaluate(() => requests[2].reply('현재 주소의 기능'));
    await page.waitForFunction(() => document.querySelector('#widget').getAttribute('aria-label') === '현재 주소의 기능');

    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', `<section id="tools"><button id="glyph-only">
        <svg aria-hidden="true" width="20" height="20"><defs><clipPath id="__lottie_element_2">
          <rect width="20" height="20"/></clipPath></defs><path d="M 0 0 H 10 V 10 Z"/></svg></button></section>`);
    });
    await page.waitForFunction(() => requests.length === 4);
    assert.deepEqual(await page.evaluate(() => requests[3].message.items.map(({ payload }) => payload.attributes.id)), ['glyph-only']);
    await page.evaluate(() => requests[3].reply('도형 기능'));
    await page.waitForFunction(() => document.querySelector('#glyph-only').getAttribute('aria-label') === '도형 기능');
    await page.evaluate(() => {
      window.framesBeforeGlyphChange = framesDrawn;
      document.querySelector('#glyph-only path').setAttribute('d', 'M 1 1 H 18 V 18 H 1 Z');
    });
    await page.waitForFunction(() => requests.length === 5 && framesDrawn > framesBeforeGlyphChange);
    assert.deepEqual(await page.evaluate(() => requests[4].message.items.map(({ payload }) => payload.attributes.id)), ['glyph-only']);
    await page.evaluate(() => requests[4].reply('새 도형 기능'));
    await page.waitForFunction(() => document.querySelector('#glyph-only').getAttribute('aria-label') === '새 도형 기능');
    assert.equal(await page.locator('#widget').getAttribute('aria-label'), '현재 주소의 기능');
  } finally { await browser.close(); }
});

test('continuous carousel changes leave stable AI results usable and reject replaced banner images', async () => {
  const bundle = await build({ entryPoints: ['src/content.js'], bundle: true, format: 'iife', write: false });
  const browser = await chromium.launch(process.env.CHROME
    ? { executablePath: process.env.CHROME } : { channel: 'chromium' });
  try {
    const page = await browser.newPage();
    await page.route('https://example.com/carousel', (route) => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><main><div id="slides"></div><section id="controls"></section></main>',
    }));
    await page.route('https://example.com/visual.png?*', (route) => route.fulfill({
      contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64'),
    }));
    await page.addInitScript(() => {
      window.requests = [];
      window.saves = [];
      window.chrome = { runtime: { id: 'test-extension', async sendMessage(message) {
        if (message.type === 'focusbridge:previous:lookup') {
          await new Promise((resolve) => setTimeout(resolve, 80));
          return { ok: true, records: [] };
        }
        if (message.type === 'focusbridge:ai:infer') return new Promise((resolve) => requests.push({
          message,
          reply(labels) {
            resolve({ status: 'ok', results: message.items.map(({ payload }) => ({
              requestId: payload.requestId, label: labels[payload.attributes.id],
            })) });
          },
        }));
        if (message.type === 'focusbridge:ai:save') return new Promise((resolve) => saves.push(() =>
          resolve({ status: 'ok', results: message.ids.map((requestId) => ({ requestId, status: 'saved' })) })));
        return { images: [] };
      } } };
    });
    await page.goto('https://example.com/carousel');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.waitForFunction(() => window.__focusBridge?.report.length === 0);
    await page.evaluate(() => {
      document.querySelector('#controls').innerHTML = '<a id="widget" href="/widget"><svg aria-hidden="true" width="20" height="20"><path d="M 0 0 H 12 V 12 Z"/></svg></a>';
      const carousel = document.querySelector('#slides');
      carousel.innerHTML = '<canvas></canvas><a id="feature" href="/article"><img src="/visual.png?edition=one" alt="" width="140" height="35"></a>';
      window.step = 0;
      window.oldLabelApplied = false;
      setInterval(() => { carousel.dataset.slide = ++step; }, 30);
      const banner = document.querySelector('#feature');
      new MutationObserver((records) => {
        oldLabelApplied ||= banner.getAttribute('aria-label') === '이전 배너 카드'
          || records.some(({ oldValue }) => oldValue === '이전 배너 카드');
      }).observe(banner, { attributeFilter: ['aria-label'], attributeOldValue: true });
    });
    await page.waitForFunction(() => requests.length === 1, null, { timeout: 8000 });
    const first = await page.evaluate(() => requests[0].message.items.map(({ payload, fingerprint }) => ({ id: payload.attributes.id, fingerprint: Boolean(fingerprint) })));
    assert.deepEqual(first, [{ id: 'feature', fingerprint: false }, { id: 'widget', fingerprint: true }]);
    await page.evaluate(() => {
      document.querySelector('#feature img').src = '/visual.png?edition=two';
      requests[0].reply({ feature: '이전 배너 카드', widget: '사용 도구 열기' });
    });
    await page.waitForFunction(() => document.querySelector('#widget').getAttribute('aria-label') === '사용 도구 열기');
    assert.equal(await page.evaluate(() => oldLabelApplied), false);
    await page.waitForFunction(() => requests.length === 2);
    assert.deepEqual(await page.evaluate(() => requests[1].message.items.map(({ payload }) => payload.attributes.id)), ['feature']);
    await page.evaluate(() => {
      window.stepBeforeReply = step;
      requests[1].reply({ feature: '현재 배너 카드' });
    });
    await page.waitForFunction(() => step > stepBeforeReply
      && document.querySelector('#feature').getAttribute('aria-label') === '현재 배너 카드');
    assert.equal(await page.evaluate(() => oldLabelApplied), false);
    assert.equal(await page.evaluate(() => saves.length), 1);
    await page.evaluate(() => saves[0]());
  } finally { await browser.close(); }
});

test('carousel banners get a fallback, throttle automatic requests and prioritize user navigation', async () => {
  const bundle = await build({ entryPoints: ['src/content.js'], bundle: true, format: 'iife', write: false });
  const browser = await chromium.launch(process.env.CHROME
    ? { executablePath: process.env.CHROME } : { channel: 'chromium' });
  try {
    const page = await browser.newPage();
    const ids = ['sale', 'books', 'travel', 'food'];
    await page.route('https://example.com/slides', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: `<!doctype html><main><style>
        .hero { width: 300px; height: 120px; overflow: hidden; position: relative; }
        .swiper-slide { position: absolute; left: 100%; }
        .swiper-slide-active { left: 0; }
        .swiper-slide a { display: block; width: 0; height: 0; }
        [data-carousel-next] { position: absolute; bottom: 0; }
        </style><section><a id="widget" href="/widget"><svg aria-hidden="true" width="20" height="20">
        <rect width="20" height="20"/></svg></a></section><div class="hero"><div class="swiper-wrapper">
        ${ids.map((id, index) => `<div class="swiper-slide${index === 0 ? ' swiper-slide-active' : ''}">
          <a id="${id}" href="/offers/${id}"><img src="/slide.png?offer=${id}" width="300" height="80" alt=""></a></div>`).join('')}
        </div><button data-carousel-next>다음</button></div></main>`,
    }));
    await page.route('https://example.com/slide.png?*', (route) => route.fulfill({
      contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64'),
    }));
    await page.addInitScript(() => {
      window.now = Date.now();
      Date.now = () => now;
      window.requests = [];
      window.chrome = { runtime: { id: 'test-extension', async sendMessage(message) {
        if (message.type === 'focusbridge:previous:lookup') return { ok: true, records: [] };
        if (message.type === 'focusbridge:ai:infer') return new Promise((resolve) => requests.push({
          ids: message.items.map(({ payload }) => payload.attributes.id),
          reply() {
            resolve({ status: 'ok', results: message.items.map(({ payload }) => ({
              requestId: payload.requestId, label: `${payload.attributes.id} 안내`,
            })) });
          },
        }));
        if (message.type === 'focusbridge:ai:save') return { results: [] };
        return { images: [] };
      } } };
    });
    await page.goto('https://example.com/slides');
    await page.evaluate(() => {
      window.showSlide = (id) => {
        document.querySelector('.swiper-slide-active').classList.remove('swiper-slide-active');
        document.getElementById(id).parentElement.classList.add('swiper-slide-active');
      };
      document.querySelector('[data-carousel-next]').addEventListener('click', () => showSlide('food'));
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const requestIds = () => page.evaluate(() => requests.map((request) => request.ids));
    const activate = (id) => page.evaluate((id) => showSlide(id), id);
    const waitForDeferred = (id) => page.waitForFunction((id) => __focusBridge?.report.some((row) =>
      row.context.id === id && row.aiStatus === 'carousel-deferred'), id);
    const reply = (index) => page.evaluate((index) => requests[index].reply(), index);

    await page.waitForFunction(() => requests.length === 1);
    assert.deepEqual(await requestIds(), [['widget', 'sale']]);
    assert.equal(await page.locator('#sale').getAttribute('aria-label'), '배너 이미지 1');
    await reply(0);
    await page.waitForFunction(() => document.querySelector('#sale').getAttribute('aria-label') === 'sale 안내');

    await activate('books');
    await waitForDeferred('books');
    await activate('travel');
    await waitForDeferred('travel');
    assert.equal(await page.locator('#travel').getAttribute('aria-label'), '배너 이미지 3');
    assert.deepEqual(await requestIds(), [['widget', 'sale']]);

    await page.evaluate(() => {
      now += 15001;
      document.querySelector('.hero').dataset.refresh = '1';
    });
    await page.waitForFunction(() => requests.length === 2);
    assert.deepEqual((await requestIds())[1], ['travel']);
    await reply(1);
    await page.waitForFunction(() => document.querySelector('#travel').getAttribute('aria-label') === 'travel 안내');

    await page.getByRole('button', { name: '다음' }).click();
    await page.waitForFunction(() => requests.length === 3);
    assert.deepEqual((await requestIds())[2], ['food']);
    await reply(2);
    await page.waitForFunction(() => document.querySelector('#food').getAttribute('aria-label') === 'food 안내');

    await activate('books');
    await waitForDeferred('books');
    await page.locator('#books').focus();
    await page.waitForFunction(() => requests.length === 4);
    assert.deepEqual((await requestIds())[3], ['books']);
    await reply(3);
    await page.waitForFunction(() => document.querySelector('#books').getAttribute('aria-label') === 'books 안내');

    await activate('sale');
    await page.waitForFunction(() => __focusBridge?.report.some((row) => row.context.id === 'sale'
      && row.aiReused === true && row.labelApplied));
    assert.equal((await requestIds()).length, 4);
  } finally { await browser.close(); }
});
