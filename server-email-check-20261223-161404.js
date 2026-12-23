// 上班族薪資追蹤：Node 內建 http、無外部套件
// 有 DATABASE_URL（Neon Postgres）就存雲端，重新部署／重啟不清空；沒有就存本機 data.json（僅測試）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// 管理員密碼只認環境變數 ADMIN_PASSWORD；未設定時管理功能停用
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '');
if (!ADMIN_PASSWORD) console.log('警告：未設定管理員密碼（ADMIN_PASSWORD），管理功能停用，無法開通買家帳號');
const DATABASE_URL = process.env.DATABASE_URL || '';
// 有人註冊寄信通知：Web3Forms 存取金鑰只認環境變數，綁賣家信箱；未設定就不寄、不擋註冊
const WEB3FORMS_ACCESS_KEY = process.env.WEB3FORMS_ACCESS_KEY || '';
const WEB3FORMS_API_URL = process.env.WEB3FORMS_API_URL || 'https://api.web3forms.com/submit';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
const NOTIFY_TO_EMAIL = process.env.NOTIFY_TO_EMAIL || '';
if (!RESEND_API_KEY && !WEB3FORMS_ACCESS_KEY) console.log('提醒：未設定註冊通知信箱金鑰，有人註冊不會寄信通知');
const DATA_FILE = path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'public', 'index.html');

