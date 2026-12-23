import { chromium } from 'patchright';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFile } from 'child_process';

/* localStorage 导出超 45000 字节自动 gzip+base64 打包，注入时自动解压 */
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

let freshAuthJson = null;
let latestKnownBalance = null;
let reloginTried = false;
let discordVisited = false;
const CLAIM_URL = 'https://app.axenthost.com/claim';
const MAX_ATTEMPTS = 2;
let lastTurnstileInvisible = false;

// 仅用于过滤日志噪音，不做网络拦截（避免启用 CDP Fetch.enable 暴露给 Cloudflare）
const NOISY_LOG_RE = /(sharethrough|taboola|pubmatic|rubiconproject|admanmedia|3lift|id5-sync|hadron\.ad\.gt|openx|sonobi|inmobi|intentiq|nexx360|ingage|yieldmo|dotomi|tapad|rlcdn|demdex|krushmedia|amazon-adsystem|criteo|adkernel|connectad|smartadserver|casalemedia|33across|sitescout|bidswitch|loopme|eskimi|marphezis|omnitagjs|addthis|truoptik|quantumdex|stickyadstv|syncingbridge|playdigo|cinarra|rundsp|mrpdata|e-planning|technoratimedia|nextmillmedia|vdo\.ai|4dex\.io|sparteo|pgammedia|pixfuture|r2b2|alkimi|vntsm\.com|prebid|nitropay|scalibur|a\.ad\.gt)/i;

const SCREENSHOT_DIR = 'screenshots';
if (!fs.existsSync(SCREENSHOT_DIR)) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

// 按出口 IP 的真实地理位置对齐时区（通过 OS 环境变量 TZ 传入，避免 CDP 时区覆写）
let egressGeoCache = null;
async function detectEgressGeo() {
  if (egressGeoCache) return egressGeoCache;
  egressGeoCache = { timezone: null, country: null };
  if (!PROXY_SERVER) return egressGeoCache;
  const proxyArg = PROXY_SERVER.replace(/^socks5:/, 'socks5h:');
  const urls = ['http://ip-api.com/json/?fields=status,timezone,countryCode', 'https://ipapi.co/json/'];
  for (const u of urls) {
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
  console.log('[geo] egress geo lookup failed, keeping default timezone');
  return egressGeoCache;
}

async function takeScreenshot(page, name) {
  try {
    const filePath = path.join(SCREENSHOT_DIR, `${Date.now()}-${name}.png`);
    await page.screenshot({ path: filePath, fullPage: true });
    console.log(`[screenshot] saved: ${filePath}`);
  } catch (err) {
    console.error(`[screenshot] failed to capture ${name}:`, err.message);
  }
}

// 关闭 Google 插页广告（vignette）
async function closeVignette(page) {
  const selectors = [
    '#dismiss-button',
    '[id*="dismiss-button"]',
    'div[aria-label="Close ad"]',
    '[aria-label="Close ad"]',
    '.google-ad-close',
  ];
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0 && await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: 2000, force: true }).catch(() => {});
        console.log(`[ads] vignette closed via ${sel}`);
        await sleep(500);
        return true;
      }
    } catch {}
  }
  try {
    const loc = page.locator('text=/^Close$/').first();
    if ((await loc.count().catch(() => 0)) > 0 && await loc.isVisible().catch(() => false)) {
      await loc.click({ timeout: 2000, force: true }).catch(() => {});
      console.log('[ads] vignette closed via Close text');
      await sleep(500);
      return true;
    }
  } catch {}
  return false;
}

// 清除全屏广告层
async function sweepFullscreenAds(page) {
  try {
    return await page.evaluate(() => {
      let n = 0;
      const vw = window.innerWidth, vh = window.innerHeight;
      for (const el of Array.from(document.querySelectorAll('iframe, div, ins.adsbygoogle'))) {
        const r = el.getBoundingClientRect();
        const id = el.id || '';
        const src = el.tagName === 'IFRAME' ? (el.getAttribute('src') || '') : '';
        const isAd = id.includes('aswift') || id.includes('google_ads') || src.includes('google') || src.includes('doubleclick') || el.classList.contains('adsbygoogle');
        if (isAd && (r.width >= vw * 0.8 || r.height >= vh * 0.8 || id.includes('vignette'))) {
          el.remove();
          n++;
        }
      }
      document.body.style.overflow = 'auto';
      return n;
    }).catch(() => 0);
  } catch {
    return 0;
  }
}

// 清理遮挡弹窗/广告
async function dismissAdModals(page) {
  try {
    if (page.url().includes('#google_vignette')) {
      console.log('[ads] detected #google_vignette overlay, sweeping and recovering...');
      await closeVignette(page);
      await sweepFullscreenAds(page);
      await page.keyboard.press('Escape');
      await page.evaluate(() => {
        if (window.location.hash.includes('google_vignette')) {
          history.replaceState(null, '', window.location.pathname);
        }
      }).catch(() => {});
      await sleep(1000);
    }
    await closeVignette(page);
    await page.keyboard.press('Escape');
    const closeBtn = page.locator('button:has-text("Close"), text=/^Close$/i, [aria-label="Close"]').first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click({ force: true, timeout: 1500 }).catch(() => {});
    }
    await sweepFullscreenAds(page);
  } catch {}
}

// 仅从父页面定位 Turnstile 外框 iframe（绝不进入 Cloudflare iframe 内部查询）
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

// 从 auth JSON 字符串中提取 Bearer Token
function extractTokenFromAuthJson(authStr) {
  if (!authStr) return '';
  try {
    const a = JSON.parse(authStr);
    const t = a?.token;
    if (typeof t === 'string') return t;
    return String(t?.token || t?.accessToken || a?.accessToken || '');
  } catch {
    return '';
  }
}

