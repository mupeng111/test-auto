import { chromium } from 'patchright';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFile } from 'child_process';

/* localStorage 超 45000 字节自动 gzip+base64 打包，注入时自动解压 */
function packSecretValue(jsonStr) {
  const rawBytes = Buffer.byteLength(jsonStr);
  if (rawBytes <= 45000) return { value: jsonStr, compressed: false, bytes: rawBytes, rawBytes };
  const packed = 'GZIP1:' + zlib.gzipSync(Buffer.from(jsonStr, 'utf8')).toString('base64');
  return { value: packed, compressed: true, bytes: Buffer.byteLength(packed), rawBytes };
}

function unpackSecretValue(str) {
  if (typeof str === 'string' && str.startsWith('GZIP1:')) {
    return zlib.gunzipSync(Buffer.from(str.slice(6), 'base64')).toString('utf8');
  }
  return str;
}

// 基础配置
const PROXY_SERVER = process.env.PROXY_SERVER || '';
const AXENT_COOKIES = process.env.AXENT_COOKIES || '';
const AXENT_LOCAL_STORAGE = process.env.AXENT_LOCAL_STORAGE || '';
const DISCORD_COOKIES = process.env.DISCORD_COOKIES || '';
const DISCORD_LOCAL_STORAGE = process.env.DISCORD_LOCAL_STORAGE || '';

const CLAIM_URL = 'https://app.axenthost.com/claim';
const MAX_ATTEMPTS = 2;
const SCREENSHOT_DIR = 'screenshots';
if (!fs.existsSync(SCREENSHOT_DIR)) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

let freshAuthJson = null;
let latestKnownBalance = null;
let reloginTried = false;
let discordVisited = false;
let lastTurnstileInvisible = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

// 探测出口 IP 真实时区（通过 OS 环境变量 TZ 传入，避免 CDP 时区覆写）
let egressGeoCache = null;
async function detectEgressGeo() {
  if (egressGeoCache) return egressGeoCache;
  egressGeoCache = { timezone: null, country: null };
  if (!PROXY_SERVER) return egressGeoCache;
  const proxyArg = PROXY_SERVER.replace(/^socks5:/, 'socks5h:');
  for (const u of ['http://ip-api.com/json/?fields=status,timezone,countryCode', 'https://ipapi.co/json/']) {
    try {
      const out = await new Promise((resolve, reject) => {
        execFile('curl', ['-s', '-m', '10', '--proxy', proxyArg, u], (err, stdout) => (err ? reject(err) : resolve(stdout)));
      });
      const j = JSON.parse(out);
      const tz = j.timezone || j.time_zone;
      if (tz) {
        egressGeoCache = { timezone: tz, country: j.countryCode || j.country_code || null };
        console.log(`[geo] egress timezone=${tz} country=${egressGeoCache.country || '?'}`);
        return egressGeoCache;
      }
    } catch {}
  }
  return egressGeoCache;
}

// 仅在异常/超时场景调用，减少冗余制品
async function takeScreenshot(page, name) {
  try {
    const filePath = path.join(SCREENSHOT_DIR, `${Date.now()}-${name}.png`);
    await page.screenshot({ path: filePath, fullPage: true });
    console.log(`[screenshot] ${filePath}`);
  } catch {}
}

// 清理全屏插页广告与遮挡弹窗
async function dismissAdModals(page) {
  try {
    const closeSelectors = [
      '#dismiss-button',
      '[id*="dismiss-button"]',
      '[aria-label="Close ad"]',
      '.google-ad-close',
      'button:has-text("Close")',
      '[aria-label="Close"]',
    ];
    for (const sel of closeSelectors) {
      const loc = page.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0 && await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: 1500, force: true }).catch(() => {});
        await sleep(400);
      }
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.evaluate(() => {
      if (window.location.hash.includes('google_vignette')) {
        history.replaceState(null, '', window.location.pathname);
      }
      const vw = window.innerWidth, vh = window.innerHeight;
      for (const el of Array.from(document.querySelectorAll('iframe, div, ins.adsbygoogle'))) {
        const r = el.getBoundingClientRect();
        const id = el.id || '';
        const src = el.tagName === 'IFRAME' ? (el.getAttribute('src') || '') : '';
        const isAd = id.includes('aswift') || id.includes('google_ads') || src.includes('google') || src.includes('doubleclick') || el.classList.contains('adsbygoogle');
        if (isAd && (r.width >= vw * 0.8 || r.height >= vh * 0.8 || id.includes('vignette'))) {
          el.remove();
        }
      }
      document.body.style.overflow = 'auto';
    }).catch(() => {});
  } catch {}
}

// 工具函数：提取令牌与余额
function extractTokenFromAuthJson(authStr) {
  if (!authStr) return '';
  try {
    const a = JSON.parse(authStr);
    const t = a?.token;
    return typeof t === 'string' ? t : String(t?.token || t?.accessToken || a?.accessToken || '');
  } catch {
    return '';
  }
}

