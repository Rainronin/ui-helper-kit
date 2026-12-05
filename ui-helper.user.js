// ==UserScript==
// @name         UI Helper
// @namespace    local.ui.helper
// @version      1.1.17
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
  const VERSION = "1.1.17";

  /* ================= 配置 ================= */
  const DEFAULT_CFG = {
    pins: [],            // 勾选的账户 PIN
    amountMode: "all",   // all | fixed
    fixedAmount: 100,
    schedule: true,      // 是否定时
    at: "00:00:00",      // 目标时间
    prewarmSec: 90,      // 提前多少秒预热 token（留足人工勾选人机验证的时间）
    minGapMs: 2500,      // 两次提交之间的最小间隔，避免高频触发人机验证
    dryRun: true,        // 模拟运行：停在提交前
    stopOnFirstSuccess: true,
    maxAccounts: 1,
    maxAttempts: 30,     // 限额场景最多重试次数（30 次 × 1s ≈ 30s 的抢单窗口）
    quotaBuffer: 0.95,   // 额度缓冲：用 95% 额度吸收小幅缩水；只影响这一次，不会无限留尾
    fastRetryOnBusy: 1,  // BUSY 后窗口内重试次数（1=只补一刀；太多会把人机验证打成人工模式）
    retryDelayMs: 1000,
    maxTurnstileRetry: 3, // token 被判失效时最多重试几次（每次要换新票，频繁换票会触发人工验证）
    words: [],               // 12 词助记词：不写进脚本，按机器本地录入（localStorage: gsbot:words）
    totpSecret: ""       // base32；留空则需手工填入
  };

  const loadCfg = () => {
    try { return Object.assign({}, DEFAULT_CFG, JSON.parse(localStorage.getItem(STORE_KEY) || "{}")); }
    catch (e) { return Object.assign({}, DEFAULT_CFG); }
  };
  const saveCfg = (c) => { try { localStorage.setItem(STORE_KEY, JSON.stringify(c)); } catch (e) {} };

  const CFG = loadCfg();
  // 助记词只从本机 localStorage 读，脚本本身不携带
  try {
    const w = JSON.parse(localStorage.getItem("gsbot:words") || "[]");
    if (Array.isArray(w) && w.length === 12) CFG.words = w;
  } catch (e) {}
  const S = { running: false, phase: "idle", log: [], clockOffset: 0, last: null, accounts: [], target: 0, quotaMax: null, lastCodeWindow: 0, lastSubmitAt: 0 };
  const now = () => Date.now() + S.clockOffset;

  /* ================= 工具 ================= */
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const hhmmss = (d) => pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  const stamp = () => { const d = new Date(now()); return hhmmss(d) + "." + pad(d.getMilliseconds(), 3); };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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

  const b32decode = (s) => {
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const c of String(s).toUpperCase().replace(/=+$/, "")) {
      const i = A.indexOf(c);
      if (i < 0) continue;
      bits += i.toString(2).padStart(5, "0");
    }
    const out = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
    return new Uint8Array(out);
  };

  let hmacKey = null;
  const totp = async () => {
    if (!CFG.totpSecret) throw new Error("未配置 TOTP 种子");
    if (!hmacKey) {
      hmacKey = await crypto.subtle.importKey(
        "raw", b32decode(CFG.totpSecret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
    }
    const ctr = Math.floor(now() / 1000 / 30);
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint32(4, ctr);
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, buf));
    const off = sig[sig.length - 1] & 0x0f;
    const v = (((sig[off] & 0x7f) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3]) % 1000000;
    return String(v).padStart(6, "0");
  };
  const otpRemain = () => 30 - (Math.floor(now() / 1000) % 30);

  const readToken = () => {
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (!raw) return "";
    try {
      const o = JSON.parse(raw);
      return o.token || o.accessToken || o.access_token || o.value || raw;
    } catch (e) { return raw; }
  };

  const api = async (path, body) => {
    const tok = readToken();
    if (!tok) throw new Error("登录令牌不存在，请确认已登录且在本页");
    const r = await fetch(API + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + tok },
      body: JSON.stringify(body || {})
    });
    const sd = r.headers.get("date");
    if (sd) S.clockOffset = new Date(sd).getTime() - Date.now();
    const txt = await r.text();
    let j = null;
    try { j = JSON.parse(txt); } catch (e) {}
    if (!j) throw new Error("非 JSON 响应 " + r.status);
    return j;
  };

  /* ================= Turnstile ================= */
  const tokenInput = () => document.querySelector('[name="cf-turnstile-response"]');
  const curToken = () => { const e = tokenInput(); return e ? e.value : ""; };
  const usedTokens = new Set();   // 服务端一次性消费，用过的 token 不再复用

  // 换 token：能复用就不 reset（反复 reset 会被 Cloudflare 降级成人工勾选）
  const getToken = async (opts = {}) => {
    if (!window.turnstile || typeof window.turnstile.reset !== "function") {
      throw new Error("Turnstile 组件不在本页：请先走到挂卖「安全确认」页（步骤 3/3）");
    }
    const cur = curToken();
    if (!opts.force && cur && !usedTokens.has(cur)) {
      return { token: cur, ms: 0, cached: true };
    }
    if (!(await waitVisible())) throw new Error("页面一直不在前台，取不到 Turnstile token");
    const before = curToken();
    const t0 = Date.now();
    try { window.turnstile.reset(); } catch (e) {}
    let warned = false;
    const limit = opts.timeoutMs || 90000;
    while (Date.now() - t0 < limit) {
      await sleep(200);
      if (document.hidden) await waitVisible();
      const v = curToken();
      if (v && v !== before) { return { token: v, ms: Date.now() - t0 }; }
      if (!warned && Date.now() - t0 > 8000) {
        warned = true;
        log("⚠️ 人机验证可能转成人工模式：请在页面上勾选“请验证您是真人”，脚本会继续等待");
      }
    }
    throw new Error("等不到 Turnstile token（页面需在前台；若为人工勾选请手动完成）");
  };

  /* ================= 业务 ================= */
  const prepare = async () => {
    const j = await api("/gs/sell/prepare", {});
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

  const pendingPins = async () => {
    try {
      const j = await api("/gs/my/sell/list", {});
      const list = (j.data && j.data.list) || [];
      return new Set(list.filter(x => !/DONE|CANCEL|FAIL|REJECT/i.test(String(x.status || "")))
        .map(x => x.member && Number(x.member.pin)));
    } catch (e) { log("查重失败，跳过", { err: e.message }); return new Set(); }
  };

  const pickAccounts = (prep, skip) => {
    const min = Number(prep.rules.min_amount_sub || prep.rules.min_amount_main || 0) || 0;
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
    if ((p.quota || {}).enabled && priceN > 0) S.quotaMax = Math.max(0, Math.floor(quotaN / priceN));
    else S.quotaMax = null;
    return { priceN, quotaN, minQty, qmax: S.quotaMax };
  };

  const amountFor = (acc, full) => {
    const avail = Math.floor(Number(acc.available_gs || 0));
    let a = CFG.amountMode === "fixed" ? Math.min(avail, Math.floor(CFG.fixedAmount || 0)) : avail;
    // 首发（full=true）完全不受额度限制：按账户全量打出去，让服务端判额度
    // 重试时才按额度上限并留 5% 余量
    if (!full && S.quotaMax != null && S.quotaMax < a) {
      const factor = CFG.quotaBuffer || 0.95;
      a = Math.min(S.quotaMax, Math.max(100, Math.floor(S.quotaMax * factor)));
    }
    return a;
  };

  const sleepUntilTight = async (ts) => {
    while (true) {
      const r = ts - now();
      if (r <= 0) return;
      await sleep(r > 200 ? 50 : Math.max(1, Math.floor(r)));
    }
  };

  const sleepUntil = async (ts) => {
    while (true) {
      const r = ts - now();
      if (r <= 0) return;
      await sleep(Math.min(r, 5000));
    }
  };

  // 后台标签页里 Turnstile 不会出票，必须等页面回到前台
  const waitVisible = async (maxMs = 180000) => {
    if (!document.hidden) return true;
    log("⚠️ 页面在后台，Turnstile 无法出票，请切回该标签页");
    const t0 = Date.now();
    while (document.hidden && Date.now() - t0 < maxMs) await sleep(250);
    if (document.hidden) return false;
    log("页面已回到前台");
    return true;
  };

  const targetTime = () => {
    const [h, m, s] = (CFG.at || "00:00:00").split(":").map(Number);
    const d = new Date();
    d.setHours(h || 0, m || 0, s || 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.getTime();
  };

  const submitOne = async (prep, acc, warmToken, warmAt, fullAmount) => {
    const pin = Number(acc.member.pin);
    const amount = amountFor(acc, fullAmount);
    if (amount < 100) throw new Error("可卖数量不足 100 GS（当前 " + amount + "）");
    const position = prep.position;
    if (!position) throw new Error("服务端没有下发抽题序号");
    const word = CFG.words[position - 1];
    if (!word) throw new Error("助记词表缺少第 " + position + " 个词");

    // 预热 token 超过 240s 视为过期，重新取
    let ts;
    // 只有预热的票可以复用；其余一律强制换新票，避免拿到被别人/上一轮消费过的废票
    if (warmToken && warmAt && Date.now() - warmAt < 240000 && !usedTokens.has(warmToken)) {
      ts = { token: warmToken, ms: 0, warmed: true };
    } else {
      ts = await getToken();   // 优先复用未用过的票，只有失效才 reset（频繁 reset 会让控件降级）
    }
    if (!ts || !ts.token) throw new Error("取不到可用的 Turnstile 票");

    if (otpRemain() < 4) { log("临近换窗，等 " + (otpRemain() + 1) + "s"); await sleep((otpRemain() + 1) * 1000); }
    const code = await totp();
    S.lastSubmitAt = now();
    S.lastCodeWindow = Math.floor(now() / 1000 / 30);

    const body = {
      amount: String(amount),
      google_code: prep.googleRequired ? code : "",
      mnemonic: [{ position, word: String(word) }],
      son_id: Number(acc.member.id),
      turnstile_token: ts.token
    };

    log("提交 " + pin, { amount, position, word, tokenMs: ts.ms, tokenLen: ts.token.length, otpRemain: otpRemain() });

    if (CFG.dryRun) {
      S.phase = "dry-run";
      log("模拟运行：已停在提交前");
      return { ok: true, dryRun: true, pin, amount, body: Object.assign({}, body, { turnstile_token: "<" + ts.token.length + " chars>", google_code: "<hidden>" }) };
    }

    usedTokens.add(ts.token);   // 一旦发出即视为已消费，重试必须换新票
    // 网络层快速重发：请求大概率没到服务端，本次票仍可用，不浪费一次换票（4s）
    let j = null, netTries = 0;
    while (true) {
      try {
        j = await api("/gs/sell/submit", body);
        break;
      } catch (e) {
        netTries++;
        if (netTries > 3) throw e;
        const wait = [0, 120, 250, 400][netTries] || 400;
        log("网络错误，快速重发 " + netTries + "/3（复用本次票）", { err: e.message, wait });
        if (wait) await sleep(wait);
      }
    }
    // 实验（用户假设：Google 码在 30 秒窗口内可重复使用）：
    // BUSY 后换一张新票、继续用同一个码，立刻再打；若返回 GOOGLE 错误则说明该码已被消费。
    const busyRe = /BUSY|SETTLING|QUOTA/i;
    const codeWindow = Math.floor(now() / 1000 / 30);
    let fast = 0;
    while (j.code !== 0 && busyRe.test(String(j.message || "")) && fast < (CFG.fastRetryOnBusy || 0)) {
      if (Math.floor(now() / 1000 / 30) !== codeWindow) {
        log("窗口已换，本次快速重试作废");
        break;
      }
      fast++;
      // 额度类错误等久一点（池子要时间刷新），BUSY 类立即重打
      await sleep(/QUOTA/i.test(String(j.message || "")) ? 1200 : 350);
      let t2 = null;
      try { t2 = await getToken({ force: true }); } catch (e) { log("快速重试取票失败", { err: e.message }); break; }
      if (!t2 || !t2.token) break;
      if (Math.floor(now() / 1000 / 30) !== codeWindow) { log("取票耗时跨窗，放弃本次快速重试"); break; }
      body.turnstile_token = t2.token;
      try {
        j = await api("/gs/sell/submit", body);
      } catch (e) {
        log("快速重试网络异常", { n: fast, err: e.message });
        break;
      }
      log("快速重试#" + fast + "（新票 + 同一个码）", { code: j.code, message: j.message });
      if (/GOOGLE/i.test(String(j.message || ""))) {
        log("→ 结论：该码在窗口内不可重复使用");
        break;
      }
      if (/TURNSTILE/i.test(String(j.message || ""))) {
        log("→ 结论：新票被判失效，快速重试无效");
        break;
      }
    }

    const ok = j.code === 0;
    log(ok ? "✅ 挂卖成功 " + pin : "❌ 被拒 " + pin, { code: j.code, message: j.message, data: j.data || null });
    return { ok, pin, amount, code: j.code, message: j.message, data: j.data || null };
  };

  const run = async () => {
    if (S.running) return "已在运行";
    if (!readToken()) { log("未登录，终止"); return "no-token"; }
    if (!CFG.totpSecret) { log("请先填 TOTP 种子"); return "no-secret"; }
    if (!CFG.words || CFG.words.length !== 12) { log("请先在面板填 12 个助记词（只存本机）"); return "no-words"; }
    // Turnstile 只在「安全确认」这一步加载；不在该页就明确提示，别等到取票时才报错
    if (!window.turnstile || !document.querySelector('[name="cf-turnstile-response"]')) {
      log("当前页面没有 Turnstile 组件：请先在挂卖流程走到「安全确认」页（步骤 3/3）再点开始");
      S.phase = "need-security-step";
      return "no-widget";
    }
    if (document.hidden) { log("页面在后台：请先把浏览器窗口切到前台再点开始"); return "need-visible"; }
    S.running = true;
    S.phase = "running";
    // 换代锁：任何一次新的运行/停止都会让旧循环立刻失效，避免两条循环抢票
    const gen = (window.__gsGen = (window.__gsGen || 0) + 1);
    const stale = () => window.__gsGen !== gen;
    const results = [];
    S.last = results;
    try {
      log("引擎启动 v" + VERSION, { dryRun: CFG.dryRun, at: CFG.schedule ? CFG.at : "立即", pins: CFG.pins.length ? CFG.pins : "自动" });

      // 校时
      try { await prepare(); log("校时 " + S.clockOffset + "ms"); } catch (e) { log("校时失败", { err: e.message }); }

      let warmToken = null, warmAt = 0, prep = null, cands = null, target = 0, ready = null;

      if (CFG.schedule) {
        target = targetTime();
        S.target = target;
        const tick = setInterval(() => UI.renderStatus(), 1000);
        log("目标时间 " + new Date(target).toLocaleString("zh-CN"), {});

        // 开卖前巡检：页面一旦被遮住/切走立刻提醒，别等到 0 点才发现
        const baseTitle = document.title;
        let lastWarn = 0;
        const patrol = setInterval(() => {
          if (document.hidden) {
            if (document.title.indexOf("⚠️") !== 0) document.title = "⚠️ 页面在后台 " + baseTitle;
            if (Date.now() - lastWarn > 20000) {
              lastWarn = Date.now();
              log("⚠️ 页面在后台：Turnstile 不会出票，请把这个窗口切到最前（标题已变红字提示）");
            }
          } else if (document.title !== baseTitle) {
            document.title = baseTitle;
            log("页面已回到前台，恢复正常");
          }
        }, 2000);

        await sleepUntil(target - Math.max(2, CFG.prewarmSec) * 1000);
        clearInterval(patrol);
        if (document.title !== baseTitle) document.title = baseTitle;

        // 预热前自检：可见性 / 票槽 / 基础配置
        log("开卖前自检", {
          hidden: document.hidden,
          tokenInput: !!document.querySelector('[name="cf-turnstile-response"]'),
          words: (CFG.words || []).length,
          secretLen: String(CFG.totpSecret || "").length,
          pins: CFG.pins
        });
        if (document.hidden) log("⚠️ 自检未通过：页面在后台，预热会一直等到你切回前台");

        log("开始预热");
        try {
          // 取票与 prepare 并行，省掉约 1 秒串行等待
          const tPre = Date.now();
          const [tsR, pR] = await Promise.allSettled([
            getToken({ force: true, timeoutMs: 90000 }),
            prepare()
          ]);
          const ts = tsR.status === "fulfilled" ? tsR.value : null;
          const p0 = pR.status === "fulfilled" ? pR.value : null;
          if (!ts || !p0) throw new Error((tsR.reason && tsR.reason.message) || (pR.reason && pR.reason.message) || "预热失败");
          warmToken = ts.token;
          warmAt = Date.now();
          log("token 就绪", { ms: ts.ms, len: ts.token.length, totalMs: Date.now() - tPre });

          const qq = applyQuota(p0);
          const skip0 = await pendingPins();
          const c0 = pickAccounts(p0, skip0).slice(0, Math.max(1, CFG.maxAccounts));
          if (p0.sellEnabled && c0.length) {
            ready = { prep: p0, q: qq, cands: c0 };
            log("预热就绪", {
              position: p0.position, price: p0.price, remainEP: qq.quotaN, maxQty: qq.qmax,
              pins: c0.map(a => Number(a.member.pin)), skip: [...skip0], totalMs: Date.now() - tPre
            });
          } else {
            log("预热未就绪（窗口未开或无可用账户），0 点后再探", { enabled: p0.sellEnabled, cands: c0.length });
          }
        } catch (e) {
          log("预热失败，开窗后重新取", { err: e.message });
        }

        // 临门刷新：T-2s 再 prepare 一次，避免用 45 秒前的抽题挑战（可能导致“助记词错误”）
        try {
          await sleepUntil(target - 2000);
          const pF = await prepare();
          const qF = applyQuota(pF);
          const skipF = await pendingPins();
          const cF = pickAccounts(pF, skipF).slice(0, Math.max(1, CFG.maxAccounts));
          if (pF.sellEnabled && cF.length) {
            ready = { prep: pF, q: qF, cands: cF };
            log("临门刷新", { position: pF.position, remainEP: qF.quotaN, maxQty: qF.qmax, pins: cF.map(a => Number(a.member.pin)) });
          } else {
            log("临门刷新未就绪，沿用预热参数", { enabled: pF.sellEnabled, cands: cF.length });
          }
        } catch (e) {
          log("临门刷新失败，沿用预热参数", { err: e.message });
        }

        await sleepUntilTight(target - 150);
        clearInterval(tick);
        log("到达 " + CFG.at, { driftMs: Math.round(now() - target) });
      }

      // ===== 快路径：不等额度，0 点直接开火；额度不够让服务端拒，再进窗口内重试 =====
      let cachedPrep = null;
      if (ready && ready.cands && ready.cands.length) {
        prep = ready.prep;
        const q = applyQuota(prep);
        cands = ready.cands;
        cachedPrep = prep;
        log("直接开火（不等额度）", {
          driftMs: Math.round(now() - target),
          remainEP: q.quotaN, price: q.priceN, maxQty: q.qmax,
          position: prep.position,
          pins: cands.map(a => Number(a.member.pin))
        });
      } else {
        // 开窗等待：开窗前 10 秒高频探（目标时刻的抖动），之后降到 1s
        const openStart = Date.now();
        const openDeadline = openStart + 120000;
        let tries = 0;
        while (true) {
          if (stale()) { log("被新的运行/停止取代，退出"); return "superseded"; }
          try {
            prep = await prepare();
          } catch (e) {
            log("prepare 失败（" + e.message + "），1.5s 后重试");
            await sleep(1500);
            continue;
          }
          tries++;
          if (prep.sellEnabled) break;
          if (Date.now() > openDeadline) { log("120s 内窗口未开放，终止"); S.phase = "timeout"; return "timeout"; }
          const gap = (Date.now() - openStart < 10000) ? 200 : 1000;
          if (tries % 15 === 1) log("窗口未开放，继续探…", { forbid: prep.forbid, gap });
          await sleep(gap);
        }
        log("窗口已开放", { position: prep.position, accounts: prep.accounts.length, price: prep.price });

        // 额度换算（进入循环前先算一次，循环内每轮重算）
        // 注意：池子可能到 00:00:58 才刷新，额度不足时先等，不要直接退出
        const quotaDeadline = Date.now() + 900000;
        const quotaStart = Date.now();
        let q0 = applyQuota(prep);
        let pErr = 0;
        while (q0.qmax != null && q0.qmax < q0.minQty) {
          if (stale()) { log("被新的运行/停止取代，退出"); return "superseded"; }
          if (Date.now() > quotaDeadline) {
            log("额度 15 分钟内未恢复（剩 " + q0.quotaN.toFixed(2) + " EP），停止");
            S.phase = "quota-exhausted";
            return "quota-exhausted";
          }
          log("额度不足（剩 " + q0.quotaN.toFixed(2) + " EP，需 ≥ " + (q0.minQty * q0.priceN).toFixed(2) + " EP），等池子刷新…");
          // 900ms 起步：400ms 会触发服务端 COMMON_TOO_FREQUENT
          await sleep(Date.now() - quotaStart < 120000 ? 900 : 2000);
          try {
            prep = await prepare();
            pErr = 0;
          } catch (e) {
            pErr++;
            const back = Math.min(15000, 1500 * pErr);
            log("prepare 失败（" + e.message + "），退避 " + back + "ms 后继续");
            await sleep(back);
            continue;
          }
          q0 = applyQuota(prep);
        }
        log("额度换算", { remainEP: q0.quotaN, price: q0.priceN, maxQty: q0.qmax, minQty: q0.minQty });

        const skip = await pendingPins();
        if (skip.size) log("跳过已有未完成挂卖的账户", { pins: [...skip] });
        cands = pickAccounts(prep, skip).slice(0, Math.max(1, CFG.maxAccounts));
        if (!cands.length) { log("没有符合条件的账户"); S.phase = "no-account"; return "no-account"; }
        log("目标账户", { pins: cands.map(a => Number(a.member.pin)) });
      }

      for (const acc of cands) {
        let tsFail = 0;
        let pendingToken = null, tokenAt = 0;
        for (let attempt = 1; attempt <= Math.max(1, CFG.maxAttempts); attempt++) {
          if (stale()) { log("被新的运行/停止取代，退出"); return "superseded"; }
          try {
            if (!(attempt === 1 && cachedPrep)) {
              prep = await prepare(); // 每轮重取：抽题序号与剩余额度都会变
              let qn = applyQuota(prep);
              if (qn.qmax != null && qn.qmax < qn.minQty) {
                // 额度还没刷新：等着，不要退出（第一发很可能就是被额度拒的）
                log("额度不足（剩 " + qn.quotaN.toFixed(2) + " EP），等池子刷新…");
                let waited = 0;
                while (qn.qmax != null && qn.qmax < qn.minQty && waited < 900000) {
                  if (stale()) { log("被新的运行/停止取代，退出"); return "superseded"; }
                  await sleep(900);
                  waited += 900;
                  try { prep = await prepare(); } catch (e) { await sleep(1500); continue; }
                  qn = applyQuota(prep);
                }
                if (qn.qmax != null && qn.qmax < qn.minQty) {
                  log("额度 15 分钟未恢复（剩 " + qn.quotaN.toFixed(2) + " EP），停止");
                  break;
                }
                log("额度已到位", { remainEP: qn.quotaN, maxQty: qn.qmax });
              }
            }
            const r = await submitOne(prep, acc, attempt === 1 ? warmToken : pendingToken, attempt === 1 ? warmAt : tokenAt, attempt === 1);
            pendingToken = null;
            results.push(r);
            if (r.ok) break;
            if (r.message === "GS_QUOTA_EXCEEDED") log("区间限额不足（" + attempt + "/" + CFG.maxAttempts + "），等下一个 30s 窗口");
            if (r.message === "GS_SELL_TURNSTILE_FAILED") {
              tsFail++;
              log("Turnstile 被判失效，下轮强制换新票（" + tsFail + "/" + CFG.maxTurnstileRetry + "）");
              if (tsFail >= (CFG.maxTurnstileRetry || 3)) { log("换票重试达到上限，停止该账户"); break; }
            }
            if (CFG.dryRun) { S.phase = "dry-run"; return "dry-run"; }
            // 终态错误：继续重试没有意义
            const FATAL = ["COMMON_UNAUTHENTICATED", "GS_SELL_MIN_QTY", "GS_SELL_ACCOUNT", "GS_SELL_AMOUNT", "GS_SELL_SON_ID", "GS_SELL_DISABLED"];
            if (r.message && FATAL.some(k => String(r.message).indexOf(k) === 0)) {
              log("终态错误，停止重试", { message: r.message });
              break;
            }
            // 没有任何额外退避。关键判断：当前时间是否已经进入新的 30 秒码窗口
            // —— 如果已经换窗（比如换票耗时跨窗），新窗口的码还没用过，应当立刻重打。
            const curWin = Math.floor(now() / 1000 / 30);
            const sameWin = (S.lastCodeWindow === curWin);
            const gapLeft = Math.max(0, (CFG.minGapMs || 2500) - (now() - (S.lastSubmitAt || 0)));
            const toWindow = Math.max(sameWin ? (30 - (Math.floor(now() / 1000) % 30) + 0.35) * 1000 : 0, gapLeft);
            if (attempt < CFG.maxAttempts) {
              if (toWindow > 0) {
                log("等下一个窗口 " + (toWindow / 1000).toFixed(1) + "s", { lastError: r.message });
                // 等待的同时并行预取下一张票，窗口一到就能直接发
                const tPrefetch = Date.now();
                const prefetch = getToken({ force: true }).catch(() => null);
                await sleep(toWindow);
                const pre = await prefetch;
                if (pre && pre.token) {
                  pendingToken = pre.token; tokenAt = Date.now();
                  log("预取票就绪", { ms: Date.now() - tPrefetch, len: pre.token.length });
                } else {
                  log("预取票失败，下一发现场取", { ms: Date.now() - tPrefetch });
                }
              } else {
                log("已进入新的码窗口，立刻重打", { lastError: r.message });
                await sleep(120);
              }
            }
          } catch (e) {
            log("异常", { pin: Number(acc.member.pin), attempt, err: e.message });
            results.push({ ok: false, pin: Number(acc.member.pin), err: e.message });
            if (CFG.dryRun) { S.phase = "dry-run"; return "dry-run"; }
            await sleep(CFG.retryDelayMs);
          }
        }
        if (CFG.stopOnFirstSuccess && results.some(x => x.ok && !x.dryRun)) break;
        const lastRes = results[results.length - 1];
        if (lastRes && !lastRes.ok) log("账户 " + Number(acc.member.pin) + " 未成功", { message: lastRes.message || lastRes.err || null });
      }
      S.phase = "done";
      log("引擎结束", { ok: results.filter(x => x.ok).length, total: results.length });
      return "done";
    } catch (e) {
      S.phase = "error";
      log("引擎异常：" + e.message);
      return "error";
    } finally {
      S.running = false;
      UI.renderStatus();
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
#gsbot-body{padding:10px 12px 12px;max-height:70vh;overflow:auto}
#gsbot-status{padding:6px 8px;border-radius:8px;background:#f5f3ff;font-size:11.5px;margin-bottom:8px;
  white-space:pre-wrap;word-break:break-all}
.gsbot-row{display:flex;align-items:center;gap:6px;margin:6px 0}
.gsbot-row label{flex:0 0 72px;color:#666;font-size:11.5px}
.gsbot-row input,.gsbot-row select{flex:1;min-width:0;padding:4px 6px;border:1px solid #ddd;border-radius:6px;
  font-size:11.5px;background:#fff;color:#222}
#gsbot-accs{max-height:132px;overflow:auto;border:1px solid #eee;border-radius:8px;padding:6px;margin:6px 0}
#gsbot-accs label{display:flex;gap:6px;align-items:center;padding:2px 0;font-size:11.5px;cursor:pointer}
#gsbot-accs small{color:#888}
#gsbot-log{height:96px;overflow:auto;background:#111;color:#9be3a1;border-radius:8px;padding:6px;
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
  <div class="gsbot-row"><label>成功后继续</label>
    <select id="gsbot-cont"><option value="0">停</option><option value="1">挂下一个</option></select></div>
  <div class="gsbot-row"><label>重试次数</label><input id="gsbot-attempts" title="限额场景最多重试多少次（每次约 5 秒）"></div>
  <div class="gsbot-row"><label>TOTP 种子</label><input id="gsbot-secret" type="password" placeholder="base32，只存本机"></div>
  <div class="gsbot-row"><label>助记词</label><input id="gsbot-words" placeholder="12 个词，空格分隔（只存本机）"></div>
  <div class="gsbot-btns"><button id="gsbot-load">拉取账户</button><button id="gsbot-fix">修复人机验证</button></div>
  <div id="gsbot-accs"><small style="color:#999">点“拉取账户”加载列表</small></div>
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
      box.querySelector("#gsbot-cont").value = CFG.stopOnFirstSuccess ? "0" : "1";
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
      box.querySelector("#gsbot-stop").onclick = () => {
        window.__gsGen = (window.__gsGen || 0) + 1;   // 让正在跑的循环立刻失效
        S.phase = "stopped"; S.running = false;
        log("已请求停止（当前请求可能仍在途）");
        this.renderStatus();
      };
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
      CFG.stopOnFirstSuccess = box.querySelector("#gsbot-cont").value === "0";
      CFG.totpSecret = box.querySelector("#gsbot-secret").value.trim();
      const ws = box.querySelector("#gsbot-words").value.trim().split(/[\s,，]+/).filter(Boolean);
      if (ws.length === 12) {
        CFG.words = ws;
        try { localStorage.setItem("gsbot:words", JSON.stringify(ws)); } catch (e) {}
      }
      const att = Number(box.querySelector("#gsbot-attempts").value || 0);
      if (att > 0) CFG.maxAttempts = Math.min(500, Math.floor(att));
      const pins = [...this.accBox.querySelectorAll("input[type=checkbox]:checked")].map(x => Number(x.value));
      if (pins.length) {
        CFG.pins = pins;
        CFG.maxAccounts = 1;   // 平台每天只允许挂一个子账户，多勾无意义
        if (pins.length > 1) log("已勾选 " + pins.length + " 个账户，但平台每天只允许卖一个子账户，只会用第一个：" + pins[0]);
      }
      saveCfg(CFG);
    },

    async loadAccounts() {
      this.collect();
      // 助记词 / TOTP 种子格式校验：填错就在这里拦住，不要等到 0 点提交才发现
      const ws = (CFG.words || []);
      const badW = ws.map((w, i) => ({ i: i + 1, w })).filter(x => !/^\d{2,6}$/.test(String(x.w)));
      const problems = [];
      if (ws.length !== 12) problems.push("助记词需要 12 个，当前 " + ws.length + " 个");
      if (badW.length) problems.push("助记词格式异常：" + badW.map(b => "第" + b.i + "个(" + b.w + ")").join("、"));
      if (!/^[A-Z2-7]{16,64}$/.test(String(CFG.totpSecret || "").toUpperCase())) problems.push("TOTP 种子应为 16–64 位 base32");
      if (problems.length) {
        this.accBox.innerHTML = "<small style='color:#c62828'>" + problems.join("；") + "</small>";
        log("配置校验未通过：" + problems.join("；"));
        return;
      }
      log("配置校验通过", { words: ws.length, secretLen: String(CFG.totpSecret).length });
      this.accBox.innerHTML = "<small>加载中…</small>";
      try {
        const prep = await prepare();
        S.accounts = prep.accounts || [];
        this.accBox.innerHTML = "";
        if (!S.accounts.length) { this.accBox.innerHTML = "<small>没有账户</small>"; return; }
        for (const a of S.accounts) {
          const pin = Number(a.member.pin);
          const lab = document.createElement("label");
          const cb = document.createElement("input");
          cb.type = "checkbox"; cb.value = pin;
          cb.checked = CFG.pins.length ? CFG.pins.includes(pin) : false;
          lab.appendChild(cb);
          const span = document.createElement("span");
          span.innerHTML = `${pin} · ${a.member.username} <small>可用 ${a.available_gs}</small>`;
          lab.appendChild(span);
          this.accBox.appendChild(lab);
        }
        log("账户已加载", { count: S.accounts.length, position: prep.position, open: prep.sellEnabled });
        this.renderStatus();
      } catch (e) {
        this.accBox.innerHTML = "<small style='color:#c62828'>" + e.message + "</small>";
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
      this.statusEl.textContent =
        "阶段：" + S.phase + (S.running ? "（运行中）" : "") +
        "\n页面：" + (document.hidden ? "后台 ⚠️ 必须切到前台" : "前台 ✓") +
        "\n模式：" + (CFG.dryRun ? "模拟" : "真实") + " / " + (CFG.schedule ? "定时 " + CFG.at : "立即") + cd +
        "\n时钟偏差：" + S.clockOffset + "ms" +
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
    stop: () => { stop(); return "stopped"; },
    logs: () => (S.log || []).slice(-50).map(r => r.t + " " + r.msg),
    diskLogs: () => { try { return JSON.parse(localStorage.getItem("gsbot:log") || "[]").slice(-80); } catch (e) { return []; } },
    status: () => JSON.stringify({ phase: S.phase, running: S.running, clock: S.clockOffset, last: S.last })
  };
})();