// 从 API 响应对象中提取数字余额
function extractCreditsFromJson(j) {
  if (!j || typeof j !== 'object') return null;
  const candidates = [j.credits, j.balance, j.coins, j.user?.credits, j.data?.credits, j.data?.balance];
  for (const c of candidates) {
    if (typeof c === 'number' && !Number.isNaN(c)) return c;
    if (typeof c === 'string' && /^\d+(?:\.\d+)?$/.test(c.trim())) return Number(c.trim());
  }
  return null;
}

// 解析当前 secret 里 Axent 令牌的到期时刻与 token 字符串
function storedAuthInfo() {
  try {
    if (!AXENT_LOCAL_STORAGE) return { exp: null, accessToken: '' };
    const storage = JSON.parse(unpackSecretValue(AXENT_LOCAL_STORAGE));
    const auth = storage.auth ? JSON.parse(storage.auth) : null;
    const exp = auth?.token?.expiresAt ? Date.parse(auth.token.expiresAt) : NaN;
    const accessToken = extractTokenFromAuthJson(storage.auth || '');
    return {
      exp: Number.isNaN(exp) ? null : exp,
      accessToken,
    };
  } catch {
    return { exp: null, accessToken: '' };
  }
}

function storedAuthExpiresAt() {
  return storedAuthInfo().exp;
}

// 提取清洗后的 Discord Token 字符串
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

// 启动 Patchright 规范的持久化隐身会话（viewport: null + 无 addInitScript + 无 route 拦截）
async function createStealthSession(label) {
  const geo = await detectEgressGeo();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `axent-${label}-`));
  const launchOpts = {
    headless: false,
    viewport: null,
    env: {
      ...process.env,
      ...(geo.timezone ? { TZ: geo.timezone } : {}),
    },
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--window-size=1920,1080',
      '--lang=en-US',
    ],
  };

  if (PROXY_SERVER) {
    launchOpts.proxy = { server: PROXY_SERVER };
    console.log(`[proxy:${label}] using`, PROXY_SERVER);
  }

  let context;
  let browserKind = 'chromium (bundled)';
  try {
    context = await chromium.launchPersistentContext(userDataDir, { ...launchOpts, channel: 'chrome' });
    browserKind = 'chrome (system)';
  } catch {
    console.log(`[browser:${label}] chrome channel failed, falling back to bundled chromium`);
    context = await chromium.launchPersistentContext(userDataDir, launchOpts);
  }
  console.log(`[browser:${label}] launched persistent context with ${browserKind} (patchright stealth)`);

  return {
    context,
    userDataDir,
    async close() {
      await context.close().catch(() => {});
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

// 通过访问同源 /robots.txt 一次性原生写入 localStorage（完全不使用 addInitScript）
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
    console.log(`[auth] injected ${overrideAxentCookies.length} fresh axent cookies`);
  } else if (AXENT_COOKIES) {
    try {
      const parsed = JSON.parse(AXENT_COOKIES);
      const cfCookieName = /^(cf_clearance|__cf_bm|__cflb|__cfruid|cf_chl_|cf_ob_|cf_use_ob)/;
      const kept = parsed.filter((item) => {
        const host = (item.domain || '').replace(/^\./, '').toLowerCase();
        const isCfHost = host === 'cloudflare.com' || host.endsWith('.cloudflare.com');
        return !isCfHost && !cfCookieName.test(item.name || '');
      });
      const dropped = parsed.length - kept.length;
      if (dropped > 0) console.log(`[auth] dropped ${dropped} stored Cloudflare cookies at injection`);
      const cookies = kept.map((item) => ({
        name: item.name,
        value: item.value,
        domain: item.domain,
        path: item.path || '/',
        expires: item.expirationDate || item.expires || -1,
        httpOnly: item.httpOnly || false,
        secure: item.secure || false,
        sameSite: ['Strict', 'Lax', 'None'].includes(item.sameSite) ? item.sameSite : 'Lax',
      }));
      await context.addCookies(cookies);
      console.log('[auth] cookies injected successfully');
    } catch (e) {
      console.error('[auth] failed to parse AXENT_COOKIES:', e.message);
    }
  }

  if (AXENT_LOCAL_STORAGE || freshAuthJson) {
    try {
      const storage = AXENT_LOCAL_STORAGE ? JSON.parse(unpackSecretValue(AXENT_LOCAL_STORAGE)) : {};
      if (freshAuthJson) storage.auth = freshAuthJson;
      await seedOriginStorage(context, 'https://app.axenthost.com', storage);
      console.log('[auth] localStorage seeded natively via persistent profile');
    } catch (e) {
      console.error('[auth] failed to seed AXENT_LOCAL_STORAGE:', e.message);
    }
  }

  return session;
}

// 读取当前账号最新积分余额（优先请求 /v5/users/me，失败则使用本轮接口已捕获值）
async function fetchFinalBalance(context) {
  try {
    let authStr = freshAuthJson || '';
    if (!authStr) {
      const state = await context.storageState().catch(() => null);
      const origin = (state?.origins || []).find((o) => o.origin === 'https://app.axenthost.com');
      authStr = origin?.localStorage?.find((i) => i.name === 'auth')?.value || '';
    }
    if (!authStr && AXENT_LOCAL_STORAGE) {
      try {
        const stored = JSON.parse(unpackSecretValue(AXENT_LOCAL_STORAGE));
        authStr = stored.auth || '';
      } catch {}
    }

    const token = extractTokenFromAuthJson(authStr);
    if (token) {
      const res = await context.request.get('https://api.axenthost.com/v5/users/me', {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          Origin: 'https://app.axenthost.com',
          Referer: 'https://app.axenthost.com/',
        },
        timeout: 15000,
      }).catch(() => null);
      if (res && res.ok()) {
        const json = await res.json().catch(() => null);
        const credits = extractCreditsFromJson(json);
        if (credits !== null) {
          latestKnownBalance = credits;
          console.log(`[balance] current credits: ${credits} (via /v5/users/me)`);
          return credits;
        }
      }
    }
  } catch (e) {
    console.log(`[balance] api lookup notice: ${e.message}`);
  }

  if (latestKnownBalance !== null) {
    console.log(`[balance] current credits: ${latestKnownBalance} (via captured api response)`);
    return latestKnownBalance;
  }
  return null;
}