function extractCreditsFromJson(j) {
  if (!j || typeof j !== 'object') return null;
  for (const c of [j.credits, j.balance, j.coins, j.user?.credits, j.data?.credits, j.data?.balance]) {
    if (typeof c === 'number' && !Number.isNaN(c)) return c;
    if (typeof c === 'string' && /^\d+(?:\.\d+)?$/.test(c.trim())) return Number(c.trim());
  }
  return null;
}

function storedAuthInfo() {
  try {
    if (!AXENT_LOCAL_STORAGE) return { exp: null, accessToken: '' };
    const storage = JSON.parse(unpackSecretValue(AXENT_LOCAL_STORAGE));
    const auth = storage.auth ? JSON.parse(storage.auth) : null;
    const exp = auth?.token?.expiresAt ? Date.parse(auth.token.expiresAt) : NaN;
    return {
      exp: Number.isNaN(exp) ? null : exp,
      accessToken: extractTokenFromAuthJson(storage.auth || ''),
    };
  } catch {
    return { exp: null, accessToken: '' };
  }
}

function getCleanDiscordToken() {
  if (!DISCORD_LOCAL_STORAGE) return '';
  const raw = unpackSecretValue(DISCORD_LOCAL_STORAGE).trim();
  try {
    const storage = JSON.parse(raw);
    if (typeof storage === 'string') return storage.replace(/^"+|"+$/g, '').trim();
    const tok = storage.token || storage.tokens || '';
    return String(tok).replace(/\\"/g, '"').replace(/^"+|"+$/g, '').trim();
  } catch {
    return raw.replace(/^"+|"+$/g, '').trim();
  }
}

// 启动 Patchright 持久化隐身会话（viewport: null + 无 addInitScript + 无 route 拦截）
async function createStealthSession(label) {
  const geo = await detectEgressGeo();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `axent-${label}-`));
  const launchOpts = {
    headless: false,
    viewport: null,
    env: { ...process.env, ...(geo.timezone ? { TZ: geo.timezone } : {}) },
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1920,1080', '--lang=en-US'],
  };
  if (PROXY_SERVER) launchOpts.proxy = { server: PROXY_SERVER };

  let context;
  let browserKind = 'chromium (bundled)';
  try {
    context = await chromium.launchPersistentContext(userDataDir, { ...launchOpts, channel: 'chrome' });
    browserKind = 'chrome (system)';
  } catch {
    context = await chromium.launchPersistentContext(userDataDir, launchOpts);
  }
  console.log(`[browser:${label}] launched ${browserKind} (patchright stealth)`);

  return {
    context,
    async close() {
      await context.close().catch(() => {});
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

// 通过访问同源 /robots.txt 一次性原生写入 localStorage
async function seedOriginStorage(context, origin, items) {
  if (!items || Object.keys(items).length === 0) return;
  const page = await context.newPage();
  try {
    await page.goto(`${origin}/robots.txt`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.evaluate((entries) => {
      for (const [k, v] of Object.entries(entries)) {
        try { window.localStorage.setItem(k, v); } catch {}
      }
    }, items);
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
  }
}

// 创建带 AxentHost 登录态的主会话
async function buildMainSession(overrideAxentCookies = null) {
  const session = await createStealthSession('main');
  const { context } = session;

  if (overrideAxentCookies && overrideAxentCookies.length > 0) {
    await context.addCookies(overrideAxentCookies);
  } else if (AXENT_COOKIES) {
    try {
      const parsed = JSON.parse(AXENT_COOKIES);
      const cfCookieName = /^(cf_clearance|__cf_bm|__cflb|__cfruid|cf_chl_|cf_ob_|cf_use_ob)/;
      const cookies = parsed
        .filter((item) => {
          const host = (item.domain || '').replace(/^\./, '').toLowerCase();
          return host !== 'cloudflare.com' && !host.endsWith('.cloudflare.com') && !cfCookieName.test(item.name || '');
        })
        .map((item) => ({
          name: item.name,
          value: item.value,
          domain: item.domain,
          path: item.path || '/',
          expires: item.expirationDate || item.expires || -1,
          httpOnly: item.httpOnly || false,
          secure: item.secure || false,
          sameSite: ['Strict', 'Lax', 'None'].includes(item.sameSite) ? item.sameSite : 'Lax',
        }));
      if (cookies.length > 0) await context.addCookies(cookies);
    } catch (e) {
      console.error('[auth] failed to parse AXENT_COOKIES:', e.message);
    }
  }

  if (AXENT_LOCAL_STORAGE || freshAuthJson) {
    try {
      const storage = AXENT_LOCAL_STORAGE ? JSON.parse(unpackSecretValue(AXENT_LOCAL_STORAGE)) : {};
      if (freshAuthJson) storage.auth = freshAuthJson;
      await seedOriginStorage(context, 'https://app.axenthost.com', storage);
    } catch (e) {
      console.error('[auth] failed to seed AXENT_LOCAL_STORAGE:', e.message);
    }
  }
  console.log('[auth] session seeded natively');
  return session;
}

// 导出 Discord 与 Axent 凭据（含防毒校验）
async function exportDiscordState(context) {
  if (!discordVisited) return false;
  try {
    const state = await context.storageState();
    const origin = (state.origins || []).find((o) => o.origin === 'https://discord.com');
    const keep = {};
    for (const i of origin?.localStorage || []) {
      if (i.name === 'token' || i.name === 'tokens') keep[i.name] = i.value;
    }
    const cleanTok = getCleanDiscordToken();
    if (!keep.token && cleanTok) keep.token = `"${cleanTok}"`;

    const discordCookies = (await context.cookies())
      .filter((c) => {
        const host = (c.domain || '').replace(/^\./, '').toLowerCase();
        return host === 'discord.com' || host.endsWith('.discord.com');
      })
      .map((c) => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path,
        expirationDate: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
      }));

    if (keep.token) {
      if (discordCookies.length > 0) fs.writeFileSync('fresh-discord-cookies.json', JSON.stringify(discordCookies));
      const packed = packSecretValue(JSON.stringify(keep));
      fs.writeFileSync('fresh-discord-localstorage.json', packed.value);
      console.log(`[relogin] saved discord state (storage: ${packed.bytes}B, cookies: ${discordCookies.length})`);
      return true;
    }
  } catch (e) {
    console.error('[relogin] failed to export discord state:', e.message);
  }
  return false;
}

async function exportFreshState(context) {
  await exportDiscordState(context).catch(() => {});
  try {
    const freshCookies = (await context.cookies())
      .filter((c) => {
        const host = (c.domain || '').replace(/^\./, '').toLowerCase();
        return host === 'axenthost.com' || host.endsWith('.axenthost.com');
      })
      .map((c) => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path,
        expirationDate: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
      }));

    const state = await context.storageState();
    const axentOrigin = (state.origins || []).find((o) => o.origin === 'https://app.axenthost.com');
    const freshStorage = {};
    for (const item of axentOrigin?.localStorage || []) {
      const k = item.name;
      const v = item.value || '';
      const isJunk = k !== 'auth' && (
        v.length > 5000 ||
        /^(_|id5|33across|arcspan|nitro|au\/|BT_|pbjs|cto_|apstag|aps:|captify|idl_env|panorama|ntv|bb_uuid)/.test(k) ||
        /(criteo|liveramp|openx|history)/.test(k)
      );
      if (!isJunk) freshStorage[k] = v;
    }
    if (freshAuthJson) freshStorage.auth = freshAuthJson;

    if (freshStorage.auth) {
      const cookiesJson = JSON.stringify(freshCookies);
      const storagePacked = packSecretValue(JSON.stringify(freshStorage));
      fs.writeFileSync('fresh-cookies.json', cookiesJson);
      fs.writeFileSync('fresh-localstorage.json', storagePacked.value);
      console.log(`[auth] saved fresh session (storage: ${storagePacked.bytes}B, cookies: ${Buffer.byteLength(cookiesJson)}B)`);
      return true;
    }
  } catch (e) {
    console.error('[auth] failed to export state:', e.message);
  }
  return false;
}