// 安裝版 App 檔案（manifest／圖示／service worker）
const PWA_FILES = { '/manifest.webmanifest': 'application/manifest+json; charset=utf-8', '/sw.js': 'text/javascript; charset=utf-8', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png' };
function servePwa(req, res, pathname) {
  const type = PWA_FILES[pathname];
  if (!type || req.method !== 'GET') return false;
  try {
    const data = fs.readFileSync(path.join(__dirname, 'public', pathname.slice(1)));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': pathname === '/sw.js' ? 'no-cache' : 'public, max-age=86400' });
    res.end(data);
  } catch { res.writeHead(404); res.end('not found'); }
  return true;
}


let root = { users: [], sessions: {}, registerCodes: [], adminSessions: {} };
const id = () => crypto.randomBytes(8).toString('hex');
const DEFAULT_SETTINGS = () => ({
  salary: 31000, allowanceName: '拌料津貼', allowancePerDay: 200, laborDeduction: 795, healthDeduction: 493,
  settleDay: 25, weekdayRate1: 1.34, weekdayRate2: 1.67,
  restRate1: 1.34, restRate2: 1.67, restRate3: 2.67
});
function normalize() {
  if (!Array.isArray(root.users)) root.users = [];
  if (!root.sessions || typeof root.sessions !== 'object') root.sessions = {};
  if (!Array.isArray(root.registerCodes)) root.registerCodes = [];
  if (!Array.isArray(root.resetRequests)) root.resetRequests = [];
  if (!root.visits || typeof root.visits !== 'object') root.visits = { since: null, days: {} };
  if (!root.visits.days || typeof root.visits.days !== 'object') root.visits.days = {};
  if (!root.adminSessions || typeof root.adminSessions !== 'object') root.adminSessions = {};
  root.users.forEach(u => {
    if (!u.status) u.status = 'active';
    const raw = u.settings || {};
    // 舊版勞健保合併一格：依預設比例拆成勞保／健保，總額不變
    if (raw.laborDeduction == null && raw.healthDeduction == null && Number.isFinite(Number(raw.deduction))) {
      const total = Math.max(0, Number(raw.deduction));
      raw.laborDeduction = Math.round(total * 795 / 1288);
      raw.healthDeduction = total - raw.laborDeduction;
    }
    u.settings = Object.assign(DEFAULT_SETTINGS(), raw);
    delete u.settings.deduction;
    if (!Array.isArray(u.records)) u.records = [];
    if (!u.actuals || typeof u.actuals !== 'object') u.actuals = {};
  });
}
function loadFile() {
  try { root = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { root = { users: [], sessions: {}, registerCodes: [], adminSessions: {} }; }
  normalize();
}
// Neon SQL over HTTP：不用裝套件
async function neonQuery(query, params) {
  const host = new URL(DATABASE_URL).hostname;
  const apiHost = 'api.' + host.split('.').slice(1).join('.');
  const r = await fetch(`https://${apiHost}/sql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': DATABASE_URL },
    body: JSON.stringify({ query, params: params || [] })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('資料庫錯誤：' + (d.message || r.status));
  return d.rows || [];
}
let saveTimer = null, saveWriting = false, savePending = false;
async function writeToDb() {
  if (saveWriting) { savePending = true; return; }
  saveWriting = true;
  try {
    await neonQuery(
      `INSERT INTO overtime_state (id, data, updated_at) VALUES (1, $1::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [JSON.stringify(root)]);
  } catch (e) {
    console.error('存入資料庫失敗，稍後重試：', e.message);
    savePending = true;
    setTimeout(() => { if (savePending) { savePending = false; writeToDb(); } }, 5000);
  } finally {
    saveWriting = false;
    if (savePending) { savePending = false; writeToDb(); }
  }
}
function save() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(root, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch {}
  if (!DATABASE_URL) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeToDb, 200);
}
async function initStorage() {
  if (!DATABASE_URL) {
    loadFile(); save();
    console.log('儲存模式：本機檔案 data.json（未設定 DATABASE_URL，僅供測試）');
    return;
  }
  let lastErr;
  for (let i = 0; i < 5; i++) {
    try {
      await neonQuery('CREATE TABLE IF NOT EXISTS overtime_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
      const rows = await neonQuery('SELECT data FROM overtime_state WHERE id = 1');
      if (rows.length && rows[0].data) { root = rows[0].data; normalize(); console.log('儲存模式：雲端資料庫，已載入既有資料'); }
      else { loadFile(); console.log('儲存模式：雲端資料庫，第一次建立'); }
      await writeToDb();
      return;
    } catch (e) {
      lastErr = e;
      console.error(`連接資料庫失敗（第 ${i + 1} 次）：`, e.message);
      await new Promise(r => setTimeout(r, 2000 * (i + 1)));
    }
  }
  console.error('無法連接資料庫，停止啟動以保護資料：', lastErr && lastErr.message);
  process.exit(1);
}
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex'); }
function setPw(u, pw) { u.salt = crypto.randomBytes(16).toString('hex'); u.passHash = hashPw(pw, u.salt); }
function checkPw(u, pw) {
  const h = Buffer.from(hashPw(pw, u.salt), 'hex'), s = Buffer.from(u.passHash, 'hex');
  return h.length === s.length && crypto.timingSafeEqual(h, s);
}
// 信箱格式：標準格式、網域要有點、最後一段（TLD）至少 2 個英文字
const EMAIL_RE = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;
const normEmail = v => String(v || '').trim().toLowerCase();
// 一次性信箱網域（完整網域，含其子網域也擋；注意 live.com 是正常信箱，只有 email.live 才擋）
const DISPOSABLE_EMAIL_DOMAINS = ['email.live', 'mailinator.com', 'yopmail.com', 'dispostable.com', 'getnada.com', 'maildrop.cc', 'sharklasers.com', 'fakeinbox.com', 'mohmal.com', 'inboxkitten.com', 'minuteinbox.com', 'emailondeck.com', 'spamgourmet.com', 'mytemp.email', 'tempmailo.com', 'discard.email', 'mailnesia.com', 'sogetthis.com', 'nada.email', '33mail.com'];
// 一次性信箱網域（名稱固定、後綴不限，例如 tempmail.com、tempmail.org，含其子網域也擋）
const DISPOSABLE_EMAIL_NAMES = ['tempmail', 'temp-mail', '10minutemail', 'guerrillamail', 'throwaway', 'trashmail', 'tempinbox', 'burnermail', 'tmpmail'];
function isDisposableEmailDomain(domain) {
  if (DISPOSABLE_EMAIL_DOMAINS.some(d => domain === d || domain.endsWith('.' + d))) return true;
  const labels = domain.split('.');
  // 名稱在後綴前一位：tempmail.com、子網域.tempmail.org
  if (labels.length >= 2 && DISPOSABLE_EMAIL_NAMES.includes(labels[labels.length - 2])) return true;
  // 兩段後綴：tempmail.com.tw、tempmail.co.uk
  if (labels.length >= 3 && ['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'idv'].includes(labels[labels.length - 2]) && DISPOSABLE_EMAIL_NAMES.includes(labels[labels.length - 3])) return true;
  return false;
}
// 只用在註冊申請入口；忘記密碼不要擋（舊帳號信箱照常比對）
function registerEmailError(email) {
  if (!EMAIL_RE.test(email)) return '請填正確的信箱';
  if (isDisposableEmailDomain(email.slice(email.lastIndexOf('@') + 1))) return '不接受一次性信箱，請用正常信箱註冊';
  return '';
}
function isAdminReq(req) {
  if (!ADMIN_PASSWORD) return false;
  const m = /(?:^|;\s*)asid=([a-f0-9]+)/.exec(req.headers.cookie || '');
  return !!(m && root.adminSessions[m[1]]);
}
function checkAdminPw(pw) {
  if (!ADMIN_PASSWORD) return false;
  const a = crypto.createHash('sha256').update(String(pw || '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
function sendJson(res, code, obj, headers) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
function sessionUser(req) {
  const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const uid = root.sessions[m[1]];
  return root.users.find(u => u.id === uid) || null;
}
function startSession(res, user) {
  const sid = crypto.randomBytes(24).toString('hex');
  root.sessions[sid] = user.id; save();
  return { 'Set-Cookie': `sid=${sid}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 180}; SameSite=Lax` };
}
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); };
function cleanRecord(r) {
  return {
    id: r.id || id(),
    date: /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') ? r.date : '',
    allowance: !!r.allowance,
    weekdayHours: Math.max(0, num(r.weekdayHours)),
    restHours: Math.max(0, num(r.restHours)),
    leaveDeduction: Math.max(0, num(r.leaveDeduction)),
    note: String(r.note || '').slice(0, 100)
  };
}
function publicUser(u) {
  return { account: u.account, email: u.email || '', status: u.status || 'active', mustChangePassword: !!u.mustChangePassword, settings: u.settings, records: u.records, actuals: u.actuals };
}
// 後台顯示用：舊資料沒記錄或時間異常（例如 1970 年）一律回 null，前端顯示「未記錄」，不編造
function adminTime(v) {
  const t = Date.parse(v || '');
  return t && t >= Date.parse('2020-01-01') ? new Date(t).toISOString() : null;
}
// 期別：結算日 D，期別結束日為每月 D 日，紀錄日期 > 上期結束日且 <= 本期結束日
function periodRange(endKey, settleDay) {
  const [y, m] = endKey.split('-').map(Number);
  const end = new Date(Date.UTC(y, m - 1, settleDay));
  const prevEnd = new Date(Date.UTC(y, m - 2, settleDay));
  const fmt = d => d.toISOString().slice(0, 10);
  return { startExclusive: fmt(prevEnd), end: fmt(end) };
}


async function sendNotifyEmail(subject, message, replyEmail, replyName) {
  if (RESEND_API_KEY && NOTIFY_TO_EMAIL) {
    try {
      const r = await fetch(RESEND_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + RESEND_API_KEY },
        body: JSON.stringify({
          from: '上班族薪資追蹤 <onboarding@resend.dev>',
          to: [NOTIFY_TO_EMAIL],
          subject,
          text: message,
          reply_to: replyEmail || undefined
        }),
        signal: AbortSignal.timeout(8000)
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error('註冊通知信寄送失敗：', r.status, String(d.message || JSON.stringify(d)).slice(0, 200));
        return { ok: false, error: '通知信寄送失敗，請檢查通知信箱金鑰是否正確' };
      }
      console.log('註冊通知信已寄出');
      return { ok: true };
    } catch (e) {
      console.error('註冊通知信寄送失敗：', e.message);
      return { ok: false, error: '通知信寄送失敗，請稍後再試' };
    }
  }
  if (!WEB3FORMS_ACCESS_KEY) return { ok: false, error: '尚未設定通知信箱金鑰' };
  try {
    const r = await fetch(WEB3FORMS_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: 'https://overtime-salary.onrender.com', Referer: 'https://overtime-salary.onrender.com/' },
      body: JSON.stringify({
        access_key: WEB3FORMS_ACCESS_KEY,
        subject,
        from_name: '上班族薪資追蹤',
        name: replyName || '註冊通知',
        email: replyEmail || 'notice@overtime-salary.onrender.com',
        message
      }),
      signal: AbortSignal.timeout(8000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.success === false) {
      console.error('註冊通知信寄送失敗：', r.status, String(d.message || JSON.stringify(d)).slice(0, 200));
      return { ok: false, error: '通知信寄送失敗，請檢查通知信箱金鑰是否正確' };
    }
    console.log('註冊通知信已寄出');
    return { ok: true };
  } catch (e) {
    console.error('註冊通知信寄送失敗：', e.message);
    return { ok: false, error: '通知信寄送失敗，請稍後再試' };
  }
}
async function sendBuyerEmail(to, subject, message) {
  if (!RESEND_API_KEY) return { ok: false, error: '尚未設定寄信金鑰' };
  try {
    const r = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + RESEND_API_KEY },
      body: JSON.stringify({
        from: '上班族薪資追蹤 <onboarding@resend.dev>',
        to: [to],
        subject,
        text: message
      }),
      signal: AbortSignal.timeout(8000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error('買家開通信寄送失敗：', r.status, String(d.message || JSON.stringify(d)).slice(0, 300));
      return { ok: false, error: String(d.message || '寄送失敗') };
    }
    console.log('買家開通信已寄出：', to);
    return { ok: true };
  } catch (e) {
    console.error('買家開通信寄送失敗：', e.message);
    return { ok: false, error: e.message };
  }
}
function activatedLetter(u) {
  return '您好，感謝購買「上班族薪資追蹤」\n\n'
    + '您的帳號已經開通，可以使用了！\n'
    + '帳號：' + u.account + '\n'
    + '網站網址：https://overtime-salary.onrender.com\n'
    + '用您申請時設定的密碼登入就可以。\n\n'
    + '【使用方法】\n'
    + '1. 打開網站，輸入帳號密碼登入。\n'
    + '2. 先到「薪資設定」填固定月薪、津貼一天多少、勞保扣款、健保扣款、結算日。\n'
    + '3. 每天點「記一筆」，填有沒有津貼、加班時數、請假扣款，上面自動算預估實領。\n'
    + '4. 薪資單下來後填「實際實領」，自動幫你對差額。\n\n'
    + '【下載成 App（免費加入主畫面）】\n'
    + 'iPhone：用 Safari 打開網站 → 點下方「分享」按鈕 → 選「加入主畫面」→ 按「新增」，桌面就會出現 App 圖示。\n'
    + 'Android：用 Chrome 打開網站 → 點右上「⋮」選單 → 選「安裝應用程式」或「加到主畫面」→ 按「安裝」，桌面就會出現 App 圖示。\n'
    + '加入主畫面後，之後點圖示就能直接開啟，不用再打網址。\n\n'
    + '【提醒】\n'
    + '・第一次打開或太久沒開，網站喚醒約需等 50 秒，請耐心等頁面載入，不要重複重新整理。\n'
    + '・帳號密碼請自己記好，忘記密碼無法代查，也不要把密碼告訴任何人。\n'
    + '・加班倍率請跟公司確認，以薪資單為準；倍率設定能不動就不動，除非公司倍率不一樣才改。\n'
    + '・紀錄存在雲端，換手機登入還在；只有自己刪除才會消失，刪除後無法復原，刪除前請先匯出留底。\n';
}
function notifyRegistration(u, kind) {
  const when = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
  const applied = kind === 'applied';
  const message = [
    applied ? '有人送出註冊申請，正在等開通。確認他已付款後，到後台按「開通帳號」。' : '有人完成註冊啟用了。',
    '',
    '帳號：' + u.account,
    '信箱：' + u.email,
    '時間：' + when,
    '目前共 ' + root.users.length + ' 人申請／註冊。',
    '',
    '看買家名單：https://overtime-salary.onrender.com/admin'
  ].join('\n');
  sendNotifyEmail('【上班族薪資追蹤】' + (applied ? '有人送出註冊申請：' : '有人完成註冊：') + u.account, message, u.email, u.account);
}

const MAINTENANCE_HTML = '<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>目前維修中</title></head><body style="margin:0;background:#0b0b10;color:#f2ead8;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center"><div><div style="font-size:64px">🔧</div><h1 style="color:#f5c542">目前維修中，請稍後</h1><p style="color:#a99f83">網站正在更新，幾分鐘後就會恢復。<br>這頁會自動重新整理，不用一直按。</p></div></body></html>';
function maintenanceKeyOk(req) {
  const k = process.env.MAINTENANCE_KEY || '';
  const given = String(req.headers['x-maintenance-key'] || '');
  if (!k || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(k).digest();
  return crypto.timingSafeEqual(a, b);
}
function maintenanceOn() { return !!(root.maintenanceUntil && Date.parse(root.maintenanceUntil) > Date.now()); }
// 👁 瀏覽人次：同一個 IP 台灣日期同一天只計 1 次，IP 只存雜湊不存原始值，只有後台看得到
function taipeiDate(offsetDays) {
  const d = new Date(Date.now() + 8 * 3600e3 + (offsetDays || 0) * 86400e3);
  return d.toISOString().slice(0, 10);
}
function recordVisit(req) {
  if (!root.visits || typeof root.visits !== 'object') root.visits = { since: null, days: {} };
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  if (!ip) return;
  const day = taipeiDate(0);
  if (!root.visits.since) root.visits.since = day;
  const hash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16);
  if (!Array.isArray(root.visits.days[day])) root.visits.days[day] = [];
  if (!root.visits.days[day].includes(hash)) { root.visits.days[day].push(hash); save(); }
}
function visitsSummary() {
  const days = (root.visits && root.visits.days) || {};
  const count = d => Array.isArray(days[d]) ? days[d].length : 0;
  let total = 0, week = 0;
  Object.keys(days).forEach(d => { total += count(d); });
  for (let i = 0; i < 7; i++) week += count(taipeiDate(-i));
  return { total, today: count(taipeiDate(0)), yesterday: count(taipeiDate(-1)), week, since: (root.visits && root.visits.since) || null };
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (maintenanceOn() && p !== '/admin' && !p.startsWith('/api/admin/')) {
      if (p.startsWith('/api/')) return sendJson(res, 503, { error: '目前維修中，請稍後再試' });
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(MAINTENANCE_HTML);
    }
    if (servePwa(req, res, p)) return;
    if ((p === '/' || p === '/index.html') && req.method === 'GET') recordVisit(req);
    if (p === '/' || p === '/index.html' || p === '/admin') {
      const headers = { 'Content-Type': 'text/html; charset=utf-8' };
      if (p === '/admin') { headers['X-Robots-Tag'] = 'noindex, nofollow'; headers['Cache-Control'] = 'no-store'; }
      res.writeHead(200, headers);
      return res.end(fs.readFileSync(INDEX));
    }
    if (p === '/api/register' && req.method === 'POST') {
      const b = await readBody(req);
      const account = String(b.account || '').trim(), pw = String(b.password || '');
      const email = normEmail(b.email);
      const emailError = registerEmailError(email);
      if (emailError) return sendJson(res, 400, { error: emailError });
      if (!/^[A-Za-z0-9]+$/.test(account)) return sendJson(res, 400, { error: '帳號只能用英文或數字，不能用中文' });
      if (pw.length < 6) return sendJson(res, 400, { error: '密碼至少 6 個字' });
      if (root.users.some(u => u.account.toLowerCase() === account.toLowerCase()))
        return sendJson(res, 400, { error: '這個帳號已經有人用了，換一個' });
      if (root.users.some(u => normEmail(u.email) === email))
        return sendJson(res, 400, { error: '這個信箱已經註冊過了，請直接登入' });
      const u = { id: id(), account, email, status: 'pending', settings: DEFAULT_SETTINGS(), records: [], actuals: {}, createdAt: new Date().toISOString(), lastLoginAt: null };
      setPw(u, pw); root.users.push(u);
      save();
      notifyRegistration(u, 'applied');
      sendBuyerEmail(u.email, '【上班族薪資追蹤】已收到你的註冊申請，請等賣家開通',
        '您好，感謝註冊「上班族薪資追蹤」\n\n'
        + '我們已經收到你的註冊申請了。\n'
        + '帳號：' + u.account + '\n'
        + '註冊信箱：' + u.email + '\n\n'
        + '目前帳號還在等賣家開通，還不能登入。\n'
        + '付款完成後，請等賣家確認並幫你開通；開通後我們會再寄一封開通通知信到這個信箱，收到後用你申請的帳號密碼登入就可以。\n\n'
        + '網站網址：https://overtime-salary.onrender.com\n'
        + '如果還沒付款，請先完成付款，賣家確認後就會開通。\n');
      return sendJson(res, 200, { ok: true, pending: true, message: '註冊申請已送出。我們已寄信到你的信箱，請等賣家開通；賣家確認付款後會幫你開通帳號，開通後用申請的帳號密碼直接登入就可以。' });
    }
    if (p === '/api/forgot-password' && req.method === 'POST') {
      const b = await readBody(req);
      const account = String(b.account || '').trim();
      const email = normEmail(b.email);
      const u = root.users.find(x => x.account.toLowerCase() === account.toLowerCase());
      if (!u) return sendJson(res, 400, { error: '找不到這個帳號，請檢查帳號有沒有打錯' });
      if (!u.email || normEmail(u.email) !== email) return sendJson(res, 400, { error: '信箱跟申請時填的不一樣，請填申請帳號時的那個信箱' });
      if (u.status === 'pending') return sendJson(res, 400, { error: '這個帳號還沒開通，開通後才能登入。付款後請等賣家開通。' });
      root.resetRequests = root.resetRequests.filter(r => !(r.account.toLowerCase() === u.account.toLowerCase() && r.status === 'pending'));
      root.resetRequests.push({ id: id(), account: u.account, email: u.email, status: 'pending', createdAt: new Date().toISOString() });
      save();
      sendNotifyEmail('【上班族薪資追蹤】有人忘記密碼申請重設：' + u.account,
        '買家忘記密碼，申請重設。\n\n帳號：' + u.account + '\n註冊信箱：' + u.email + '\n申請時間：' + new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }) + '\n\n到後台「密碼重設申請」區按「核准重設」，系統會產生臨時密碼寄到買家信箱。\n看後台：https://overtime-salary.onrender.com/admin', u.email, u.account);
      return sendJson(res, 200, { ok: true, message: '重設申請已送出。賣家核准後，臨時密碼會寄到你的信箱 ' + u.email + '，沒看到先看垃圾信件。' });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const b = await readBody(req);
      const u = root.users.find(x => x.account.toLowerCase() === String(b.account || '').trim().toLowerCase());
      if (!u || !checkPw(u, String(b.password || '')))
        return sendJson(res, 400, { error: '帳號或密碼不對，再檢查一次' });
      if (u.status === 'pending')
        return sendJson(res, 400, { error: '帳號還沒開通。賣家確認付款後會幫你開通，開通後再登入。' });
      u.lastLoginAt = new Date().toISOString();
      const h = startSession(res, u);
      return sendJson(res, 200, { ok: true, user: publicUser(u) }, h);
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
      if (m) delete root.sessions[m[1]];
      save();
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0' });
    }
    if (p === '/api/admin/login' && req.method === 'POST') {
      if (!ADMIN_PASSWORD) return sendJson(res, 400, { error: '管理功能未啟用，請先在主機後台設定管理員密碼' });
      const b = await readBody(req);
      if (!checkAdminPw(b.password)) return sendJson(res, 400, { error: '管理員密碼不對' });
      const asid = crypto.randomBytes(24).toString('hex');
      root.adminSessions[asid] = Date.now(); save();
      return sendJson(res, 200, { ok: true },
        { 'Set-Cookie': `asid=${asid}; HttpOnly; Path=/; Max-Age=${60 * 60 * 12}; SameSite=Lax` });
    }
    if (p === '/api/admin/logout' && req.method === 'POST') {
      const m = /(?:^|;\s*)asid=([a-f0-9]+)/.exec(req.headers.cookie || '');
      if (m) delete root.adminSessions[m[1]];
      save();
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'asid=; HttpOnly; Path=/; Max-Age=0' });
    }
    if (p.startsWith('/api/admin/')) {
      if (!ADMIN_PASSWORD) return sendJson(res, 400, { error: '管理功能未啟用，請先在主機後台設定管理員密碼' });
      if (!isAdminReq(req) && !(p === '/api/admin/maintenance' && maintenanceKeyOk(req))) return sendJson(res, 401, { error: '請先登入管理員' });
      if (p === '/api/admin/users' && req.method === 'GET') {
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const all = root.users.slice()
          .sort((a, b2) => String(b2.createdAt || '').localeCompare(String(a.createdAt || '')))
          .map(u => ({
            account: u.account, email: u.email || '', status: u.status || 'active',
            createdAt: adminTime(u.createdAt), activatedAt: adminTime(u.activatedAt), lastLoginAt: adminTime(u.lastLoginAt),
            recordCount: Array.isArray(u.records) ? u.records.length : 0
          }));
        const users = q ? all.filter(u =>
          u.account.toLowerCase().includes(q) || u.email.toLowerCase().includes(q)) : all;
        return sendJson(res, 200, { resetRequests: (root.resetRequests || []).filter(r => r.status === 'pending').slice().reverse(), total: all.length, pendingCount: all.filter(u => u.status === 'pending').length, users, notifyEnabled: !!(RESEND_API_KEY && NOTIFY_TO_EMAIL), maintenance: maintenanceOn(), visits: visitsSummary() });
      }
      if (p === '/api/admin/activate' && req.method === 'POST') {
        const b = await readBody(req);
        const u = root.users.find(x => x.account.toLowerCase() === String(b.account || '').trim().toLowerCase());
        if (!u) return sendJson(res, 400, { error: '找不到這個帳號' });
        if (u.status === 'active') return sendJson(res, 400, { error: '這個帳號已經開通了' });
        u.status = 'active'; u.activatedAt = new Date().toISOString(); save();
        let emailSent = false, emailError = '';
        if (u.email && EMAIL_RE.test(u.email)) {
          const r = await sendBuyerEmail(u.email, '【上班族薪資追蹤】您的帳號已開通，可以使用了', activatedLetter(u));
          emailSent = r.ok; emailError = r.error || '';
          if (r.ok) { u.activatedEmailAt = new Date().toISOString(); save(); }
        } else emailError = '買家沒有填正確信箱';
        return sendJson(res, 200, {
          ok: true, emailSent,
          message: emailSent
            ? '已開通帳號 ' + u.account + '，開通通知信（含網址、使用方法、下載 App 方法）已寄到買家信箱 ' + u.email + '。'
            : '帳號 ' + u.account + ' 已開通，但通知信寄送失敗（' + emailError + '）。請自己用蝦皮訊息通知買家帳號已開通。'
        });
      }
      if (p === '/api/admin/delete-user' && req.method === 'POST') {
        const b = await readBody(req);
        const i = root.users.findIndex(x => x.account.toLowerCase() === String(b.account || '').trim().toLowerCase());
        if (i < 0) return sendJson(res, 400, { error: '找不到這個帳號' });
        const removed = root.users.splice(i, 1)[0];
        for (const sid of Object.keys(root.sessions)) if (root.sessions[sid] === removed.id) delete root.sessions[sid];
        save();
        return sendJson(res, 200, { ok: true, message: '已刪除帳號 ' + removed.account + '（' + (removed.email || '未填信箱') + '），他的紀錄也一起刪除了。' });
      }
      if (p === '/api/admin/reset-password' && req.method === 'POST') {
        const b = await readBody(req);
        const u = root.users.find(x => x.account.toLowerCase() === String(b.account || '').trim().toLowerCase());
        if (!u) return sendJson(res, 400, { error: '找不到這個帳號' });
        const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
        const temp = Array.from(crypto.randomBytes(8)).map(x => chars[x % chars.length]).join('');
        setPw(u, temp); u.mustChangePassword = true;
        (root.resetRequests || []).forEach(r => { if (r.account.toLowerCase() === u.account.toLowerCase() && r.status === 'pending') r.status = 'done'; });
        save();
        let emailSent = false;
        if (u.email && EMAIL_RE.test(u.email)) {
          const r = await sendBuyerEmail(u.email, '【上班族薪資追蹤】您的密碼已重設',
            '您好，您的「上班族薪資追蹤」密碼已由賣家重設。\n\n帳號：' + u.account + '\n臨時密碼：' + temp + '\n網站網址：https://overtime-salary.onrender.com\n\n請用臨時密碼登入，登入後到下方「修改密碼」換成您自己記得住的密碼。');
          emailSent = r.ok;
        }
        return sendJson(res, 200, { ok: true, tempPassword: temp, emailSent,
          message: '帳號 ' + u.account + ' 的臨時密碼是：' + temp + (emailSent ? '，已寄到買家信箱 ' + u.email + '。' : '。通知信寄送失敗，請自己用蝦皮訊息把臨時密碼告訴買家。') });
      }
      if (p === '/api/admin/reject-reset' && req.method === 'POST') {
        const b = await readBody(req);
        const r = (root.resetRequests || []).find(x => x.id === b.id && x.status === 'pending');
        if (!r) return sendJson(res, 400, { error: '找不到這筆重設申請' });
        r.status = 'rejected'; save();
        return sendJson(res, 200, { ok: true, message: '已拒絕帳號 ' + r.account + ' 的密碼重設申請' });
      }
      if (p === '/api/admin/maintenance' && req.method === 'POST') {
        const b = await readBody(req);
        root.maintenanceUntil = b.on ? new Date(Date.now() + 15 * 60e3).toISOString() : null;
        save();
        return sendJson(res, 200, { ok: true, maintenance: maintenanceOn(), message: b.on ? '維修模式已開啟：訪客會看到「目前維修中，請稍後」，15 分鐘後自動關閉。' : '維修模式已關閉，網站恢復正常。' });
      }
      if (p === '/api/admin/test-notify' && req.method === 'POST') {
        const r = await sendNotifyEmail('【上班族薪資追蹤】註冊通知測試信',
          '這是測試信。收到這封，代表之後有人註冊時，你的信箱會收到通知（帳號、信箱、註冊時間、目前總人數）。\n\n看買家名單：https://overtime-salary.onrender.com/admin', '', '註冊通知');
        if (!r.ok) return sendJson(res, 400, { error: r.error });
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { error: '找不到這一頁' });
    }
    const user = sessionUser(req);
    if (p.startsWith('/api/') && !user) return sendJson(res, 401, { error: '請先登入' });
    if (p === '/api/me') return sendJson(res, 200, { user: publicUser(user) });
    if (p === '/api/change-password' && req.method === 'POST') {
      const b = await readBody(req);
      if (!checkPw(user, String(b.currentPassword || ''))) return sendJson(res, 400, { error: '目前密碼不正確' });
      const np = String(b.newPassword || '');
      if (np.length < 6) return sendJson(res, 400, { error: '新密碼至少要 6 個字' });
      setPw(user, np); user.mustChangePassword = false; save();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/settings' && req.method === 'POST') {
      const b = await readBody(req), s = user.settings;
      s.salary = Math.max(0, num(b.salary, s.salary));
      s.allowanceName = String(b.allowanceName || s.allowanceName).slice(0, 20) || '津貼';
      s.allowancePerDay = Math.max(0, num(b.allowancePerDay, s.allowancePerDay));
      s.laborDeduction = Math.max(0, num(b.laborDeduction, s.laborDeduction));
      s.healthDeduction = Math.max(0, num(b.healthDeduction, s.healthDeduction));
      s.settleDay = Math.min(28, Math.max(1, Math.round(num(b.settleDay, s.settleDay))));
      ['weekdayRate1', 'weekdayRate2', 'restRate1', 'restRate2', 'restRate3']
        .forEach(k => { s[k] = Math.max(0, num(b[k], s[k])); });
      save();
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    if (p === '/api/records' && req.method === 'POST') {
      const b = await readBody(req), rec = cleanRecord(b);
      if (!rec.date) return sendJson(res, 400, { error: '請選日期' });
      const i = user.records.findIndex(r => r.id === rec.id);
      if (i >= 0) user.records[i] = rec; else user.records.push(rec);
      user.records.sort((a, b2) => a.date.localeCompare(b2.date));
      save();
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    const delMatch = /^\/api\/records\/([a-f0-9]+)$/.exec(p);
    if (delMatch && req.method === 'DELETE') {
      user.records = user.records.filter(r => r.id !== delMatch[1]);
      save();
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    if (p === '/api/actual' && req.method === 'POST') {
      const b = await readBody(req);
      if (!/^\d{4}-\d{2}$/.test(b.period || '')) return sendJson(res, 400, { error: '期別不對' });
      if (b.amount === '' || b.amount == null) delete user.actuals[b.period];
      else user.actuals[b.period] = num(b.amount);
      save();
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    if (p === '/api/export.csv') {
      const period = url.searchParams.get('period') || '';
      const s = user.settings;
      let rows = user.records;
      if (/^\d{4}-\d{2}$/.test(period)) {
        const r = periodRange(period, s.settleDay);
        rows = rows.filter(x => x.date > r.startExclusive && x.date <= r.end);
      }
      const hourly = s.salary / 240;
      const ot = x => Math.round(hourly * (
        Math.min(x.weekdayHours, 2) * s.weekdayRate1 + Math.max(x.weekdayHours - 2, 0) * s.weekdayRate2 +
        Math.min(x.restHours, 2) * s.restRate1 + Math.max(Math.min(x.restHours, 8) - 2, 0) * s.restRate2 +
        Math.max(x.restHours - 8, 0) * s.restRate3));
      const esc = v => '"' + String(v).replace(/"/g, '""') + '"';
      const lines = [['日期', s.allowanceName, '平日加班時數', '休息日加班時數', '請假扣款', '當日加班費', '當日津貼', '備註'].map(esc).join(',')];
      rows.forEach(x => lines.push([x.date, x.allowance ? '有' : '無', x.weekdayHours, x.restHours,
        x.leaveDeduction, ot(x), x.allowance ? s.allowancePerDay : 0, x.note].map(esc).join(',')));
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="overtime-${period || 'all'}.csv"`
      });
      return res.end('\uFEFF' + lines.join('\r\n'));
    }
    if (p === '/api/delete-all' && req.method === 'POST') {
      const b = await readBody(req);
      if (!checkPw(user, String(b.password || '')))
        return sendJson(res, 400, { error: '密碼不對，沒有刪除' });
      root.users = root.users.filter(u => u.id !== user.id);
      Object.keys(root.sessions).forEach(k => { if (root.sessions[k] === user.id) delete root.sessions[k]; });
      save();
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0' });
    }
    return sendJson(res, 404, { error: '找不到這一頁' });
  } catch (e) {
    console.error(e);
    return sendJson(res, 500, { error: '系統忙碌中，請稍後再試' });
  }
});
process.on('SIGTERM', async () => { clearTimeout(saveTimer); if (DATABASE_URL) await writeToDb(); process.exit(0); });
initStorage().then(() => server.listen(PORT, () => console.log('加班薪資追蹤網站已啟動，連接埠 ' + PORT)));