// 导出 Discord 会话
async function exportDiscordState(context) {
  if (!discordVisited) return false;
  try {
    const state = await context.storageState();
    const origin = (state.origins || []).find((o) => o.origin === 'https://discord.com');
    const items = origin?.localStorage || [];
    const keep = {};
    for (const i of items) {
      if (i.name === 'token' || i.name === 'tokens') keep[i.name] = i.value;
    }
    const cleanTok = getCleanDiscordToken();
    if (!keep['token'] && cleanTok) {
      keep['token'] = `"${cleanTok}"`;
    }

    const mappedAll = (await context.cookies()).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expirationDate: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    }));
    const discordCookies = mappedAll.filter((c) => {
      const host = (c.domain || '').replace(/^\./, '').toLowerCase();
      return host === 'discord.com' || host.endsWith('.discord.com');
    });

    if (keep['token']) {
      if (discordCookies.length > 0) {
        fs.writeFileSync('fresh-discord-cookies.json', JSON.stringify(discordCookies));
      }
      const packed = packSecretValue(JSON.stringify(keep));
      fs.writeFileSync('fresh-discord-localstorage.json', packed.value);
      console.log(`[relogin] discord session state saved (storage: ${packed.bytes} bytes, cookies: ${discordCookies.length})`);
      return true;
    }
  } catch (e) {
    console.error('[relogin] failed to export discord state:', e.message);
  }
  return false;
}

// 走 Discord OAuth 换新 24h 令牌（含白屏自动刷新与主文档/资源失败诊断）
async function reloginViaDiscord() {
  const { exp: prevExp, accessToken: prevAccessToken } = storedAuthInfo();
  const reloginSession = await createStealthSession('relogin');
  const { context: reloginContext } = reloginSession;

  if (DISCORD_COOKIES) {
    try {
      const parsed = JSON.parse(DISCORD_COOKIES);
      const cookies = parsed
        .filter((item) => (item.domain || '').replace(/^\./, '').toLowerCase().endsWith('discord.com'))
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
      if (cookies.length > 0) {
        await reloginContext.addCookies(cookies);
        console.log(`[relogin] injected ${cookies.length} discord cookies`);
      }
    } catch (e) {
      console.error('[relogin] failed to parse DISCORD_COOKIES:', e.message);
    }
  }

  const cleanTok = getCleanDiscordToken();
  if (cleanTok) {
    await seedOriginStorage(reloginContext, 'https://discord.com', { token: `"${cleanTok}"` });
    console.log('[relogin] discord localStorage seeded natively');
  } else if (DISCORD_LOCAL_STORAGE) {
    console.error('[relogin] DISCORD_LOCAL_STORAGE is set but token is empty after parsing');
  }

  const page = await reloginContext.newPage();

  page.on('response', async (res) => {
    const u = res.url();
    const status = res.status();
    const isAuthDoc = u.includes('discord.com/oauth2/authorize');
    const isAuthApi = u.includes('api.axenthost.com/') || u.includes('discord.com/api/v9/oauth2/authorize');
    if (isAuthDoc) {
      const ct = res.headers()['content-type'] || '';
      console.log(`[relogin:doc] ${status} ${u.slice(0, 90)} ct=${ct}`);
    } else if (isAuthApi) {
      const loc = res.headers()['location'] || '';
      const body = status >= 300 && status < 400 ? '' : (await res.text().catch(() => '')).slice(0, 220);
      console.log(`[relogin:http] ${status} ${u.slice(0, 100)} ${loc ? '-> ' + loc.slice(0, 100) : ''} ${body}`);
    } else if ((u.includes('discord.com') || u.includes('discordapp.com')) && status >= 400) {
      const body = (await res.text().catch(() => '')).slice(0, 140);
      console.log(`[relogin:api] ${status} ${u.slice(0, 100)} ${body}`);
    }
  });

  page.on('requestfailed', (req) => {
    const u = req.url();
    if (u.includes('discord.com') || u.includes('discordapp.com') || u.includes('cloudflare.com') || u.includes('axenthost.com')) {
      console.log(`[relogin:fail] ${u.slice(0, 100)} ${req.failure()?.errorText || ''}`);
    }
  });

  page.on('pageerror', (err) => {
    console.log(`[relogin:pageerror] ${String(err.message).slice(0, 160)}`);
  });

  try {
    console.log('[relogin] navigating to AxentHost /login in isolated profile...');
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
    console.log('[relogin] clicked Login with Discord button');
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
        if (!page.url().includes('discord.com')) {
          approved = true;
          break;
        }

        const hasLoginForm = (await page.locator('input[name="email"], input[type="email"], input[type="password"]').count().catch(() => 0)) > 0;
        if (hasLoginForm) {
          await takeScreenshot(page, 'relogin-discord-session-dead');
          return { ok: false, reason: 'discord-session-expired' };
        }
        if (oauthPostFired) continue;

        const textLen = await page.evaluate(() => (document.body?.innerText || '').trim().length).catch(() => 0);
        // 连续白屏时主动刷新重拉页面（最多 2 次）
        if (textLen === 0 && (i === 4 || i === 10) && blankReloads < 2) {
          blankReloads++;
          console.log(`[relogin] discord page still blank after ${(i + 1) * 2}s, reloading (#${blankReloads})...`);
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          continue;
        }

        await page.evaluate(() => {
          document.querySelectorAll('[class*="scroller"], [class*="content"], main, div').forEach((el) => {
            if (el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
          });
          window.scrollTo(0, document.body.scrollHeight);
        }).catch(() => {});
        await sleep(500);

        const authBtn = page.locator(
          'button:has-text("Authorise"), button:has-text("Authorize"), button:has-text("授权"), button:has-text("授權")'
        ).last();

        if ((await authBtn.count().catch(() => 0)) > 0 && await authBtn.isVisible().catch(() => false)) {
          if (!(await authBtn.isEnabled().catch(() => false))) continue;
          await authBtn.scrollIntoViewIfNeeded().catch(() => {});
          await authBtn.click({ timeout: 5000 }).catch(() => {});
          console.log('[relogin] clicked enabled OAuth approve button');
          await page.waitForURL((u) => !u.href.includes('discord.com'), { timeout: 15000 }).catch(() => {});
          if (!page.url().includes('discord.com')) {
            approved = true;
            break;
          }
        }
      }

      if (!approved && page.url().includes('discord.com')) {
        const diag = await page.evaluate(() => ({
          title: document.title,
          readyState: document.readyState,
          htmlLen: (document.documentElement?.innerHTML || '').length,
          text: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
        })).catch(() => ({}));
        console.log(`[relogin] stuck on discord page: ${JSON.stringify(diag)}`);
        await takeScreenshot(page, 'relogin-no-authorize-button');
        return { ok: false, reason: 'authorize-button-not-found', url: page.url() };
      }
    }

    await page.waitForURL(/app\.axenthost\.com/, { timeout: 45000 }).catch(() => {});
    console.log(`[relogin] redirected back to ${page.url()}, waiting for fresh auth token...`);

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
            await exportFreshState(reloginContext, null).catch(() => {});
            const freshAxentCookies = (await reloginContext.cookies()).filter((c) => {
              const host = (c.domain || '').replace(/^\./, '').toLowerCase();
              return host === 'axenthost.com' || host.endsWith('.axenthost.com');
            });
            return { ok: true, expiresAt: a.token.expiresAt, freshAxentCookies };
          }
        } catch {}
      }
    }

    const lsKeys = await page.evaluate(() => Object.keys(window.localStorage)).catch(() => []);
    const textSample = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200)).catch(() => '');
    console.log(`[relogin] no new auth after callback, url=${page.url()}, lsKeys=${JSON.stringify(lsKeys)}, text=${JSON.stringify(textSample)}`);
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

