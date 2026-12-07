// ==UserScript==
// @name         UI Helper
// @namespace    local.ui.helper
// @version      1.1.20
// @description  Personal page helper for form filling and scheduled actions.
// @match        https://gs2027.com/*
// @run-at       document-idle
// @grant        none
// ---------------------------------------------------------------
// 分发/远程更新：把下面两行取消注释并改成你自己的托管地址，
// 每次改动记得递增上面的 @version（如 1.0.1 → 1.0.2），
// 其他电脑的 Tampermonkey 才会自动拉取新版本。
// @updateURL    https://raw.githubusercontent.com/Rainronin/ui-helper-kit/main/ui-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/Rainronin/ui-helper-kit/main/ui-helper.user.js
// ---------------------------------------------------------------
// ==/UserScript==

(() => {
  "use strict";

  /* ================= 常量 ================= */
  const API = "https://api.gs2027.com/api/v1";
  const TOKEN_KEY = "xinghe-auth-token-v1";
  const STORE_KEY = "gsbot:cfg:v1";
  const LOG_LIMIT = 300;
  const VERSION = "1.1.20";
  const TOKEN_MAX_AGE_MS = 240000;   // Turnstile 票超过 240s 视为临期，不再复用
  const TOKEN_RENEW_MS = 210000;     // 蹲池子期间备用票超过 210s 自动续新票

  /* ================= 配置 ================= */
  const DEFAULT_CFG = {
    pins: [],                 // 勾选的账户 PIN；空数组 = 自动选可用量最大的子账户
    amountMode: "all",        // all | fixed
    fixedAmount: 100,
    schedule: true,           // 是否定时
    at: "00:00:00",           // 目标时间
    prewarmSec: 90,           // 提前多少秒预热 token（留足人工勾选人机验证的时间）
    minGapMs: 2500,           // 两次提交之间的最小间隔，避免高频触发人机验证
    maxShotsPerWindow: 4,     // 单个 30s TOTP 窗口内最多打几发（未降级 4 发打满窗口；一旦转人工自动降档回 2 发）
    dryRun: true,             // 模拟运行：停在提交前
    stopOnFirstSuccess: true,
    maxAccounts: 1,
    maxAttempts: 120,         // 最大总尝试发数（成交或额度耗尽会自动停）
    quotaBuffer: 0.95,        // 重试且额度小于账户可用量时，用 95% 额度吸收并发缩水
    retryDelayMs: 1000,
    maxTurnstileRetry: 3,     // token 被判失效时最多重试几次
    cfgVer: 2,                // 配置迁移版本号
    words: [],                // 12 词助记词：不写进脚本，只存本机 localStorage["gsbot:words"]
    totpSecret: ""            // base32；只存本机 localStorage
  };

  const saveCfg = (c) => {
    try {
      const copy = Object.assign({}, c);
      delete copy.words; // 助记词独立存于 gsbot:words
      localStorage.setItem(STORE_KEY, JSON.stringify(copy));
    } catch (e) {}
  };
  const loadCfg = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      const c = Object.assign({}, DEFAULT_CFG, raw);
      // 一次性迁移旧版缓存中的过时默认值，避免覆盖新版推荐配置
      if (!raw.cfgVer || Number(raw.cfgVer) < 2) {
        if (Number(c.prewarmSec || 0) < 30) c.prewarmSec = DEFAULT_CFG.prewarmSec;
        if (Number(c.maxAttempts || 0) === 30) c.maxAttempts = DEFAULT_CFG.maxAttempts;
        if (Number(c.maxShotsPerWindow || 0) === 2) c.maxShotsPerWindow = DEFAULT_CFG.maxShotsPerWindow;
        c.cfgVer = 2;
        saveCfg(c);
      }
      return c;
    } catch (e) { return Object.assign({}, DEFAULT_CFG); }
  };

  const CFG = loadCfg();
  try {
    const w = JSON.parse(localStorage.getItem("gsbot:words") || "[]");
    if (Array.isArray(w) && w.length === 12) CFG.words = w;
  } catch (e) {}

  const S = {
    running: false,
    phase: "idle",
    log: [],
    clockOffset: 0,
    offsetLo: -Infinity,
    offsetHi: Infinity,
    bestRtt: Infinity,
    last: null,
    accounts: [],
    target: 0,
    quotaMax: null,
    lastSubmitAt: 0,
    tsDegraded: false,
    tsFastStreak: 0
  };
  const now = () => Date.now() + S.clockOffset;

  /* ================= 工具与防节流计时器 ================= */
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const hhmmss = (d) => pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  const stamp = () => { const d = new Date(now()); return hhmmss(d) + "." + pad(d.getMilliseconds(), 3); };

  // 使用内联 Web Worker 驱动定时，规避浏览器对非焦点窗口主线程 setTimeout 的 1s~60s 节流
  let timerWorker = null;
  let timerSeq = 0;
  const timerPending = new Map();
  const initWorkerTimer = () => {
    if (timerWorker !== null || typeof Worker === "undefined" || typeof Blob === "undefined") return;
    try {
      const code = "const m=new Map();onmessage=e=>{const{id,ms,cancel}=e.data||{};if(cancel){clearTimeout(m.get(id));m.delete(id);return;}const t=setTimeout(()=>{m.delete(id);postMessage(id);},ms);m.set(id,t);};";
      const url = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
      timerWorker = new Worker(url);
      URL.revokeObjectURL(url);
      timerWorker.onmessage = (e) => {
        const fn = timerPending.get(e.data);
        if (fn) { timerPending.delete(e.data); fn(); }
      };
      timerWorker.onerror = () => {
        timerWorker = false;
        const pending = [...timerPending.values()];
        timerPending.clear();
        for (const fn of pending) setTimeout(fn, 20);
      };
    } catch (e) {
      timerWorker = false;
    }
  };

  const rawSleep = (ms) => {
    const d = Math.max(0, Math.floor(ms));
    if (d === 0) return Promise.resolve();
    initWorkerTimer();
    if (timerWorker) {
      return new Promise((resolve) => {
        const id = ++timerSeq;
        timerPending.set(id, resolve);
        timerWorker.postMessage({ id, ms: d });
      });
    }
    return new Promise((r) => setTimeout(r, d));
  };

  // 可被换代锁立即打断的分片睡眠
  const sleep = async (ms, isStale) => {
    const end = Date.now() + Math.max(0, ms);
    while (true) {
      if (isStale && isStale()) return false;
      const left = end - Date.now();
      if (left <= 0) return true;
      await rawSleep(Math.min(left, 250));
    }
  };

  const sleepUntil = async (ts, isStale) => {
    while (true) {
      if (isStale && isStale()) return false;
      const r = ts - now();
      if (r <= 0) return true;
      await rawSleep(Math.min(r, 1000));
    }
  };

  const sleepUntilTight = async (ts, isStale) => {
    while (true) {
      if (isStale && isStale()) return false;
      const r = ts - now();
      if (r <= 0) return true;
      await rawSleep(r > 200 ? 40 : Math.max(1, Math.floor(r)));
    }
  };

  // 短提示音：后台遮挡或转人工验证时提醒切回窗口
  const beep = (freq = 880, durMs = 160) => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => { try { osc.stop(); ctx.close(); } catch (e) {} }, durMs);
    } catch (e) {}
  };

  const log = (msg, extra) => {
    const row = { t: stamp(), msg, extra: extra || null };
    S.log.push(row);
    if (S.log.length > LOG_LIMIT) S.log.shift();
    try {
      const arr = JSON.parse(localStorage.getItem("gsbot:log") || "[]");
      arr.push(row);
      localStorage.setItem("gsbot:log", JSON.stringify(arr.slice(-500)));
    } catch (e) {}
    UI.renderLog();
    console.log("[GSBot]", msg, extra || "");
  };

  /* ================= TOTP 与网络请求 ================= */
  const cleanBase32 = (s) => String(s || "").toUpperCase().replace(/[\s=-]+/g, "");

  const b32decode = (s) => {
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const c of cleanBase32(s)) {
      const i = A.indexOf(c);
      if (i < 0) continue;
      bits += i.toString(2).padStart(5, "0");
    }
    const out = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
    return new Uint8Array(out);
  };

  let hmacKey = null;
  let hmacSecret = "";
  const totp = async () => {
    const sec = cleanBase32(CFG.totpSecret);
    if (!sec) throw new Error("未配置 TOTP 种子");
    if (!hmacKey || hmacSecret !== sec) {
      hmacKey = await crypto.subtle.importKey(
        "raw", b32decode(sec), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]
      );
      hmacSecret = sec;
    }
    const ctr = Math.floor(now() / 30000);
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint32(0, Math.floor(ctr / 0x100000000));
    dv.setUint32(4, ctr >>> 0);
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, buf));
    const off = sig[sig.length - 1] & 0x0f;
    const v = (((sig[off] & 0x7f) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3]) % 1000000;
    return String(v).padStart(6, "0");
  };

  const otpWin = () => Math.floor(now() / 30000);
  const otpRemainMs = () => 30000 - (((now() % 30000) + 30000) % 30000);
  const otpRemain = () => Math.ceil(otpRemainMs() / 1000);

  const readToken = () => {
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (!raw) return "";
    try {
      const o = JSON.parse(raw);
      return o.token || o.accessToken || o.access_token || o.value || raw;
    } catch (e) { return raw; }
  };

  const updateClockFromHeader = (dateHdr, tReq, tRes) => {
    if (!dateHdr) return;
    const rtt = tRes - tReq;
    // 慢请求（>=2.5s，如开抢拥堵 10~30s）绝不用于校时，防止把排队耗时算进时钟偏移污染 TOTP
    if (rtt < 0 || rtt >= 2500) return;
    const srvSecMs = Date.parse(dateHdr);
    if (Number.isNaN(srvSecMs)) return;
    // HTTP Date 头向下取整到秒：真实服务器时间落在 [srvSecMs, srvSecMs + 999]
    // 用区间交集法收窄偏差范围；若本机 NTP 正常（0 在区间内）则保持 0 偏移，杜绝整秒截断引起的抢跑或±1s跳变
    const mid = tReq + rtt / 2;
    const margin = rtt / 2 + 30;
    const lo = Math.floor(srvSecMs - mid - margin);
    const hi = Math.ceil(srvSecMs + 999 - mid + margin);
    if (lo > S.offsetHi || hi < S.offsetLo) {
      S.offsetLo = lo;
      S.offsetHi = hi;
    } else {
      S.offsetLo = Math.max(S.offsetLo, lo);
      S.offsetHi = Math.min(S.offsetHi, hi);
    }
    if (rtt < S.bestRtt) S.bestRtt = rtt;
    S.clockOffset = (S.offsetLo <= 0 && 0 <= S.offsetHi)
      ? 0
      : Math.round((S.offsetLo + S.offsetHi) / 2);
  };

  const api = async (path, body, timeoutMs = 8000) => {
    const tok = readToken();
    if (!tok) throw new Error("登录令牌不存在，请确认已登录且在本页");
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl && timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    const tReq = Date.now();
    try {
      const r = await fetch(API + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + tok },
        body: JSON.stringify(body || {}),
        signal: ctrl ? ctrl.signal : undefined
      });
      const tRes = Date.now();
      updateClockFromHeader(r.headers.get("date"), tReq, tRes);
      const txt = await r.text();
      let j = null;
      try { j = JSON.parse(txt); } catch (e) {}
      if (!j) throw new Error("非 JSON 响应 " + r.status);
      return j;
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("请求超时（>" + Math.round(timeoutMs / 1000) + "s）");
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  /* ================= Turnstile ================= */
  const tokenInput = () => document.querySelector('[name="cf-turnstile-response"]');
  const curToken = () => { const e = tokenInput(); return e ? e.value : ""; };
  const usedTokens = new Set();   // 服务端严格一次性消费，所有发出的票必记入此集合

  const waitVisible = async (maxMs = 180000, isStale) => {
    if (!document.hidden) return true;
    log("⚠️ 页面在后台，Turnstile 无法出票，请切回该标签页");
    beep(660, 200);
    const t0 = Date.now();
    while (document.hidden && Date.now() - t0 < maxMs) {
      if (!(await sleep(250, isStale))) return false;
    }
    if (document.hidden) return false;
    log("页面已回到前台");
    return true;
  };

  // 换 token：未消费且未要求强制刷新时直接复用，避免无意义 reset 触发人工勾选
  const getToken = async (opts = {}) => {
    const isStale = opts.isStale;
    if (isStale && isStale()) throw new Error("已停止");
    if (!window.turnstile || typeof window.turnstile.reset !== "function" || !tokenInput()) {
      throw new Error("Turnstile 组件不在本页：请确认停留在挂卖「安全确认」页（步骤 3/3）");
    }
    const cur = curToken();
    if (!opts.force && cur && !usedTokens.has(cur)) {
      return { token: cur, ms: 0, cached: true };
    }
    if (!(await waitVisible(180000, isStale))) throw new Error("页面一直不在前台或已停止，取不到 Turnstile token");
    const before = curToken();
    if (before) usedTokens.add(before); // 即将被 reset 替换的旧值标记作废，防止读回旧值
    const t0 = Date.now();
    try { window.turnstile.reset(); } catch (e) {}
    let warned = false;
    let degraded = false;
    const limit = opts.timeoutMs || 90000;
    while (Date.now() - t0 < limit) {
      if (!(await sleep(200, isStale))) throw new Error("已停止");
      if (document.hidden) {
        if (!(await waitVisible(180000, isStale))) throw new Error("页面在后台，取票中断");
      }
      const v = curToken();
      if (v && v !== before && !usedTokens.has(v)) {
        const ms = Date.now() - t0;
        if (ms > 13000) {
          S.tsDegraded = true;
          S.tsFastStreak = 0;
        } else if (ms <= 6500) {
          S.tsFastStreak = (S.tsFastStreak || 0) + 1;
          if (S.tsDegraded && S.tsFastStreak >= 4) {
            S.tsDegraded = false;
            log("Turnstile 连续 4 次极速静默出票，单窗发数恢复至 " + Math.max(1, Number(CFG.maxShotsPerWindow || 4)));
          }
        } else {
          S.tsFastStreak = 0;
        }
        return { token: v, ms };
      }
      const elapsed = Date.now() - t0;
      if (!warned && elapsed > 8000) {
        warned = true;
        beep(520, 220);
        log("⚠️ 人机验证耗时 >8s：若出现勾选框请手动点击，脚本会继续等待");
      }
      if (!degraded && elapsed > 13000) {
        degraded = true;
        S.tsDegraded = true;
        S.tsFastStreak = 0;
        log("人机验证耗时 >13s（疑似转人工），单窗发数暂降档至 2，连续 4 次快票后自动恢复");
      }
    }
    throw new Error("等不到 Turnstile token（页面需在前台；若为人工勾选请手动完成）");
  };

  /* ================= 业务 ================= */
  const prepare = async (timeoutMs = 8000) => {
    const j = await api("/gs/sell/prepare", {}, timeoutMs);
    if (j.code !== 0) throw new Error("prepare 失败：" + (j.message || j.code));
    const d = j.data || {};
    return {
      accounts: d.accounts || [],
      security: d.security || {},
      rules: d.rules || {},
      quota: d.region_quota || {},
      forbid: d.forbid_window || {},
      sellEnabled: !!d.sell_enabled,
      price: d.current_price,
      position: (d.security && d.security.mnemonic_challenge && d.security.mnemonic_challenge[0])
        ? Number(d.security.mnemonic_challenge[0].position) : null,
      googleRequired: !!(d.security && d.security.google_required)
    };
  };

  const fetchPendingOrders = async () => {
    const j = await api("/gs/my/sell/list", {}, 8000);
    const list = (j.data && j.data.list) || [];
    return list.filter(x => !/DONE|CANCEL|FAIL|REJECT/i.test(String(x.status || "")));
  };

  const pendingPins = async () => {
    try {
      const active = await fetchPendingOrders();
      return new Set(active.map(x => x.member && Number(x.member.pin)).filter(Boolean));
    } catch (e) {
      log("查重失败，跳过", { err: e.message });
      return new Set();
    }
  };

  const pickAccounts = (prep, skip) => {
    const min = Number(prep.rules.min_amount_sub || prep.rules.min_amount_main || 100) || 100;
    let list = (prep.accounts || []).filter(a => a && a.member);
    if (CFG.pins.length) {
      list = list.filter(a => CFG.pins.includes(Number(a.member.pin)))
        .sort((x, y) => CFG.pins.indexOf(Number(x.member.pin)) - CFG.pins.indexOf(Number(y.member.pin)));
    } else {
      list = list.filter(a => a.member.kind === "ACCOUNT_KIND_SUB")
        .sort((x, y) => Number(y.available_gs || 0) - Number(x.available_gs || 0));
    }
    return list.filter(a => Number(a.available_gs || 0) >= Math.max(1, min) && !skip.has(Number(a.member.pin)));
  };

  // 额度换算：daily_remain 是金额(EP)，可挂上限 = floor(额度 / 价格)
  const applyQuota = (p) => {
    const priceN = Number(p.price || 0);
    const quotaN = Number((p.quota || {}).daily_remain || 0);
    const minQty = Number(p.rules.min_amount_sub || p.rules.min_amount_main || 100) || 100;
    if ((p.quota || {}).enabled !== false && priceN > 0 && p.quota && p.quota.daily_remain !== undefined) {
      S.quotaMax = Math.max(0, Math.floor(quotaN / priceN));
    } else {
      S.quotaMax = null;
    }
    return { priceN, quotaN, minQty, qmax: S.quotaMax };
  };

  const amountFor = (acc, ignoreQuota) => {
    const avail = Math.floor(Number(acc.available_gs || 0));
    let a = CFG.amountMode === "fixed" ? Math.min(avail, Math.floor(CFG.fixedAmount || 0)) : avail;
    // 0 点盲打首发（ignoreQuota=true）完全不看旧额度，直接按账户全量出击；
    // 后续重试仅在“池子上限小于目标量”时按池子上限×缓冲系数截断，池子够大时绝不打折
    if (!ignoreQuota && S.quotaMax != null && S.quotaMax < a) {
      const factor = CFG.quotaBuffer || 0.95;
      a = Math.min(S.quotaMax, Math.max(100, Math.floor(S.quotaMax * factor)));
    }
    return a;
  };

  const targetTime = () => {
    const [h, m, s] = (CFG.at || "00:00:00").split(":").map(Number);
    const d = new Date(now());
    d.setHours(h || 0, m || 0, s || 0, 0);
    if (d.getTime() <= now()) d.setDate(d.getDate() + 1);
    return d.getTime();
  };

  // 蹲额度池刷新：每 900ms 轮询 prepare，同时后台静默备好一张新票，池子一刷出来即可 0ms 瞬发
  const waitForQuotaPool = async (initialPrep, needPrefetch, currentReady, isStale) => {
    let prep = initialPrep;
    let q = applyQuota(prep);
    let readyTok = currentReady && currentReady.token && !usedTokens.has(currentReady.token) ? currentReady : null;
    let prefetchJob = null;
    let lastPrefetchFailAt = 0;

    const ensurePrefetch = () => {
      if (CFG.dryRun || prefetchJob) return;
      if (lastPrefetchFailAt && Date.now() - lastPrefetchFailAt < 15000) return;
      const expired = readyTok && (Date.now() - readyTok.at > TOKEN_RENEW_MS);
      if ((!readyTok || expired) && (needPrefetch || expired)) {
        const t0 = Date.now();
        prefetchJob = getToken({ force: !!expired || usedTokens.size > 0, isStale })
          .then((res) => {
            if (res && res.token) {
              readyTok = { token: res.token, at: Date.now(), ms: res.ms };
              lastPrefetchFailAt = 0;
              log("蹲额度期间备票就绪", { ms: Date.now() - t0, len: res.token.length });
            }
          })
          .catch((e) => {
            lastPrefetchFailAt = Date.now();
            log("蹲额度备票失败，15s 后再试或出池现场取", { err: e.message });
          })
          .finally(() => { prefetchJob = null; });
      }
    };

    const start = Date.now();
    const deadline = start + 900000; // 最多蹲 15 分钟
    let pErr = 0;
    let pollCount = 0;

    while (q.qmax != null && q.qmax < q.minQty) {
      if (isStale()) return { aborted: true };
      if (Date.now() > deadline) {
        log("额度 15 分钟内未恢复（剩 " + q.quotaN.toFixed(2) + " EP），停止");
        return { exhausted: true, prep, q, readyTok };
      }
      ensurePrefetch();
      if (pollCount % 5 === 0) {
        log("额度不足（剩 " + q.quotaN.toFixed(2) + " EP，需 ≥ " + (q.minQty * q.priceN).toFixed(2) + " EP），等池子刷新…");
      }
      pollCount++;
      const gap = Date.now() - start < 120000 ? 900 : 2000;
      if (!(await sleep(gap, isStale))) return { aborted: true };
      try {
        prep = await prepare(6000);
        pErr = 0;
        q = applyQuota(prep);
      } catch (e) {
        pErr++;
        const back = Math.min(10000, 1200 * pErr);
        log("prepare 异常（" + e.message + "），退避 " + back + "ms");
        if (!(await sleep(back, isStale))) return { aborted: true };
      }
    }

    if (prefetchJob) {
      try { await prefetchJob; } catch (e) {}
    }
    return { prep, q, readyTok };
  };

  // 单发提交：负责票据获取与登记、最小间隔与 TOTP 换窗保护、慢请求防重确认
  const submitOne = async (prep, acc, readyTok, ignoreQuota, winTracker, isStale) => {
    const pin = Number(acc.member.pin);
    const amount = amountFor(acc, ignoreQuota);
    if (amount < 100) throw new Error("可卖数量不足 100 GS（当前 " + amount + "）");
    const position = prep.position;
    if (!position) throw new Error("服务端没有下发抽题序号");
    const word = CFG.words[position - 1];
    if (!word) throw new Error("助记词表缺少第 " + position + " 个词");

    let ts = null;
    if (readyTok && readyTok.token && readyTok.at && (Date.now() - readyTok.at < TOKEN_MAX_AGE_MS) && !usedTokens.has(readyTok.token)) {
      ts = { token: readyTok.token, ms: 0, warmed: true };
    } else {
      ts = await getToken({ force: usedTokens.size > 0, isStale });
    }
    if (!ts || !ts.token) throw new Error("取不到可用的 Turnstile 票");

    // 遵守两次提交最小间隔（默认 ≥2.5s），防止触发高频风控
    if (S.lastSubmitAt > 0) {
      const gapWait = (CFG.minGapMs || 2500) - (now() - S.lastSubmitAt);
      if (gapWait > 0) {
        if (!(await sleep(gapWait, isStale))) throw new Error("已停止");
      }
    }

    // TOTP 窗口保护：剩余不足 2.5s 时精确等到跨入新窗口（避免在途拥堵导致服务端验码跨窗过期）
    const remMs = otpRemainMs();
    if (remMs < 2500) {
      const waitW = remMs + 80;
      log("TOTP 临近换窗，精确等待 " + (waitW / 1000).toFixed(2) + "s");
      if (!(await sleep(waitW, isStale))) throw new Error("已停止");
    }

    const code = await totp();
    const curW = otpWin();
    if (winTracker.win !== curW) {
      winTracker.win = curW;
      winTracker.shots = 0;
    }

    const body = {
      amount: String(amount),
      google_code: prep.googleRequired ? code : "",
      mnemonic: [{ position, word: String(word) }],
      son_id: Number(acc.member.id),
      turnstile_token: ts.token
    };

    log("提交 " + pin, {
      amount, position, word,
      tokenMs: ts.ms, tokenLen: ts.token.length,
      otpRemain: otpRemain(), winShot: winTracker.shots + 1
    });

    if (CFG.dryRun) {
      S.phase = "dry-run";
      log("模拟运行：已停在提交前");
      return {
        ok: true, dryRun: true, pin, amount,
        body: Object.assign({}, body, { turnstile_token: "<" + ts.token.length + " chars>", google_code: "<hidden>" })
      };
    }

    // 一旦决定发送，立即记入已消费票集合，杜绝后续误复用
    usedTokens.add(ts.token);
    S.lastSubmitAt = now();
    winTracker.shots++;

    let j = null;
    let netTries = 0;
    while (true) {
      const tSub = Date.now();
      try {
        j = await api("/gs/sell/submit", body, 28000);
        break;
      } catch (e) {
        const elapsed = Date.now() - tSub;
        // 仅当连接在 1.5s 内快速失败（请求大概率未送达服务端）时，才复用原票快速重发
        if (elapsed < 1500 && netTries < 2) {
          netTries++;
          const wait = netTries === 1 ? 150 : 350;
          log("连接瞬断（" + elapsed + "ms），快速重发 " + netTries + "/2", { err: e.message });
          if (!(await sleep(wait, isStale))) throw new Error("已停止");
          continue;
        }
        // 慢超时/长耗时断连（请求可能已在服务端处理）：先查挂卖列表确认是否已成交，防止重复或漏报
        log("提交响应异常（耗时 " + elapsed + "ms），核查是否已在服务端建单…", { err: e.message });
        try {
          const active = await fetchPendingOrders();
          const hit = active.find(x => x.member && Number(x.member.pin) === pin);
          if (hit) {
            log("✅ 核查确认服务端已建单成功 " + pin, { order: hit.sell_order_id || hit.id || null, status: hit.status });
            return { ok: true, pin, amount, code: 0, message: "CONFIRMED_BY_LIST", data: hit };
          }
        } catch (ce) {
          log("核查挂卖列表失败", { err: ce.message });
        }
        return { ok: false, pin, amount, code: -1, message: "NETWORK_ERROR: " + e.message, data: null };
      }
    }

    const ok = j.code === 0;
    log(ok ? "✅ 挂卖成功 " + pin : "❌ 被拒 " + pin, { code: j.code, message: j.message, data: j.data || null });
    return { ok, pin, amount, code: j.code, message: j.message, data: j.data || null };
  };

  const stopRun = () => {
    window.__gsGen = (window.__gsGen || 0) + 1;
    S.phase = "stopped";
    S.running = false;
    S.target = 0;
    log("已请求停止");
    UI.renderStatus();
  };

  const run = async () => {
    if (S.running) return "已在运行";
    if (!readToken()) { log("未登录，终止"); return "no-token"; }
    if (!cleanBase32(CFG.totpSecret)) { log("请先填 TOTP 种子"); return "no-secret"; }
    if (!CFG.words || CFG.words.length !== 12) { log("请先在面板填 12 个助记词（只存本机）"); return "no-words"; }
    if (!window.turnstile || !tokenInput()) {
      log("当前页面没有 Turnstile 组件：请先在挂卖流程走到「安全确认」页（步骤 3/3）再点开始");
      S.phase = "need-security-step";
      return "no-widget";
    }
    if (document.hidden) { log("页面在后台：请先把浏览器窗口切到前台再点开始"); return "need-visible"; }

    S.running = true;
    S.phase = "running";
    S.tsDegraded = false;
    S.tsFastStreak = 0;
    const gen = (window.__gsGen = (window.__gsGen || 0) + 1);
    const stale = () => window.__gsGen !== gen;
    const results = [];
    S.last = results;

    const baseTitle = document.title;
    let tick = null;
    let patrol = null;
    let releaseLock = null;

    // 申请 Web Lock 阻止浏览器休眠/冻结当前标签页
    if (navigator.locks && typeof navigator.locks.request === "function") {
      try {
        navigator.locks.request("gsbot-active-run", () => new Promise((r) => { releaseLock = r; })).catch(() => {});
      } catch (e) {}
    }
    const onBeforeUnload = (e) => {
      if (!S.running) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    try {
      log("引擎启动 v" + VERSION, { dryRun: CFG.dryRun, at: CFG.schedule ? CFG.at : "立即", pins: CFG.pins.length ? CFG.pins : "自动" });

      // 校时
      try {
        await prepare(6000);
        const rttNote = Number.isFinite(S.bestRtt) ? ("（RTT " + S.bestRtt + "ms）") : "（服务端未暴露 Date 头，沿用本机时钟）";
        log("校时完成，偏移 " + S.clockOffset + "ms" + rttNote);
      }
      catch (e) { log("校时失败", { err: e.message }); }
      if (stale()) return "superseded";

      let warmTok = null, prep = null, cands = null, target = 0, ready = null, skipSet = new Set();

      // 全程巡检可见性与 Turnstile 组件是否仍在 DOM 中（防 SPA 切换冲掉组件而浑然不知）
      let lastWarn = 0;
      patrol = setInterval(() => {
        if (stale()) return;
        const noWidget = !tokenInput();
        if (document.hidden || noWidget) {
          const tag = document.hidden ? "⚠️ 页面在后台 " : "⚠️ 离开安全确认页 ";
          if (document.title.indexOf("⚠️") !== 0) document.title = tag + baseTitle;
          if (Date.now() - lastWarn > 20000) {
            lastWarn = Date.now();
            beep(660, 180);
            log(document.hidden
              ? "⚠️ 页面在后台：Turnstile 不会出票且定时器易漂移，请切回最前"
              : "⚠️ 页面上找不到 Turnstile 组件：请确认未离开「安全确认」页");
          }
        } else if (document.title !== baseTitle) {
          document.title = baseTitle;
          log("页面状态已恢复正常");
        }
      }, 2000);

      if (CFG.schedule) {
        S.phase = "waiting";
        target = targetTime();
        S.target = target;
        tick = setInterval(() => UI.renderStatus(), 1000);
        log("目标时间 " + new Date(target).toLocaleString("zh-CN"), {});

        if (!(await sleepUntil(target - Math.max(5, CFG.prewarmSec) * 1000, stale))) return "superseded";

        S.phase = "prewarm";
        log("开卖前自检", {
          hidden: document.hidden,
          tokenInput: !!tokenInput(),
          words: (CFG.words || []).length,
          secretLen: cleanBase32(CFG.totpSecret).length,
          pins: CFG.pins
        });
        if (document.hidden) log("⚠️ 自检未通过：页面在后台，预热会一直等到你切回前台");

        log("开始预热");
        try {
          const tPre = Date.now();
          const [tsR, pR, skR] = await Promise.allSettled([
            getToken({ force: true, timeoutMs: 90000, isStale: stale }),
            prepare(8000),
            pendingPins()
          ]);
          if (stale()) return "superseded";
          const ts = tsR.status === "fulfilled" ? tsR.value : null;
          const p0 = pR.status === "fulfilled" ? pR.value : null;
          skipSet = skR.status === "fulfilled" ? skR.value : new Set();
          if (ts && ts.token) {
            warmTok = { token: ts.token, at: Date.now(), ms: ts.ms };
            log("token 就绪", { ms: ts.ms, len: ts.token.length, totalMs: Date.now() - tPre });
          }
          if (!ts || !p0) {
            throw new Error((tsR.reason && tsR.reason.message) || (pR.reason && pR.reason.message) || "预热失败");
          }

          const qq = applyQuota(p0);
          const c0 = pickAccounts(p0, skipSet).slice(0, Math.max(1, CFG.maxAccounts));
          if (p0.sellEnabled && c0.length) {
            ready = { prep: p0, q: qq, cands: c0 };
            log("预热就绪", {
              position: p0.position, price: p0.price, remainEP: qq.quotaN, maxQty: qq.qmax,
              pins: c0.map(a => Number(a.member.pin)), skip: [...skipSet], totalMs: Date.now() - tPre
            });
          } else {
            log("预热参数未全就绪（窗口未开或无可用账户），临门/开窗再探", { enabled: p0.sellEnabled, cands: c0.length });
          }
        } catch (e) {
          if (stale()) return "superseded";
          log("预热失败，开窗后重新取", { err: e.message });
        }

        // 临门刷新：T-2s 只刷新一次 prepare（复用预热已查好的 skipSet，省一次请求），获取最新抽题序号
        if (target - now() > 1200) {
          if (!(await sleepUntil(target - 2000, stale))) return "superseded";
          try {
            const pF = await prepare(1600);
            const qF = applyQuota(pF);
            const cF = pickAccounts(pF, skipSet).slice(0, Math.max(1, CFG.maxAccounts));
            if (pF.sellEnabled && cF.length) {
              ready = { prep: pF, q: qF, cands: cF };
              log("临门刷新", { position: pF.position, remainEP: qF.quotaN, maxQty: qF.qmax, pins: cF.map(a => Number(a.member.pin)) });
            } else {
              log("临门刷新未开放，沿用预热参数或到点轮询", { enabled: pF.sellEnabled, cands: cF.length });
            }
          } catch (e) {
            log("临门刷新超时/失败，沿用预热参数", { err: e.message });
          }
        }

        // 对齐服务端 00:00:00.020（跨过整点与 30s TOTP 换窗边界，消除提前 150ms 触发的 2s 换窗罚站）
        if (!(await sleepUntilTight(target + 20, stale))) return "superseded";
        if (tick) { clearInterval(tick); tick = null; }
        S.target = 0;
        log("到达 " + CFG.at, { driftMs: Math.round(now() - target) });
      }

      S.phase = "running";
      let blindFirstShot = false;
      if (ready && ready.cands && ready.cands.length) {
        prep = ready.prep;
        const q = applyQuota(prep);
        cands = ready.cands;
        blindFirstShot = true; // 定时快路径首发：不等额度、不拿旧额度截断，直接按账户全量开火
        log("直接开火（首发全量，不等额度）", {
          driftMs: target ? Math.round(now() - target) : 0,
          remainEP: q.quotaN, price: q.priceN, maxQty: q.qmax,
          position: prep.position,
          pins: cands.map(a => Number(a.member.pin))
        });
      } else {
        // 开窗等待：前 10 秒每 250ms 高频探测 sell_enabled，之后 1s
        const openStart = Date.now();
        const openDeadline = openStart + 120000;
        let tries = 0;
        while (true) {
          if (stale()) return "superseded";
          try {
            prep = await prepare(6000);
          } catch (e) {
            log("prepare 失败（" + e.message + "），1.2s 后重试");
            if (!(await sleep(1200, stale))) return "superseded";
            continue;
          }
          tries++;
          if (prep.sellEnabled) break;
          if (Date.now() > openDeadline) { log("120s 内窗口未开放，终止"); S.phase = "timeout"; return "timeout"; }
          const gap = (Date.now() - openStart < 10000) ? 250 : 1000;
          if (tries % 15 === 1) log("窗口未开放，继续探…", { forbid: prep.forbid, gap });
          if (!(await sleep(gap, stale))) return "superseded";
        }
        log("窗口已开放", { position: prep.position, accounts: prep.accounts.length, price: prep.price });

        // 等待额度池到位（同时后台备好首张票）
        const poolRes = await waitForQuotaPool(prep, false, warmTok, stale);
        if (poolRes.aborted) return "superseded";
        if (poolRes.exhausted) { S.phase = "quota-exhausted"; return "quota-exhausted"; }
        prep = poolRes.prep;
        warmTok = poolRes.readyTok || warmTok;
        log("额度换算", { remainEP: poolRes.q.quotaN, price: poolRes.q.priceN, maxQty: poolRes.q.qmax, minQty: poolRes.q.minQty });

        if (!skipSet.size) skipSet = await pendingPins();
        if (skipSet.size) log("跳过已有未完成挂卖的账户", { pins: [...skipSet] });
        cands = pickAccounts(prep, skipSet).slice(0, Math.max(1, CFG.maxAccounts));
        if (!cands.length) { log("没有符合条件的账户"); S.phase = "no-account"; return "no-account"; }
        log("目标账户", { pins: cands.map(a => Number(a.member.pin)) });
      }

      const FATAL = ["COMMON_UNAUTHENTICATED", "GS_SELL_MIN_QTY", "GS_SELL_ACCOUNT", "GS_SELL_AMOUNT", "GS_SELL_SON_ID", "GS_SELL_DISABLED"];
      const baseMaxPerWin = Math.max(1, Number(CFG.maxShotsPerWindow || 4));

      for (const acc of cands) {
        let tsFail = 0;
        let readyTok = warmTok;
        warmTok = null;
        let nextPrep = prep; // 首轮直接复用已拿到的 prep，后续若并行重拉过也可直接复用
        const winTracker = { win: -1, shots: 0 };

        for (let attempt = 1; attempt <= Math.max(1, CFG.maxAttempts); attempt++) {
          if (stale()) return "superseded";
          try {
            const isBlindFirst = (attempt === 1 && blindFirstShot);
            if (!nextPrep) {
              nextPrep = await prepare(6000);
            }
            let curPrep = nextPrep;
            nextPrep = null;

            if (!isBlindFirst) {
              const qCheck = applyQuota(curPrep);
              if (qCheck.qmax != null && qCheck.qmax < qCheck.minQty) {
                // 额度尚未刷出（例如 0 点盲打第一枪被 QUOTA 拒后立刻进到这里）：马上每 900ms 蹲池子 + 并行备新票！
                const waited = await waitForQuotaPool(curPrep, true, readyTok, stale);
                if (waited.aborted) return "superseded";
                if (waited.exhausted) { S.phase = "quota-exhausted"; break; }
                curPrep = waited.prep;
                readyTok = waited.readyTok || readyTok;
                log("额度已到位，立即出击", { remainEP: waited.q.quotaN, maxQty: waited.q.qmax, hasWarmToken: !!(readyTok && readyTok.token) });
              }
            }

            const r = await submitOne(curPrep, acc, readyTok, isBlindFirst, winTracker, stale);
            readyTok = null;
            results.push(r);
            if (r.ok) break;
            if (CFG.dryRun) { S.phase = "dry-run"; return "dry-run"; }

            const msgStr = String(r.message || "");
            if (FATAL.some(k => msgStr.indexOf(k) === 0) || /助记词|MNEMONIC/i.test(msgStr)) {
              log("终态错误，停止重试", { message: r.message });
              break;
            }
            if (msgStr === "GS_SELL_TURNSTILE_FAILED") {
              tsFail++;
              log("Turnstile 被判失效，强制换新票重试（" + tsFail + "/" + CFG.maxTurnstileRetry + "）");
              if (tsFail >= (CFG.maxTurnstileRetry || 3)) { log("换票重试达到上限，停止该账户"); break; }
            }
            if (attempt >= CFG.maxAttempts) break;

            // 兜底：若服务端明确报 Google 码错误（极端跨窗或时钟偏移），重新校时并等下一 30s 窗口
            if (/GOOGLE/i.test(msgStr)) {
              const waitNext = otpRemainMs() + 120;
              const wakeAt = now() + waitNext;
              log("Google 码被拒，重新校时并等下一窗口 " + (waitNext / 1000).toFixed(1) + "s");
              const pf = getToken({ force: true, isStale: stale }).catch(() => null);
              let prepJob = null;
              if (waitNext > 2200) {
                if (!(await sleepUntil(wakeAt - 2000, stale))) return "superseded";
                prepJob = prepare(6000).catch(() => null);
                if (!(await sleepUntilTight(wakeAt, stale))) return "superseded";
              } else {
                prepJob = prepare(6000).catch(() => null);
                if (!(await sleepUntilTight(wakeAt, stale))) return "superseded";
              }
              const [tok, pPre] = await Promise.all([pf, prepJob]);
              if (tok && tok.token) readyTok = { token: tok.token, at: Date.now(), ms: tok.ms };
              if (pPre) nextPrep = pPre;
              continue;
            }

            // 若因 QUOTA 被拒：不干等 30s 窗口！直接进入下一轮开头查最新 prepare（池子未刷则每 900ms 蹲，池子已刷但小于全量则按上限补刀）
            if (/QUOTA/i.test(msgStr)) {
              log("触发限额（" + attempt + "/" + CFG.maxAttempts + "），立即核查最新额度池…");
              continue;
            }

            // BUSY / SETTLING / 网络异常：Google 码在 30s 窗口内可重复使用！
            // 未发生人机降级时单窗最多打 baseMaxPerWin（默认 4 发）把 30s 窗口打满；
            // 一旦触发人工验证警告，自动降档回 2 发/窗保护风控；打满后在跨窗前 2s 并行预取新票 + prepare，跨窗 0ms 瞬发。
            const curW = otpWin();
            const curMaxWin = S.tsDegraded ? Math.min(2, baseMaxPerWin) : baseMaxPerWin;
            const canShootSameWin = (winTracker.win !== curW) || (winTracker.shots < curMaxWin);
            if (canShootSameWin && otpRemainMs() >= 4500) {
              log("同窗口补刀准备（并行换新票 + 刷新抽题序号）…", { lastError: r.message, cap: curMaxWin });
              const tPf = Date.now();
              const [tokR, pR] = await Promise.allSettled([
                getToken({ force: true, isStale: stale }),
                prepare(6000)
              ]);
              if (stale()) return "superseded";
              if (tokR.status === "fulfilled" && tokR.value && tokR.value.token) {
                readyTok = { token: tokR.value.token, at: Date.now(), ms: tokR.value.ms };
              }
              if (pR.status === "fulfilled" && pR.value) {
                nextPrep = pR.value;
              }
              log("补刀就绪", { ms: Date.now() - tPf, hasToken: !!readyTok, hasPrep: !!nextPrep });
            } else {
              const toWindow = Math.max((winTracker.win === curW ? otpRemainMs() + 80 : 0), (CFG.minGapMs || 2500) - (now() - S.lastSubmitAt));
              if (toWindow > 0) {
                log("本窗口已打满，等下一窗口 " + (toWindow / 1000).toFixed(1) + "s（并行预取新票与抽题）", { lastError: r.message, cap: curMaxWin });
                const tPf = Date.now();
                const wakeAt = now() + toWindow;
                const pf = getToken({ force: true, isStale: stale }).catch(() => null);
                let prepJob = null;
                if (toWindow > 2200) {
                  if (!(await sleepUntil(wakeAt - 2000, stale))) return "superseded";
                  prepJob = prepare(6000).catch(() => null);
                  if (!(await sleepUntilTight(wakeAt, stale))) return "superseded";
                } else {
                  prepJob = prepare(6000).catch(() => null);
                  if (!(await sleepUntilTight(wakeAt, stale))) return "superseded";
                }
                const [pre, pPre] = await Promise.all([pf, prepJob]);
                if (stale()) return "superseded";
                if (pre && pre.token) {
                  readyTok = { token: pre.token, at: Date.now(), ms: pre.ms };
                  log("预取票就绪", { ms: Date.now() - tPf, len: pre.token.length, hasPrep: !!pPre });
                } else {
                  log("预取票失败，下一发现场取", { ms: Date.now() - tPf, hasPrep: !!pPre });
                }
                if (pPre) nextPrep = pPre;
              }
            }
          } catch (e) {
            if (stale()) return "superseded";
            log("异常", { pin: Number(acc.member.pin), attempt, err: e.message });
            results.push({ ok: false, pin: Number(acc.member.pin), err: e.message });
            if (CFG.dryRun) { S.phase = "dry-run"; return "dry-run"; }
            if (!(await sleep(CFG.retryDelayMs, stale))) return "superseded";
          }
        }
        if (CFG.dryRun || S.phase === "quota-exhausted") break;
        if (CFG.stopOnFirstSuccess && results.some(x => x.ok && !x.dryRun)) break;
        const lastRes = results[results.length - 1];
        if (lastRes && !lastRes.ok) log("账户 " + Number(acc.member.pin) + " 未成功", { message: lastRes.message || lastRes.err || null });
      }
      if (S.phase !== "quota-exhausted" && S.phase !== "dry-run") S.phase = "done";
      log("引擎结束", { ok: results.filter(x => x.ok).length, total: results.length });
      return S.phase;
    } catch (e) {
      if (stale()) return "superseded";
      S.phase = "error";
      log("引擎异常：" + e.message);
      return "error";
    } finally {
      if (tick) clearInterval(tick);
      if (patrol) clearInterval(patrol);
      if (document.title !== baseTitle) document.title = baseTitle;
      if (releaseLock) releaseLock();
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (window.__gsGen === gen) {
        S.running = false;
        S.target = 0;
        UI.renderStatus();
      }
    }
  };

  /* ================= UI ================= */
  const UI = {
    root: null, logBox: null, accBox: null, statusEl: null,

    mount() {
      if (document.getElementById("gsbot-panel")) return;
      const box = document.createElement("div");
      box.id = "gsbot-panel";
      box.innerHTML = `
<style>
#gsbot-panel{position:fixed;right:16px;bottom:16px;width:340px;z-index:2147483647;
  font:12px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif;color:#1a1a1a;
  background:#fff;border:1px solid #e3e0ff;border-radius:12px;box-shadow:0 12px 32px rgba(80,60,200,.18)}
#gsbot-panel *{box-sizing:border-box}
#gsbot-head{display:flex;align-items:center;gap:8px;padding:9px 12px;background:#6d4aff;color:#fff;
  border-radius:12px 12px 0 0;cursor:move;user-select:none}
#gsbot-head b{font-size:12.5px;flex:1}
#gsbot-head span{opacity:.85;font-size:11px}
#gsbot-body{padding:10px 12px 12px;max-height:72vh;overflow:auto}
#gsbot-status{padding:6px 8px;border-radius:8px;background:#f5f3ff;font-size:11.5px;margin-bottom:8px;
  white-space:pre-wrap;word-break:break-all}
.gsbot-row{display:flex;align-items:center;gap:6px;margin:6px 0}
.gsbot-row label{flex:0 0 72px;color:#666;font-size:11.5px}
.gsbot-row input,.gsbot-row select{flex:1;min-width:0;padding:4px 6px;border:1px solid #ddd;border-radius:6px;
  font-size:11.5px;background:#fff;color:#222}
#gsbot-accs{max-height:136px;overflow:auto;border:1px solid #eee;border-radius:8px;padding:6px;margin:6px 0}
#gsbot-accs label{display:flex;gap:6px;align-items:center;padding:2px 0;font-size:11.5px;cursor:pointer}
#gsbot-accs label.muted{opacity:.5}
#gsbot-accs small{color:#888}
#gsbot-log{height:100px;overflow:auto;background:#111;color:#9be3a1;border-radius:8px;padding:6px;
  font:11px/1.45 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all}
.gsbot-btns{display:flex;gap:6px;margin-top:8px}
.gsbot-btns button{flex:1;padding:7px 0;border:0;border-radius:8px;font-size:12px;cursor:pointer;background:#eee;color:#333}
.gsbot-btns button.primary{background:#6d4aff;color:#fff}
.gsbot-btns button.warn{background:#ffe9e9;color:#c62828}
#gsbot-panel.collapsed #gsbot-body{display:none}
</style>
<div id="gsbot-head"><b>UI Helper</b><span id="gsbot-ver">v${VERSION}</span><button id="gsbot-fold"
  style="border:0;background:transparent;color:#fff;cursor:pointer;font-size:13px">–</button></div>
<div id="gsbot-body">
  <div id="gsbot-status">未启动</div>
  <div class="gsbot-row"><label>定时</label>
    <select id="gsbot-sched"><option value="1">定时执行（到点一次）</option><option value="0">立即执行</option></select></div>
  <div class="gsbot-row"><label>时间</label><input id="gsbot-at" value="00:00:00"></div>
  <div class="gsbot-row"><label>数量</label>
    <select id="gsbot-amt"><option value="all">全部可用</option><option value="fixed">固定</option></select>
    <input id="gsbot-fixed" style="flex:0 0 78px" placeholder="数量"></div>
  <div class="gsbot-row"><label>模式</label>
    <select id="gsbot-dry"><option value="1">模拟（不提交）</option><option value="0">真实提交</option></select></div>
  <div class="gsbot-row"><label>重试次数</label><input id="gsbot-attempts" title="最大总提交尝试发数（默认 120）"></div>
  <div class="gsbot-row"><label>TOTP 种子</label><input id="gsbot-secret" type="password" placeholder="base32，只存本机"></div>
  <div class="gsbot-row"><label>助记词</label><input id="gsbot-words" placeholder="12 个词，空格分隔（只存本机）"></div>
  <div class="gsbot-btns"><button id="gsbot-load">拉取账户</button><button id="gsbot-fix">修复人机验证</button></div>
  <div id="gsbot-accs"><small style="color:#999">点“拉取账户”加载列表（不勾则自动选最大可用子号）</small></div>
  <div id="gsbot-log"></div>
  <div class="gsbot-btns">
    <button id="gsbot-start" class="primary">开始</button>
    <button id="gsbot-stop" class="warn">停止</button>
  </div>
</div>`;
      document.documentElement.appendChild(box);
      this.root = box;
      this.logBox = box.querySelector("#gsbot-log");
      this.accBox = box.querySelector("#gsbot-accs");
      this.statusEl = box.querySelector("#gsbot-status");

      // 回填配置
      box.querySelector("#gsbot-sched").value = CFG.schedule ? "1" : "0";
      box.querySelector("#gsbot-at").value = CFG.at;
      box.querySelector("#gsbot-amt").value = CFG.amountMode;
      box.querySelector("#gsbot-fixed").value = CFG.fixedAmount;
      box.querySelector("#gsbot-dry").value = CFG.dryRun ? "1" : "0";
      box.querySelector("#gsbot-attempts").value = CFG.maxAttempts;
      box.querySelector("#gsbot-secret").value = CFG.totpSecret || "";
      box.querySelector("#gsbot-words").value = (CFG.words || []).join(" ");

      box.querySelector("#gsbot-fold").onclick = () => box.classList.toggle("collapsed");
      box.querySelector("#gsbot-load").onclick = () => this.loadAccounts();
      box.querySelector("#gsbot-fix").onclick = () => {
        const el = [...document.querySelectorAll("a,button,span,div")]
          .find(e => (e.textContent || "").trim() === "重新验证");
        if (el) { el.click(); log("已点击页面上的“重新验证”"); }
        else log("页面没有“重新验证”入口，请手动刷新该页");
      };
      box.querySelector("#gsbot-start").onclick = () => this.start();
      box.querySelector("#gsbot-stop").onclick = () => stopRun();
      this.makeDraggable(box, box.querySelector("#gsbot-head"));
      this.renderStatus();
      this.renderLog();
    },

    makeDraggable(el, handle) {
      let sx = 0, sy = 0, ox = 0, oy = 0, drag = false;
      handle.addEventListener("mousedown", (e) => {
        if (e.target.tagName === "BUTTON") return;
        drag = true; sx = e.clientX; sy = e.clientY;
        const r = el.getBoundingClientRect(); ox = r.left; oy = r.top;
        el.style.left = ox + "px"; el.style.top = oy + "px"; el.style.right = "auto"; el.style.bottom = "auto";
        e.preventDefault();
      });
      window.addEventListener("mousemove", (e) => {
        if (!drag) return;
        el.style.left = (ox + e.clientX - sx) + "px";
        el.style.top = (oy + e.clientY - sy) + "px";
      });
      window.addEventListener("mouseup", () => { drag = false; });
    },

    collect() {
      const box = this.root;
      CFG.schedule = box.querySelector("#gsbot-sched").value === "1";
      CFG.at = box.querySelector("#gsbot-at").value.trim() || "00:00:00";
      CFG.amountMode = box.querySelector("#gsbot-amt").value;
      CFG.fixedAmount = Number(box.querySelector("#gsbot-fixed").value || 0);
      CFG.dryRun = box.querySelector("#gsbot-dry").value === "1";
      CFG.stopOnFirstSuccess = true;
      CFG.totpSecret = cleanBase32(box.querySelector("#gsbot-secret").value);
      const ws = box.querySelector("#gsbot-words").value.trim().split(/[\s,，]+/).filter(Boolean);
      if (ws.length === 12) {
        CFG.words = ws;
        try { localStorage.setItem("gsbot:words", JSON.stringify(ws)); } catch (e) {}
      }
      const att = Number(box.querySelector("#gsbot-attempts").value || 0);
      if (att > 0) CFG.maxAttempts = Math.min(500, Math.floor(att));
      const checkboxes = [...this.accBox.querySelectorAll("input[type=checkbox]")];
      if (checkboxes.length) {
        const pins = checkboxes.filter(x => x.checked).map(x => Number(x.value));
        CFG.pins = pins;
        CFG.maxAccounts = 1; // 平台每天只允许挂一个子账户
        if (pins.length > 1) log("已勾选 " + pins.length + " 个账户，平台每天限卖一个子账户，将只处理第一个：" + pins[0]);
      }
      saveCfg(CFG);
    },

    setNotice(msg, isError) {
      this.accBox.textContent = "";
      const sm = document.createElement("small");
      if (isError) sm.style.color = "#c62828";
      sm.textContent = msg;
      this.accBox.appendChild(sm);
    },

    async loadAccounts() {
      this.collect();
      const ws = (CFG.words || []);
      const badW = ws.map((w, i) => ({ i: i + 1, w })).filter(x => !/^\d{2,6}$/.test(String(x.w)));
      const problems = [];
      if (ws.length !== 12) problems.push("助记词需要 12 个，当前 " + ws.length + " 个");
      if (badW.length) problems.push("助记词格式异常：" + badW.map(b => "第" + b.i + "个(" + b.w + ")").join("、"));
      if (!/^[A-Z2-7]{16,64}$/.test(cleanBase32(CFG.totpSecret))) problems.push("TOTP 种子应为 16–64 位 base32");
      if (problems.length) {
        this.setNotice(problems.join("；"), true);
        log("配置校验未通过：" + problems.join("；"));
        return;
      }
      log("配置校验通过", { words: ws.length, secretLen: cleanBase32(CFG.totpSecret).length });
      this.setNotice("加载中…", false);
      try {
        const prep = await prepare(8000);
        const q = applyQuota(prep);
        S.accounts = prep.accounts || [];
        this.accBox.textContent = "";
        if (!S.accounts.length) { this.setNotice("没有账户", false); return; }

        // 保持与网站页面一致的原始顺序，仅对余额不足或主号置灰提示
        for (const a of S.accounts) {
          const pin = Number(a.member.pin);
          const avail = Math.floor(Number(a.available_gs || 0));
          const isMain = a.member.kind === "ACCOUNT_KIND_MAIN";
          const lab = document.createElement("label");
          if (avail < q.minQty || isMain) lab.className = "muted";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.value = String(pin);
          cb.checked = CFG.pins.length ? CFG.pins.includes(pin) : false;
          cb.onchange = () => this.collect();
          lab.appendChild(cb);
          const span = document.createElement("span");
          span.textContent = pin + " · " + (a.member.username || "") + (isMain ? " [主]" : "") + " ";
          const sm = document.createElement("small");
          sm.textContent = "可用 " + avail;
          span.appendChild(sm);
          lab.appendChild(span);
          this.accBox.appendChild(lab);
        }
        log("账户已加载", { count: S.accounts.length, position: prep.position, open: prep.sellEnabled, remainEP: q.quotaN });
        this.renderStatus();
      } catch (e) {
        this.setNotice(e.message, true);
      }
    },

    async start() {
      this.collect();
      if (!CFG.dryRun && !confirm("真实提交将实际挂卖 GS，确认开始？")) return;
      await run();
    },

    renderStatus() {
      if (!this.statusEl) return;
      const ok = S.last ? S.last.filter(x => x.ok && !x.dryRun).length : 0;
      const dryOk = S.last ? S.last.filter(x => x.ok && x.dryRun).length : 0;
      const fail = S.last ? S.last.filter(x => !x.ok).length : 0;
      const remain = S.target ? S.target - now() : 0;
      const cd = remain > 0
        ? "\n倒计时：" + Math.floor(remain / 3600000) + ":" + pad(Math.floor(remain / 60000) % 60) + ":" + pad(Math.floor(remain / 1000) % 60)
        : "";
      const hasWidget = !!tokenInput();
      const pageState = document.hidden
        ? "后台 ⚠️ 必须切到前台"
        : (hasWidget ? "前台 + 安全确认页 ✓" : "前台（未在安全确认页 ⚠️）");
      const pinDesc = CFG.pins.length ? String(CFG.pins[0]) : "自动最大子号";
      this.statusEl.textContent =
        "阶段：" + S.phase + (S.running ? "（运行中）" : "") +
        "\n页面：" + pageState +
        "\n目标：" + pinDesc + " / " + (CFG.dryRun ? "模拟" : "真实") + " / " + (CFG.schedule ? "定时 " + CFG.at : "立即") + cd +
        "\n时钟偏差：" + S.clockOffset + "ms | 码窗剩余：" + otpRemain() + "s" +
        "\n结果：成功 " + ok + (dryOk ? " / 模拟通过 " + dryOk : "") + " / 失败 " + fail;
    },

    renderLog() {
      if (!this.logBox) return;
      this.logBox.textContent = S.log.slice(-80)
        .map(r => r.t + " " + r.msg + (r.extra ? " " + JSON.stringify(r.extra) : "")).join("\n");
      this.logBox.scrollTop = this.logBox.scrollHeight;
      this.renderStatus();
    }
  };

  /* ================= 启动 ================= */
  const boot = () => {
    if (!document.getElementById("gsbot-panel")) UI.mount();
    else UI.renderStatus();
  };
  if (document.readyState === "complete" || document.readyState === "interactive") setTimeout(boot, 800);
  else window.addEventListener("load", () => setTimeout(boot, 800));

  // 供 Console 调用
  window.GSBot = {
    version: VERSION, cfg: CFG, state: S, run, prepare, getToken, totp,
    stop: () => { stopRun(); return "stopped"; },
    logs: () => (S.log || []).slice(-50).map(r => r.t + " " + r.msg),
    diskLogs: () => { try { return JSON.parse(localStorage.getItem("gsbot:log") || "[]").slice(-80); } catch (e) { return []; } },
    status: () => JSON.stringify({ phase: S.phase, running: S.running, clock: S.clockOffset, last: S.last })
  };
})();