// 隔离持久化配置走 Discord OAuth 换新 24h 令牌（保留白屏自愈与诊断日志）
async function reloginViaDiscord() {
  const { exp: prevExp, accessToken: prevAccessToken } = storedAuthInfo();
  const reloginSession = await createStealthSession('relogin');
  const { context: reloginContext } = reloginSession;

  if (DISCORD_COOKIES) {
    try {
      const cookies = JSON.parse(DISCORD_COOKIES)
        .filter((item) => (item.domain || '').replace(/^\./, '').toLowerCase().endsWith('discord.com'))
        .map((item) => ({
          name: item.name, value: item.value, domain: item.domain, path: item.path || '/',
          expires: item.expirationDate || item.expires || -1,
          httpOnly: item.httpOnly || false, secure: item.secure || false,
          sameSite: ['Strict', 'Lax', 'None'].includes(item.sameSite) ? item.sameSite : 'Lax',
        }));
      if (cookies.length > 0) await reloginContext.addCookies(cookies);
    } catch (e) {
      console.error('[relogin] failed to parse DISCORD_COOKIES:', e.message);
    }
  }

  const cleanTok = getCleanDiscordToken();
  if (cleanTok) {
    await seedOriginStorage(reloginContext, 'https://discord.com', { token: `"${cleanTok}"` });
  }

  const page = await reloginContext.newPage();

  page.on('response', async (res) => {
    const u = res.url();
    const status = res.status();
    if (u.includes('discord.com/oauth2/authorize') && status !== 200) {
      console.log(`[relogin:doc] ${status} ${u.slice(0, 90)}`);
    } else if ((u.includes('api.axenthost.com/') || u.includes('discord.com/api/v9/oauth2/authorize')) && status >= 400) {
      const body = (await res.text().catch(() => '')).slice(0, 180);
      console.log(`[relogin:http] ${status} ${u.slice(0, 90)} ${body}`);
    } else if (u.includes('discord.com/api/v9/users/@me') && status === 401) {
      console.log(`[relogin:api] 401 ${u.slice(0, 90)}`);
    }
  });

  page.on('requestfailed', (req) => {
    const u = req.url();
    const err = req.failure()?.errorText || '';
    if (err.includes('ERR_ABORTED')) return;
    if (u.includes('discord.com') || u.includes('axenthost.com')) {
      console.log(`[relogin:fail] ${u.slice(0, 95)} ${err}`);
    }
  });

  try {
    console.log('[relogin] starting Discord OAuth in isolated profile...');
    await page.goto('https://app.axenthost.com/login', { waitUntil: 'domcontentloaded', timeout: 60000 });

    let loginBtn = null;
    for (let i = 0; i < 15; i++) {
      const btn = page.locator('button:has-text("Discord"), a:has-text("Discord")').first();
      if ((await btn.count().catch(() => 0)) > 0 && await btn.isVisible().catch(() => false)) {
        loginBtn = btn;
        break;
      }
      await sleep(2000);
    }
    if (!loginBtn) {
      await takeScreenshot(page, 'relogin-no-discord-button');
      return { ok: false, reason: 'relogin-button-not-found', url: page.url() };
    }

    await loginBtn.click();
    await page.waitForURL(/discord\.com/, { timeout: 45000 }).catch(() => {});

    if (page.url().includes('discord.com')) {
      discordVisited = true;
      let oauthPostFired = false;
      let blankReloads = 0;
      page.on('request', (req) => {
        if (req.url().includes('discord.com/api/v9/oauth2/authorize') && req.method() === 'POST') {
          oauthPostFired = true;
        }
      });

      let approved = false;
      for (let i = 0; i < 20; i++) {
        await sleep(2000);
        if (!page.url().includes('discord.com')) { approved = true; break; }

        const hasLoginForm = (await page.locator('input[name="email"], input[type="email"], input[type="password"]').count().catch(() => 0)) > 0;
        if (hasLoginForm) {
          await takeScreenshot(page, 'relogin-discord-session-dead');
          return { ok: false, reason: 'discord-session-expired' };
        }
        if (oauthPostFired) continue;

        // 保留白屏自动重载自愈（应对代理偶发丢包导致 JS 未加载）
        const textLen = await page.evaluate(() => (document.body?.innerText || '').trim().length).catch(() => 0);
        if (textLen === 0 && (i === 4 || i === 10) && blankReloads < 2) {
          blankReloads++;
          console.log(`[relogin] discord page blank after ${(i + 1) * 2}s, reloading (#${blankReloads})...`);
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          continue;
        }

        await page.evaluate(() => {
          document.querySelectorAll('[class*="scroller"], [class*="content"], main, div').forEach((el) => {
            if (el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
          });
          window.scrollTo(0, document.body.scrollHeight);
        }).catch(() => {});
        await sleep(400);

        const authBtn = page.locator(
          'button:has-text("Authorise"), button:has-text("Authorize"), button:has-text("授权"), button:has-text("授權")'
        ).last();
        if ((await authBtn.count().catch(() => 0)) > 0 && await authBtn.isVisible().catch(() => false)) {
          if (!(await authBtn.isEnabled().catch(() => false))) continue;
          await authBtn.scrollIntoViewIfNeeded().catch(() => {});
          await authBtn.click({ timeout: 5000 }).catch(() => {});
          console.log('[relogin] clicked OAuth approve button');
          await page.waitForURL((u) => !u.href.includes('discord.com'), { timeout: 15000 }).catch(() => {});
          if (!page.url().includes('discord.com')) { approved = true; break; }
        }
      }

      if (!approved && page.url().includes('discord.com')) {
        await takeScreenshot(page, 'relogin-no-authorize-button');
        return { ok: false, reason: 'authorize-button-not-found', url: page.url() };
      }
    }

    await page.waitForURL(/app\.axenthost\.com/, { timeout: 45000 }).catch(() => {});
    for (let i = 0; i < 15; i++) {
      await sleep(2000);
      const authJson = await page.evaluate(() => window.localStorage.getItem('auth')).catch(() => null);
      if (authJson) {
        try {
          const a = JSON.parse(authJson);
          const exp = a?.token?.expiresAt ? Date.parse(a.token.expiresAt) : 0;
          const newToken = extractTokenFromAuthJson(authJson);
          if (((newToken && newToken !== prevAccessToken) || (prevExp ? exp > prevExp + 60000 : true)) && exp - Date.now() > 3 * 3600 * 1000) {
            freshAuthJson = authJson;
            console.log(`[relogin] fresh token minted, expiresAt=${a.token.expiresAt}, user=${a?.user?.pseudo || a?.user?.email || '?'}`);
            await exportFreshState(reloginContext).catch(() => {});
            const freshAxentCookies = (await reloginContext.cookies()).filter((c) => {
              const host = (c.domain || '').replace(/^\./, '').toLowerCase();
              return host === 'axenthost.com' || host.endsWith('.axenthost.com');
            });
            return { ok: true, expiresAt: a.token.expiresAt, freshAxentCookies };
          }
        } catch {}
      }
    }

    await takeScreenshot(page, 'relogin-no-new-auth');
    return { ok: false, reason: 'relogin-no-new-token', url: page.url() };
  } catch (e) {
    return { ok: false, reason: 'relogin-exception', error: e.message };
  } finally {
    discordVisited = false;
    await page.close({ runBeforeUnload: false }).catch(() => {});
    await reloginSession.close();
  }
}

// 仅在父页面定位 Turnstile 外框与检查放行状态（黑盒操作，绝不注入 iframe）
async function getTurnstileWidget(page) {
  const iframes = await page.locator('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"]').all().catch(() => []);
  for (const iframe of iframes) {
    const box = await iframe.boundingBox().catch(() => null);
    if (box && box.width >= 150 && box.width <= 450 && box.height >= 40 && box.height <= 140) {
      return { frameEl: iframe, box };
    }
  }
  return null;
}

async function checkTurnstilePassed(page) {
  try {
    return await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[name="cf-turnstile-response"], input[name*="turnstile-response"]'));
      if (inputs.some((i) => i.value && i.value.length > 20)) return true;

      const text = document.body.innerText || '';
      if (text.includes('Verified, you are human') || text.includes('成功！') || text.includes('Verification Success')) return true;

      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Claim 3 credits'));
      if (!btn || text.includes('Securing your claim')) return false;
      const style = window.getComputedStyle(btn);
      return !btn.disabled &&
        btn.getAttribute('aria-disabled') !== 'true' &&
        style.pointerEvents !== 'none' &&
        style.cursor !== 'not-allowed' &&
        !btn.className.includes('disabled') &&
        !btn.className.includes('opacity-50');
    }).catch(() => false);
  } catch {
    return false;
  }
}