// 导出凭据：加入防毒保护，未处于登录态时绝不生成文件并清理脏文件
async function exportFreshState(context, page) {
  await exportDiscordState(context).catch(() => {});
  try {
    if (page) {
      const hasLogout = (await page.locator('text=/Log out/i').count().catch(() => 0)) > 0;
      const isLoginUrl = page.url().includes('/login');
      if (!hasLogout || isLoginUrl) {
        console.log('[auth] abort export: session not logged in');
        if (fs.existsSync('fresh-cookies.json')) fs.unlinkSync('fresh-cookies.json');
        if (fs.existsSync('fresh-localstorage.json')) fs.unlinkSync('fresh-localstorage.json');
        return false;
      }
    }

    const mappedAll = (await context.cookies()).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expirationDate: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    }));

    const keepCookie = (item) => {
      const host = (item.domain || '').replace(/^\./, '').toLowerCase();
      return host === 'axenthost.com' || host.endsWith('.axenthost.com');
    };

    const freshCookies = mappedAll.filter(keepCookie);

    const state = await context.storageState();
    const axentOrigin = (state.origins || []).find((o) => o.origin === 'https://app.axenthost.com');
    const allStorageItems = axentOrigin?.localStorage || [];
    const freshStorage = {};

    for (const item of allStorageItems) {
      const k = item.name;
      const v = item.value || '';
      const isJunk = k !== 'auth' && (
        v.length > 5000 ||
        /^(_|id5|33across|arcspan|nitro|au\/|BT_|pbjs|cto_|apstag|aps:|captify|idl_env|panorama|ntv|bb_uuid)/.test(k) ||
        k.includes('criteo') || k.includes('liveramp') || k.includes('openx') || k.includes('history')
      );
      if (!isJunk) {
        freshStorage[k] = v;
      }
    }

    if (freshAuthJson) freshStorage['auth'] = freshAuthJson;

    if (freshStorage['auth']) {
      const cookiesJson = JSON.stringify(freshCookies);
      fs.writeFileSync('fresh-cookies.json', cookiesJson);

      const storageJsonRaw = JSON.stringify(freshStorage);
      const storageJsonPacked = packSecretValue(storageJsonRaw);
      fs.writeFileSync('fresh-localstorage.json', storageJsonPacked.value);
      console.log(`[auth] fresh session state saved (storage: ${storageJsonPacked.bytes} bytes, cookies: ${Buffer.byteLength(cookiesJson)} bytes)`);
      return true;
    }
  } catch (e) {
    console.error('[auth] failed to export state:', e.message);
  }
  return false;
}

