import { chromium } from 'playwright';

/** 四种状态冒烟：确认创建态不调 getConfig/getData、配置态预览走 getPreviewData、全屏强制深色 */
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1180, height: 700 },
  ignoreHTTPSErrors: true,
  locale: 'zh-CN',
});

for (const state of ['create', 'config', 'view', 'fullscreen']) {
  const page = await context.newPage();
  const errors = [];
  const warns = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => {
    if (msg.type() === 'warning' && msg.text().includes('[插件]')) warns.push(msg.text());
  });

  await page.goto(`https://localhost:4173/?mock=${state}`, { waitUntil: 'load' });
  await page.waitForSelector('.pt tbody tr', { timeout: 20000 });
  await page.waitForTimeout(900);
  await page.addStyleTag({ content: '.devbar{display:none!important}' });

  const info = await page.evaluate(() => ({
    rows: document.querySelectorAll('.pt tbody tr').length,
    panel: Boolean(document.querySelector('.panel')),
    panelWidth: document.querySelector('.panel')
      ? Math.round(document.querySelector('.panel').getBoundingClientRect().width)
      : 0,
    dark: document.querySelector('.app')?.classList.contains('theme-dark'),
    transparent: document.documentElement.classList.contains('fullscreen-transparent'),
  }));
  console.log(state, JSON.stringify(info), 'errors:', errors.length ? errors.join(' | ') : '无', 'warns:', warns.length ? warns.join(' | ') : '无');
  if (state === 'config' || state === 'fullscreen') {
    await page.screenshot({ path: `.shots/ui/smoke-${state}.png` });
  }
  await page.close();
}

await browser.close();