async function clickTurnstileCheckboxOnce(page) {
  const widget = await getTurnstileWidget(page);
  if (!widget || !widget.frameEl) return false;

  await widget.frameEl.scrollIntoViewIfNeeded().catch(() => {});
  await sleep(400);
  const box = await widget.frameEl.boundingBox().catch(() => widget.box);
  if (!box || box.width < 150 || box.height < 40) return false;

  const cx = Math.round(box.x + 28 + randInt(-3, 3));
  const cy = Math.round(box.y + box.height / 2 + randInt(-3, 3));
  const startX = Math.max(10, cx - randInt(120, 240));
  const startY = Math.max(10, cy - randInt(40, 110));

  await page.mouse.move(startX, startY, { steps: 8 });
  await sleep(randInt(120, 220));
  await page.mouse.move(cx + randInt(-6, 6), cy + randInt(-4, 4), { steps: 12 });
  await sleep(randInt(80, 150));
  await page.mouse.move(cx, cy, { steps: 5 });
  await sleep(randInt(140, 240));
  await page.mouse.down();
  await sleep(randInt(65, 115));
  await page.mouse.up();
  return true;
}

// 黑盒等待 Turnstile 放行（保留被动等待 + 最多两次单次点击 + 隐形重刷）
async function waitAndSolveTurnstile(page, attemptIndex) {
  lastTurnstileInvisible = false;
  const startedAt = Date.now();
  const waitedSec = () => Math.round((Date.now() - startedAt) / 1000);

  for (let i = 0; i < 9; i++) {
    if (i === 0 || i === 4) await dismissAdModals(page);
    if (await checkTurnstilePassed(page)) {
      console.log(`[turnstile] passed passively (${waitedSec()}s)`);
      return true;
    }
    await sleep(2000);
  }

  let widget = await getTurnstileWidget(page);
  if (!widget) {
    for (let i = 0; i < 5; i++) {
      if (await checkTurnstilePassed(page)) {
        console.log(`[turnstile] passed passively (${waitedSec()}s)`);
        return true;
      }
      widget = await getTurnstileWidget(page);
      if (widget) break;
      await sleep(2000);
    }
  }

  if (widget) {
    for (let clickTry = 1; clickTry <= 2; clickTry++) {
      const clicked = await clickTurnstileCheckboxOnce(page);
      if (!clicked) break;
      for (let i = 0; i < 12; i++) {
        await sleep(2000);
        if (await checkTurnstilePassed(page)) {
          console.log(`[turnstile] passed after click #${clickTry} (${waitedSec()}s)`);
          return true;
        }
      }
      if (clickTry < 2) await dismissAdModals(page);
    }
  } else {
    lastTurnstileInvisible = true;
    await dismissAdModals(page);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await sleep(4000);
    await dismissAdModals(page);
    for (let i = 0; i < 12; i++) {
      if (await checkTurnstilePassed(page)) {
        console.log(`[turnstile] passed after reload (${waitedSec()}s)`);
        return true;
      }
      await sleep(2000);
    }
  }

  console.log(`[turnstile] timeout after ${waitedSec()}s`);
  await takeScreenshot(page, `attempt${attemptIndex}-turnstile-timeout`);
  return false;
}