// 确保页面停留在真实的领取页
async function ensureOnClaimPage(page) {
  const isDirectlyReady = async () => {
    try {
      const btnCount = await page.locator('button:has-text("Claim 3 credits")').count();
      const textCount = await page.locator('text=/Claim 3 free credits/i').count();
      const statusCount = await page.locator('text=/\\d+\\s*\\/\\s*5\\s*claims?/i').count();
      return btnCount > 0 || textCount > 0 || statusCount > 0;
    } catch {
      return false;
    }
  };

  if (!page.url().includes('/claim') || page.url().includes('#google_vignette')) {
    console.log('[nav] navigating directly to /claim...');
    await page.goto(CLAIM_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await sleep(2500);
    await dismissAdModals(page);
  }

  if (page.url().includes('/claim')) {
    for (let i = 0; i < 10; i++) {
      if (await isDirectlyReady()) {
        console.log('[nav] /claim elements loaded successfully');
        return true;
      }
      await sleep(1000);
    }
  }

  if (page.url().includes('/servers')) {
    console.log('[nav] redirected to /servers, clicking sidebar Credits...');
    const creditsSidebarBtn = page.locator('a[href*="credits"], a:has-text("Credits")').first();
    if (await creditsSidebarBtn.isVisible().catch(() => false)) {
      await creditsSidebarBtn.click({ force: true }).catch(() => {});
      await sleep(3500);
      await dismissAdModals(page);
    }
  }

  if (page.url().includes('/credits') && !page.url().includes('/claim')) {
    console.log('[nav] on /credits summary, clicking "Claim free credits" button...');
    const claimEntryBtn = page.locator('button:has-text("Claim free credits"), a:has-text("Claim free credits")').first();
    if (await claimEntryBtn.isVisible().catch(() => false)) {
      await claimEntryBtn.click({ force: true }).catch(() => {});
      await sleep(4000);
      await dismissAdModals(page);
    }
  }

  for (let i = 0; i < 5; i++) {
    if (await isDirectlyReady()) return true;
    await sleep(1000);
  }

  return await isDirectlyReady();
}

// 仅在父页面检查 Turnstile 放行信号（绝不向 Cloudflare iframe 内部注入 evaluate）
async function checkTurnstilePassed(page) {
  try {
    return await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[name="cf-turnstile-response"], input[name*="turnstile-response"]'));
      const hasToken = inputs.some((i) => i.value && i.value.length > 20);

      const text = document.body.innerText || '';
      const isVerifiedText = text.includes('Verified, you are human') || text.includes('成功！') || text.includes('Verification Success');
      const isSecuring = text.includes('Securing your claim');

      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent.includes('Claim 3 credits')
      );
      let isBtnActionable = false;
      if (btn) {
        const style = window.getComputedStyle(btn);
        isBtnActionable = !btn.disabled &&
          btn.getAttribute('aria-disabled') !== 'true' &&
          style.pointerEvents !== 'none' &&
          style.cursor !== 'not-allowed' &&
          !btn.className.includes('disabled') &&
          !btn.className.includes('opacity-50');
      }

      return hasToken || isVerifiedText || (isBtnActionable && !isSecuring);
    }).catch(() => false);
  } catch {
    return false;
  }
}

// 黑盒单次拟人点击 Turnstile 复选框（只用原生鼠标轨迹点击一次，绝不补发二次 click）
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
  await sleep(randInt(120, 240));
  await page.mouse.move(cx + randInt(-6, 6), cy + randInt(-4, 4), { steps: 12 });
  await sleep(randInt(80, 160));
  await page.mouse.move(cx, cy, { steps: 5 });
  await sleep(randInt(140, 260));
  await page.mouse.down();
  await sleep(randInt(65, 115));
  await page.mouse.up();

  console.log(`[turnstile] single black-box mouse click at cx=${cx} cy=${cy} (box=${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)})`);
  return true;
}

// Turnstile 求解核心（黑盒等待 + 最多两次单次拟人点击）
async function waitAndSolveTurnstile(page, attemptIndex) {
  lastTurnstileInvisible = false;
  console.log('[turnstile] waiting for verification (passive first)...');
  const startedAt = Date.now();
  const waitedSec = () => Math.round((Date.now() - startedAt) / 1000);

  // 先自然等待 18 秒，给 Turnstile 静默放行或渲染复选框留足时间
  for (let i = 0; i < 9; i++) {
    if (i === 0 || i === 4) await dismissAdModals(page);
    if (await checkTurnstilePassed(page)) {
      console.log(`[turnstile] passed passively (${waitedSec()}s)`);
      await takeScreenshot(page, `attempt${attemptIndex}-turnstile-passed`);
      return true;
    }
    if (i % 3 === 0) console.log(`[turnstile] securing waited ${waitedSec()}s`);
    await sleep(2000);
  }

  let widget = await getTurnstileWidget(page);
  if (!widget) {
    // 再多等 10 秒看是否延迟加载出 iframe
    for (let i = 0; i < 5; i++) {
      if (await checkTurnstilePassed(page)) {
        console.log(`[turnstile] passed passively (${waitedSec()}s)`);
        await takeScreenshot(page, `attempt${attemptIndex}-turnstile-passed`);
        return true;
      }
      widget = await getTurnstileWidget(page);
      if (widget) break;
      await sleep(2000);
    }
  }

  if (widget) {
    console.log('[turnstile] visible widget detected, clicking checkbox...');
    for (let clickTry = 1; clickTry <= 2; clickTry++) {
      const clicked = await clickTurnstileCheckboxOnce(page);
      if (!clicked) break;
      for (let i = 0; i < 12; i++) {
        await sleep(2000);
        if (await checkTurnstilePassed(page)) {
          console.log(`[turnstile] passed after click #${clickTry} (${waitedSec()}s)`);
          await takeScreenshot(page, `attempt${attemptIndex}-turnstile-passed`);
          return true;
        }
      }
      if (clickTry < 2) {
        console.log('[turnstile] still pending after click #1, clearing overlays and retrying click #2...');
        await dismissAdModals(page);
      }
    }
  } else {
    lastTurnstileInvisible = true;
    console.log('[turnstile] widget frame not visible, clearing overlays and reloading once...');
    await dismissAdModals(page);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await sleep(4000);
    await dismissAdModals(page);
    for (let i = 0; i < 12; i++) {
      if (await checkTurnstilePassed(page)) {
        console.log(`[turnstile] passed after reload (${waitedSec()}s)`);
        await takeScreenshot(page, `attempt${attemptIndex}-turnstile-passed`);
        return true;
      }
      await sleep(2000);
    }
  }

  console.log(`[turnstile] timeout after ${waitedSec()}s`);
  await takeScreenshot(page, `attempt${attemptIndex}-turnstile-timeout`);
  return false;
}

// 拟人停留
async function humanDwell(page, totalMs) {
  const steps = Math.max(2, Math.floor(totalMs / 2500));
  for (let i = 0; i < steps; i++) {
    const x = 300 + Math.floor(Math.random() * 900);
    const y = 200 + Math.floor(Math.random() * 500);
    await page.mouse.move(x, y, { steps: 12 }).catch(() => {});
    if (i % 2 === 1) await page.mouse.wheel(0, 120 + Math.floor(Math.random() * 200)).catch(() => {});
    await sleep(2000 + Math.floor(Math.random() * 800));
  }
}

// 等待领取页 UI 真实渲染（含 401 快速熔断）
async function waitForClaimUi(page, timeoutSec, tag, get401Count) {
  const start = Date.now();
  let poll = 0;
  while ((Date.now() - start) / 1000 < timeoutSec) {
    if (get401Count && get401Count() >= 3) {
      console.log(`[load:${tag}] aborting UI wait early: API returned 401 x${get401Count()}`);
      return false;
    }
    poll++;
    const st = await page.evaluate(() => {
      const text = (document.body.innerText || '').replace(/\s+/g, ' ');
      const hasClaimText = text.includes('Claim 3') || text.includes('claims per hour') || /\d+\s*\/\s*5\s*claims?/i.test(text);
      const hasClaimBtn = !!Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Claim 3 credits'));
      const hasWidget = document.querySelectorAll('.cf-turnstile, [data-sitekey]').length > 0;
      const hasCfFrame = !!document.querySelector('iframe[src*="challenges.cloudflare.com"]');
      return {
        loading: text.includes('Loading...'),
        hasClaimBtn,
        hasClaimText,
        hasWidget,
        hasCfFrame,
        textLen: text.length,
      };
    }).catch(() => null);

    if (st && (st.hasClaimBtn || st.hasClaimText || st.hasWidget || st.hasCfFrame)) {
      console.log(`[load:${tag}] claim UI ready ${JSON.stringify(st)}`);
      return true;
    }
    if (st && poll % 4 === 1) console.log(`[load:${tag}] waiting UI ${JSON.stringify(st)}`);
    await sleep(3000);
  }
  console.log(`[load:${tag}] claim UI not ready after ${timeoutSec}s`);
  return false;
}