// 拟人停留（仅首次打开会话时执行）
async function humanDwell(page, totalMs) {
  const steps = Math.max(2, Math.floor(totalMs / 2500));
  for (let i = 0; i < steps; i++) {
    await page.mouse.move(randInt(300, 1200), randInt(200, 700), { steps: 12 }).catch(() => {});
    if (i % 2 === 1) await page.mouse.wheel(0, randInt(120, 320)).catch(() => {});
    await sleep(randInt(1800, 2600));
  }
}

// 合并后的统一领取页导航与就绪等待（保留 401 快速熔断与 SPA 绕路兜底）
async function waitClaimUiReady(page, timeoutSec, get401Count) {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < timeoutSec) {
    if (get401Count() >= 3) return false;
    const ready = await page.evaluate(() => {
      const text = (document.body.innerText || '').replace(/\s+/g, ' ');
      const hasClaimText = text.includes('Claim 3') || text.includes('claims per hour') || /\d+\s*\/\s*5\s*claims?/i.test(text);
      const hasClaimBtn = !!Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Claim 3 credits'));
      const hasWidget = document.querySelectorAll('.cf-turnstile, [data-sitekey], iframe[src*="challenges.cloudflare.com"]').length > 0;
      return hasClaimBtn || hasClaimText || hasWidget;
    }).catch(() => false);
    if (ready) return true;
    await sleep(2500);
  }
  return false;
}