// 单次执行领取
async function claimOnce(context, attemptIndex) {
  const page = await context.newPage();
  let api401Count = 0;

  page.on('requestfailed', (req) => {
    const u = req.url();
    if (NOISY_LOG_RE.test(u)) return;
    if (u.includes('axenthost.com') || u.includes('cloudflare.com')) {
      console.log(`[net] requestfailed ${u.slice(0, 100)} ${req.failure()?.errorText || ''}`);
    }
  });
  page.on('response', async (res) => {
    const u = res.url();
    if (u.includes('api.axenthost.com')) {
      if (res.status() === 401) api401Count++;
      if (res.ok() && (u.includes('/users/me') || u.includes('/credits'))) {
        const j = await res.json().catch(() => null);
        const c = extractCreditsFromJson(j);
        if (c !== null) latestKnownBalance = c;
      }
      if (res.status() >= 400) {
        console.log(`[net] response ${res.status()} ${u.slice(0, 100)}`);
      }
    } else if (u.includes('challenges.cloudflare.com') && res.status() >= 400) {
      console.log(`[net] response ${res.status()} ${u.slice(0, 100)}`);
    }
  });

  try {
    await page.goto('https://app.axenthost.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    if (api401Count >= 3) {
      console.log(`[auth] API returned 401 x${api401Count} on initial load — stored session token revoked/invalid`);
      await takeScreenshot(page, `attempt${attemptIndex}-session-expired`);
      return { ok: false, reason: 'session-expired-api-401' };
    }
    await humanDwell(page, 6000);
    await ensureOnClaimPage(page);
    await sleep(2000);
    await dismissAdModals(page);

    let uiReady = await waitForClaimUi(page, 35, 'direct', () => api401Count);
    if (!uiReady && api401Count < 3) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(3000);
      await dismissAdModals(page);
      uiReady = await waitForClaimUi(page, 35, 'reload', () => api401Count);
    }
    if (!uiReady && api401Count < 3) {
      console.log('[load] falling back to /servers then in-app navigation to claim...');
      await page.goto('https://app.axenthost.com/servers', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(4000);
      await dismissAdModals(page);
      const creditsBtn = page.locator('a[href*="credits"], a:has-text("Credits")').first();
      if (await creditsBtn.isVisible().catch(() => false)) {
        await creditsBtn.click().catch(() => {});
        await sleep(3500);
        await dismissAdModals(page);
      }
      const claimEntry = page.locator('button:has-text("Claim free credits"), a:has-text("Claim free credits")').first();
      if (await claimEntry.isVisible().catch(() => false)) {
        await claimEntry.click().catch(() => {});
        await sleep(3500);
        await dismissAdModals(page);
      }
      uiReady = await waitForClaimUi(page, 45, 'spa-nav', () => api401Count);
      console.log(`[load] spa-nav result: uiReady=${uiReady} url=${page.url()}`);
    }

    if (!uiReady && api401Count >= 3) {
      console.log(`[auth] claim UI never rendered and API returned 401 x${api401Count} — stored session token expired/invalid`);
      await takeScreenshot(page, `attempt${attemptIndex}-session-expired`);
      return { ok: false, reason: 'session-expired-api-401' };
    }

    // 严谨登录校验
    const hasLogoutBtn = (await page.locator('text=/Log out/i').count()) > 0;
    const hasPasswordBox = await page.locator('input[type="password"]').first().isVisible().catch(() => false);
    const isLoginUrl = page.url().includes('/login');

    if (!hasLogoutBtn && (hasPasswordBox || isLoginUrl)) {
      await takeScreenshot(page, `attempt${attemptIndex}-login-failed`);
      return { ok: false, reason: 'cookies-expired-or-not-logged-in' };
    }

    await exportFreshState(context, page);

    const availability = await page.evaluate(() => {
      try {
        const text = document.body.innerText;
        const usedAll = /All 5 hourly claims used/i.test(text);
        const remMatch = text.match(/(\d+)\s*\/\s*5\s*claims?/i);
        const refillMatch = text.match(/Claims refill in\s*(\d+:\d+(?::\d+)?)/i);
        return {
          remaining: usedAll ? 0 : remMatch ? parseInt(remMatch[1], 10) : null,
          refill: refillMatch ? refillMatch[1] : null,
        };
      } catch {
        return { remaining: null, refill: null };
      }
    });

    console.log(`[claim] remaining claims: ${availability.remaining === null ? 'unknown' : availability.remaining}`);

    if (availability.remaining === 0 || (availability.remaining === null && availability.refill && !/Ready/i.test(availability.refill))) {
      console.log(`[claim] currently in cooldown: ${availability.refill || 'unknown'}`);
      await takeScreenshot(page, `attempt${attemptIndex}-in-cooldown`);
      return { ok: true, reason: 'cooldown-or-already-claimed', cooldown: availability.refill || undefined, remaining: availability.remaining };
    }

    // 执行黑盒验证码求解
    await waitAndSolveTurnstile(page, attemptIndex);

    // 等待按钮解锁
    const isEnabled = await page.waitForFunction(() => {
      const isSecuring = document.body.innerText.includes('Securing your claim');
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent.includes('Claim 3 credits')
      );
      if (!btn || isSecuring) return false;
      const style = window.getComputedStyle(btn);
      return !btn.disabled &&
        btn.getAttribute('aria-disabled') !== 'true' &&
        style.pointerEvents !== 'none' &&
        style.cursor !== 'not-allowed';
    }, { timeout: 15000 }).catch(() => false);

    if (!isEnabled) {
      console.log('[claim] button still disabled or securing');
      await takeScreenshot(page, `attempt${attemptIndex}-btn-disabled`);
      return { ok: false, reason: 'button-disabled-verification-failed', invisibleChallenge: lastTurnstileInvisible };
    }

    const claim3Btn = page.locator('button:has-text("Claim 3 credits")').first();
    await claim3Btn.click({ timeout: 8000 });
    console.log('[claim] successfully clicked Claim 3 credits button');
    await sleep(4000);
    await takeScreenshot(page, `attempt${attemptIndex}-after-click-claim3`);

    const resultText = (await page.textContent('body').catch(() => '')) || '';
    const afterRefill = resultText.match(/Claims refill in\s*(\d+:\d+(?::\d+)?)/i);
    const usedAllAfter = /All 5 hourly claims used/i.test(resultText);
    const remAfterMatch = resultText.match(/(\d+)\s*\/\s*5\s*claims?/i);
    const remainingAfter = usedAllAfter ? 0 : remAfterMatch ? parseInt(remAfterMatch[1], 10) : null;
    console.log(`[claim] remaining after claim: ${remainingAfter === null ? 'unknown' : remainingAfter}`);

    const claimedOnce = (remainingAfter !== null && availability.remaining !== null && remainingAfter < availability.remaining) || /success|\+3/i.test(resultText);
    if (claimedOnce || (availability.remaining === null && !!afterRefill)) {
      await exportFreshState(context, page);
      return {
        ok: true,
        balance: latestKnownBalance ?? 'updated',
        remaining: remainingAfter,
        cooldown: afterRefill ? afterRefill[1] : undefined,
      };
    }

    await takeScreenshot(page, `attempt${attemptIndex}-unknown-result`);
    return { ok: false, reason: 'unknown-result' };
  } catch (err) {
    await takeScreenshot(page, `attempt${attemptIndex}-exception`);
    return { ok: false, reason: `exception: ${err.message.slice(0, 120)}` };
  } finally {
    try {
      await Promise.race([
        page.close({ runBeforeUnload: false }),
        sleep(3000),
      ]);
    } catch {}
  }
}

// 主程序入口
(async () => {
  const cooldownToSeconds = (value) => {
    if (!value) return null;
    const parts = String(value).split(':').map(Number);
    if (parts.some(Number.isNaN)) return null;
    return parts.reduce((total, n) => total * 60 + n, 0);
  };

  let result = { ok: false, reason: 'not-run' };
  const runStartedAt = Date.now();
  let claimedCount = 0;
  let failures = 0;
  let waitedShortCooldown = false;
  let freshAxentCookies = null;

  const discordConfigured = !!(DISCORD_COOKIES || DISCORD_LOCAL_STORAGE);
  let proactiveReloginFailedOnExpired = false;

  // 若令牌即将过期或已过期，先用独立 profile 完成 Discord 换票，再启动主会话
  if (discordConfigured) {
    const exp = storedAuthExpiresAt();
    const msLeft = exp ? exp - Date.now() : 0;
    console.log(`[relogin] stored token expiresAt=${exp ? new Date(exp).toISOString() : 'unknown'} (${Math.round(msLeft / 60000)} min left)`);
    if (!exp || msLeft < 90 * 60 * 1000) {
      console.log('[relogin] token expired or <90min left — attempting Discord OAuth relogin before claiming');
      reloginTried = true;
      const r = await reloginViaDiscord();
      console.log('[relogin] proactive relogin result:', JSON.stringify({ ok: r.ok, reason: r.reason, expiresAt: r.expiresAt, url: r.url }));
      if (r.ok) {
        freshAxentCookies = r.freshAxentCookies;
      } else if (exp && exp <= Date.now()) {
        proactiveReloginFailedOnExpired = true;
        result = { ok: false, reason: `proactive-relogin-failed:${r.reason}` };
      }
    } else {
      console.log('[relogin] token fresh enough, skipping proactive relogin');
    }
  }

  let mainSession = proactiveReloginFailedOnExpired ? null : await buildMainSession(freshAxentCookies);

  try {
    for (let attemptNo = 1; !proactiveReloginFailedOnExpired; attemptNo++) {
      if (attemptNo > 1 && Date.now() - runStartedAt > 12 * 60 * 1000) {
        console.log('[run] time budget (12min) exhausted before new attempt, stopping cleanly');
        break;
      }
      console.log(`[run] attempt ${attemptNo}`);
      result = await claimOnce(mainSession.context, attemptNo);
      console.log('[run] result:', JSON.stringify(result));

      if (result.reason === 'cooldown-or-already-claimed') {
        const cooldownSec = cooldownToSeconds(result.cooldown);
        if (claimedCount === 0 && !waitedShortCooldown && cooldownSec !== null && cooldownSec <= 12 * 60) {
          waitedShortCooldown = true;
          console.log(`[claim] short cooldown ${result.cooldown}, waiting ${cooldownSec + 15}s`);
          await sleep((cooldownSec + 15) * 1000);
          continue;
        }
        break;
      }

      if (result.ok) {
        claimedCount++;
        console.log(`[claim] claimed this run: ${claimedCount}`);
        if (claimedCount >= 5) break;

        const pacingDelay = 9000 + Math.floor(Math.random() * 6000);
        console.log(`[pacing] waiting ${(pacingDelay / 1000).toFixed(1)}s before next claim...`);
        await sleep(pacingDelay);
        continue;
      }

      failures++;

      const isSessionDead = result.reason === 'session-expired-api-401' || result.reason === 'cookies-expired-or-not-logged-in';
      if (isSessionDead) {
        if (discordConfigured && !reloginTried) {
          reloginTried = true;
          console.log(`[relogin] session dead (${result.reason}) — triggering Discord OAuth relogin immediately`);
          await mainSession.close();
          mainSession = null;
          const r = await reloginViaDiscord();
          console.log('[relogin] mid-run relogin result:', JSON.stringify({ ok: r.ok, reason: r.reason, expiresAt: r.expiresAt, url: r.url }));
          if (r.ok) {
            freshAxentCookies = r.freshAxentCookies;
            mainSession = await buildMainSession(freshAxentCookies);
            failures = 0;
            result = { ok: false, reason: 'relogin-ok-retry' };
            await sleep(3000);
            continue;
          }
        }
        console.log(`[run] stored session expired (${result.reason}); Discord relogin unavailable/failed — stopping`);
        break;
      }

      if (result.invisibleChallenge) {
        console.log('[run] invisible challenge on this attempt; treating as retryable verification failure');
      }
      if (Date.now() - runStartedAt > 12 * 60 * 1000) {
        console.log('[run] time budget (12min) exhausted, stopping before job timeout');
        break;
      }
      if (failures >= MAX_ATTEMPTS) break;

      if ((result.reason === 'button-disabled-verification-failed' || result.reason === 'unknown-result') && freshAuthJson) {
        console.log('[run] verification failed after relogin; keeping current session to protect the fresh token');
        await sleep(7000);
        continue;
      }
      if (result.reason === 'button-disabled-verification-failed' || result.reason === 'unknown-result') {
        console.log('[run] verification failed, relaunching browser with a fresh profile...');
        await mainSession.close();
        await sleep(30000);
        mainSession = await buildMainSession(freshAxentCookies);
      } else {
        await sleep(7000);
      }
    }

    console.log(`[claim] total claimed this run: ${claimedCount}`);

    // 会话有效时在结束前读取当前最新积分余额
    const sessionUnusable =
      !mainSession ||
      proactiveReloginFailedOnExpired ||
      result.reason === 'session-expired-api-401' ||
      result.reason === 'cookies-expired-or-not-logged-in';
    if (!sessionUnusable) {
      const finalBalance = await fetchFinalBalance(mainSession.context);
      if (finalBalance !== null) {
        result.balance = finalBalance;
        console.log(`[balance] final account credits: ${finalBalance}`);
      }
    }

    if (mainSession && (result.ok || freshAuthJson)) {
      await exportFreshState(mainSession.context, null).catch(() => {});
    } else if (!freshAuthJson) {
      console.log('[auth] run failed without fresh auth, aborting final secret export to prevent poisoning');
      if (fs.existsSync('fresh-cookies.json')) fs.unlinkSync('fresh-cookies.json');
      if (fs.existsSync('fresh-localstorage.json')) fs.unlinkSync('fresh-localstorage.json');
    }
  } finally {
    if (mainSession) await mainSession.close();
  }

  console.log('FINAL:', JSON.stringify(result));

  if (!result.ok && result.reason !== 'cooldown-or-already-claimed') {
    process.exitCode = 1;
  }
})();