async function openClaimPage(page, get401Count) {
  // 1) 直达 /claim
  await page.goto(CLAIM_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await sleep(2500);
  await dismissAdModals(page);
  if (await waitClaimUiReady(page, 30, get401Count)) return true;
  if (get401Count() >= 3) return false;

  // 2) 重载兜底一次
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await sleep(2500);
  await dismissAdModals(page);
  if (await waitClaimUiReady(page, 25, get401Count)) return true;
  if (get401Count() >= 3) return false;

  // 3) 经由 /servers -> Credits -> Claim SPA 导航兜底
  await page.goto('https://app.axenthost.com/servers', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await sleep(3500);
  await dismissAdModals(page);
  const creditsBtn = page.locator('a[href*="credits"], a:has-text("Credits")').first();
  if (await creditsBtn.isVisible().catch(() => false)) {
    await creditsBtn.click().catch(() => {});
    await sleep(3000);
    await dismissAdModals(page);
  }
  const claimEntry = page.locator('button:has-text("Claim free credits"), a:has-text("Claim free credits")').first();
  if (await claimEntry.isVisible().catch(() => false)) {
    await claimEntry.click().catch(() => {});
    await sleep(3000);
    await dismissAdModals(page);
  }
  return await waitClaimUiReady(page, 35, get401Count);
}

// 创建带核心监听器的复用标签页（只监听一次，屏蔽全部第三方广告噪音）
async function createClaimPage(context, netState) {
  const page = await context.newPage();
  page.on('requestfailed', (req) => {
    const u = req.url();
    const err = req.failure()?.errorText || '';
    if (err.includes('ERR_ABORTED')) return;
    if (u.includes('api.axenthost.com') || u.includes('challenges.cloudflare.com')) {
      console.log(`[net] fail ${u.slice(0, 90)} ${err}`);
    }
  });
  page.on('response', async (res) => {
    const u = res.url();
    if (u.includes('api.axenthost.com')) {
      if (res.status() === 401) {
        netState.api401Count++;
        if (netState.api401Count <= 3) console.log(`[net] 401 ${u.slice(0, 90)}`);
      } else if (res.ok() && (u.includes('/users/me') || u.includes('/credits'))) {
        const j = await res.json().catch(() => null);
        const c = extractCreditsFromJson(j);
        if (c !== null) latestKnownBalance = c;
      } else if (res.status() >= 400) {
        console.log(`[net] ${res.status()} ${u.slice(0, 90)}`);
      }
    }
  });
  return page;
}

// 读取最新余额（优先使用浏览器内同源 fetch 查 /v5/users/me，兜底使用已捕获余额）
async function fetchFinalBalance(context, existingPage) {
  const page = existingPage && !existingPage.isClosed() ? existingPage : await context.newPage();
  const openedTemp = page !== existingPage;
  try {
    if (openedTemp || !page.url().includes('app.axenthost.com')) {
      await page.goto(CLAIM_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    }
    const credits = await page.evaluate(async () => {
      try {
        const raw = window.localStorage.getItem('auth');
        if (!raw) return null;
        const a = JSON.parse(raw);
        const tok = typeof a?.token === 'string' ? a.token : (a?.token?.token || a?.token?.accessToken || '');
        if (!tok) return null;
        const r = await fetch('https://api.axenthost.com/v5/users/me', {
          headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' },
        });
        if (!r.ok) return null;
        const j = await r.json();
        return j?.credits ?? j?.balance ?? j?.coins ?? j?.user?.credits ?? null;
      } catch {
        return null;
      }
    }).catch(() => null);
    if (credits !== null && !Number.isNaN(Number(credits))) {
      latestKnownBalance = Number(credits);
      return latestKnownBalance;
    }
  } finally {
    if (openedTemp) await page.close({ runBeforeUnload: false }).catch(() => {});
  }
  return latestKnownBalance;
}

// 单次领取执行（支持复用同一标签页）
async function claimOnce(page, netState, attemptIndex, isReuse) {
  netState.api401Count = 0;

  try {
    if (!isReuse) {
      await page.goto('https://app.axenthost.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      if (netState.api401Count >= 3) {
        await takeScreenshot(page, `attempt${attemptIndex}-session-expired`);
        return { ok: false, reason: 'session-expired-api-401' };
      }
      await humanDwell(page, 5000);
    }

    const uiReady = await openClaimPage(page, () => netState.api401Count);
    if (!uiReady && netState.api401Count >= 3) {
      await takeScreenshot(page, `attempt${attemptIndex}-session-expired`);
      return { ok: false, reason: 'session-expired-api-401' };
    }

    const hasLogoutBtn = (await page.locator('text=/Log out/i').count()) > 0;
    const hasPasswordBox = await page.locator('input[type="password"]').first().isVisible().catch(() => false);
    if (!hasLogoutBtn && (hasPasswordBox || page.url().includes('/login'))) {
      await takeScreenshot(page, `attempt${attemptIndex}-login-failed`);
      return { ok: false, reason: 'cookies-expired-or-not-logged-in' };
    }

    const availability = await page.evaluate(() => {
      const text = document.body.innerText || '';
      const usedAll = /All 5 hourly claims used/i.test(text);
      const remMatch = text.match(/(\d+)\s*\/\s*5\s*claims?/i);
      const refillMatch = text.match(/Claims refill in\s*(\d+:\d+(?::\d+)?)/i);
      return {
        remaining: usedAll ? 0 : remMatch ? parseInt(remMatch[1], 10) : null,
        refill: refillMatch ? refillMatch[1] : null,
      };
    });

    if (availability.remaining === 0 || (availability.remaining === null && availability.refill && !/Ready/i.test(availability.refill))) {
      console.log(`[claim #${attemptIndex}] cooldown (${availability.refill || '0/5'})`);
      return { ok: true, reason: 'cooldown-or-already-claimed', cooldown: availability.refill || undefined, remaining: availability.remaining };
    }

    console.log(`[claim #${attemptIndex}] remaining=${availability.remaining ?? '?'}, verifying...`);
    await waitAndSolveTurnstile(page, attemptIndex);

    const isEnabled = await page.waitForFunction(() => {
      if (document.body.innerText.includes('Securing your claim')) return false;
      const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Claim 3 credits'));
      if (!btn) return false;
      const style = window.getComputedStyle(btn);
      return !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && style.pointerEvents !== 'none' && style.cursor !== 'not-allowed';
    }, { timeout: 15000 }).catch(() => false);

    if (!isEnabled) {
      await takeScreenshot(page, `attempt${attemptIndex}-btn-disabled`);
      return { ok: false, reason: 'button-disabled-verification-failed', invisibleChallenge: lastTurnstileInvisible };
    }

    await page.locator('button:has-text("Claim 3 credits")').first().click({ timeout: 8000 });
    await sleep(4000);

    const resultText = (await page.textContent('body').catch(() => '')) || '';
    const afterRefill = resultText.match(/Claims refill in\s*(\d+:\d+(?::\d+)?)/i);
    const usedAllAfter = /All 5 hourly claims used/i.test(resultText);
    const remAfterMatch = resultText.match(/(\d+)\s*\/\s*5\s*claims?/i);
    const remainingAfter = usedAllAfter ? 0 : remAfterMatch ? parseInt(remAfterMatch[1], 10) : null;

    const claimedOnce = (remainingAfter !== null && availability.remaining !== null && remainingAfter < availability.remaining) || /success|\+3/i.test(resultText);
    if (claimedOnce || (availability.remaining === null && !!afterRefill)) {
      console.log(`[claim #${attemptIndex}] ok (remaining=${remainingAfter ?? '?'})`);
      return {
        ok: true,
        remaining: remainingAfter,
        cooldown: afterRefill ? afterRefill[1] : undefined,
      };
    }

    await takeScreenshot(page, `attempt${attemptIndex}-unknown-result`);
    return { ok: false, reason: 'unknown-result' };
  } catch (err) {
    await takeScreenshot(page, `attempt${attemptIndex}-exception`);
    return { ok: false, reason: `exception: ${err.message.slice(0, 120)}` };
  }
}

// 主程序入口
(async () => {
  const cooldownToSeconds = (value) => {
    if (!value) return null;
    const parts = String(value).split(':').map(Number);
    return parts.some(Number.isNaN) ? null : parts.reduce((total, n) => total * 60 + n, 0);
  };

  let result = { ok: false, reason: 'not-run' };
  const runStartedAt = Date.now();
  let claimedCount = 0;
  let failures = 0;
  let waitedShortCooldown = false;
  let freshAxentCookies = null;

  const discordConfigured = !!(DISCORD_COOKIES || DISCORD_LOCAL_STORAGE);
  let proactiveReloginFailedOnExpired = false;

  if (discordConfigured) {
    const { exp } = storedAuthInfo();
    const msLeft = exp ? exp - Date.now() : 0;
    const minLeft = Math.round(msLeft / 60000);
    if (!exp || msLeft < 90 * 60 * 1000) {
      console.log(`[relogin] token expires in ${minLeft}m — running proactive Discord relogin`);
      reloginTried = true;
      const r = await reloginViaDiscord();
      console.log('[relogin] result:', JSON.stringify({ ok: r.ok, reason: r.reason, expiresAt: r.expiresAt }));
      if (r.ok) {
        freshAxentCookies = r.freshAxentCookies;
      } else if (exp && exp <= Date.now()) {
        proactiveReloginFailedOnExpired = true;
        result = { ok: false, reason: `proactive-relogin-failed:${r.reason}` };
      }
    } else {
      console.log(`[relogin] token valid (${minLeft}m left), skipping`);
    }
  }

  let mainSession = proactiveReloginFailedOnExpired ? null : await buildMainSession(freshAxentCookies);
  let activePage = null;
  const netState = { api401Count: 0 };

  try {
    for (let attemptNo = 1; !proactiveReloginFailedOnExpired; attemptNo++) {
      if (attemptNo > 1 && Date.now() - runStartedAt > 12 * 60 * 1000) {
        console.log('[run] time budget (12m) reached, stopping');
        break;
      }

      const isReuse = !!(activePage && !activePage.isClosed());
      if (!isReuse) {
        activePage = await createClaimPage(mainSession.context, netState);
      }

      result = await claimOnce(activePage, netState, attemptNo, isReuse);

      if (result.reason === 'cooldown-or-already-claimed') {
        const cooldownSec = cooldownToSeconds(result.cooldown);
        if (claimedCount === 0 && !waitedShortCooldown && cooldownSec !== null && cooldownSec <= 12 * 60) {
          waitedShortCooldown = true;
          console.log(`[claim] waiting short cooldown ${result.cooldown} (+15s)`);
          await sleep((cooldownSec + 15) * 1000);
          continue;
        }
        break;
      }

      if (result.ok) {
        claimedCount++;
        if (claimedCount >= 5) break;
        await sleep(randInt(8000, 13000));
        continue;
      }

      console.log(`[claim #${attemptNo}] failed: ${result.reason}`);
      failures++;

      const isSessionDead = result.reason === 'session-expired-api-401' || result.reason === 'cookies-expired-or-not-logged-in';
      if (isSessionDead) {
        if (discordConfigured && !reloginTried) {
          reloginTried = true;
          console.log(`[relogin] session dead (${result.reason}), triggering mid-run relogin`);
          await activePage.close({ runBeforeUnload: false }).catch(() => {});
          activePage = null;
          await mainSession.close();
          mainSession = null;

          const r = await reloginViaDiscord();
          console.log('[relogin] result:', JSON.stringify({ ok: r.ok, reason: r.reason, expiresAt: r.expiresAt }));
          if (r.ok) {
            freshAxentCookies = r.freshAxentCookies;
            mainSession = await buildMainSession(freshAxentCookies);
            failures = 0;
            result = { ok: false, reason: 'relogin-ok-retry' };
            await sleep(3000);
            continue;
          }
        }
        break;
      }

      if (Date.now() - runStartedAt > 12 * 60 * 1000 || failures >= MAX_ATTEMPTS) break;

      await activePage.close({ runBeforeUnload: false }).catch(() => {});
      activePage = null;

      if ((result.reason === 'button-disabled-verification-failed' || result.reason === 'unknown-result') && !freshAuthJson) {
        console.log('[run] relaunching browser with fresh profile...');
        await mainSession.close();
        await sleep(30000);
        mainSession = await buildMainSession(freshAxentCookies);
      } else {
        await sleep(7000);
      }
    }

    console.log(`[claim] total claimed: ${claimedCount}`);

    const sessionUnusable =
      !mainSession ||
      proactiveReloginFailedOnExpired ||
      result.reason === 'session-expired-api-401' ||
      result.reason === 'cookies-expired-or-not-logged-in';

    if (!sessionUnusable) {
      const finalBalance = await fetchFinalBalance(mainSession.context, activePage);
      if (finalBalance !== null) {
        result.balance = finalBalance;
        console.log(`[balance] current credits: ${finalBalance}`);
      }
    }

    if (!sessionUnusable && (claimedCount > 0 || result.ok || freshAuthJson)) {
      await exportFreshState(mainSession.context).catch(() => {});
    } else if (!freshAuthJson) {
      if (fs.existsSync('fresh-cookies.json')) fs.unlinkSync('fresh-cookies.json');
      if (fs.existsSync('fresh-localstorage.json')) fs.unlinkSync('fresh-localstorage.json');
    }
  } finally {
    if (activePage && !activePage.isClosed()) await activePage.close({ runBeforeUnload: false }).catch(() => {});
    if (mainSession) await mainSession.close();
  }

  result.claimed = claimedCount;
  console.log('FINAL:', JSON.stringify(result));

  if (!result.ok && result.reason !== 'cooldown-or-already-claimed') {
    process.exitCode = 1;
  }
})();
