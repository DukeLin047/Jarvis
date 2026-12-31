// 免費程式盯價：不用 LLM，排程每 5 分鐘跑，程式內分層頻率
// momo / PChome 每 5 分鐘；蝦皮 / 酷澎 / SHEIN 每小時（防封鎖）
// 價格來源：BigGo 比價站公開搜尋頁（彙整蝦皮/momo/PChome/酷澎），
// 各平台官網直接抓取多被擋（403/404 實測），SHEIN 直接嘗試公開頁。
// 只通報不下單；抓不到就如實標記 blocked / not_found，不編價格。

const UA =
"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const PLATFORM_INTERVAL_MS = {
momo: 5 * 60 * 1000,
PChome: 5 * 60 * 1000,
"蝦皮": 60 * 60 * 1000,
"酷澎": 60 * 60 * 1000,
SHEIN: 60 * 60 * 1000,
};

// BigGo 商家代碼 -> 平台
const BIGGO_CODE_PLATFORM = {
tw_bid_shopee: "蝦皮",
tw_mall_shopeemall: "蝦皮",
tw_pec_momoshop: "momo",
tw_ec_pchome24h: "PChome",
tw_pec_coupang: "酷澎",
};

// 配件/二手關鍵字：商品名本身沒含這些字時，標題含這些字就排除（假低價防護）
const EXCLUDE_WORDS = [
"鍵盤膜", "保護殼", "保護貼", "保護套", "配件", "零件", "蓋子", "單蓋",
"福利品", "二手", "拆封", "展示機", "盒損", "貼紙", "支架", "充電線", "週邊", "過濾器", "連接管",
];

function normalize(s) {
return String(s || "").toLowerCase().replace(/[\s\-_/()（）\[\]]/g, "");
}

// 商品名拆 token：英數詞與中文詞都要出現在標題裡
function nameTokens(item) {
const raw = `${item.brand || ""} ${item.name || ""}`;
const tokens = [];
for (const part of raw.split(/[\s\-_/]+/)) {
const t = normalize(part);
if (t.length >= 2) tokens.push(t);
}
return [...new Set(tokens)];
}

function tokenInTitle(token, nt) {
if (nt.includes(token)) return true;
const m = token.match(/^(\d+)(ml|cc|gb|g)$/);
if (m) {
const num = m[1], unit = m[2];
if (unit === "ml" || unit === "cc") return nt.includes(num + "ml") || nt.includes(num + "cc");
if (unit === "gb" || unit === "g") return nt.includes(num + "gb") || nt.includes(num + "g");
}
return false;
}

function titleMatches(item, title) {
const nt = normalize(title);
const tokens = nameTokens(item);
if (!tokens.length) return false;
if (!tokens.every((t) => tokenInTitle(t, nt))) return false;
const nameNorm = normalize(item.name);
for (const w of EXCLUDE_WORDS) {
if (nt.includes(w) &&!nameNorm.includes(w)) return false;
}
return true;
}

async function fetchText(url, timeoutMs = 15000) {
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), timeoutMs);
try {
const res = await fetch(url, {
headers: { "User-Agent": UA, "Accept-Language": "zh-TW,zh;q=0.9"},
signal: ctrl.signal,
});
const text = await res.text();
return { status: res.status, text};
} finally {
clearTimeout(timer);
}
}

// BigGo 搜尋頁 SSR HTML 解析：title + /r/?i=商家代碼 + data-price
function parseBiggo(html) {
const out = [];
const re = /title="([^"]{5,160})" href="\/r\/\?i=([a-z0-9_]+)([^"]*)"/g;
let m;
while ((m = re.exec(html))) {
const seg = html.slice(m.index, m.index + 4000);
const pm = seg.match(/data-price="true">\$([\d,]+)/);
if (!pm) continue;
const price = parseInt(pm[1].replace(/,/g, ""), 10);
if (!price || price <= 0) continue;
let url = `https://biggo.com.tw/r/?i=${m[2]}${m[3].replace(/&amp;/g, "&")}`;
const purl = url.match(/[?&]purl=([^&]+)/);
if (purl) {
try { url = decodeURIComponent(purl[1]);} catch (e) { /* keep biggo link */}
}
out.push({ code: m[2], title: m[1].replace(/&quot;/g, '"'), price, url});
}
// 同標題同價去重
const seen = new Set();
return out.filter((x) => {
const k = `${x.code}|${x.title}|${x.price}`;
if (seen.has(k)) return false;
seen.add(k);
return true;
});
}

async function checkBiggoPlatforms(item, duePlatforms) {
const keyword = [item.name, item.spec].filter(Boolean).join(" ").trim();
const results = {};
let listings;
try {
const { status, text} = await fetchText(
`https://biggo.com.tw/s/${encodeURIComponent(keyword)}/`
);
if (status!== 200) {
for (const p of duePlatforms) results[p] = { status: "blocked", httpStatus: status};
return results;
}
listings = parseBiggo(text);
} catch (e) {
for (const p of duePlatforms) results[p] = { status: "error", error: String(e.message || e).slice(0, 120)};
return results;
}
for (const p of duePlatforms) {
const mine = listings.filter(
(x) => BIGGO_CODE_PLATFORM[x.code] === p && titleMatches(item, x.title)
);
if (!mine.length) {
results[p] = { status: "not_found"};
continue;
}
mine.sort((a, b) => a.price - b.price);
const best = mine[0];
results[p] = {
status: "ok",
price: best.price,
title: best.title.slice(0, 120),
url: best.url,
source: "BigGo",
candidates: mine.slice(0, 3).map((x) => ({ price: x.price, title: x.title.slice(0, 80), url: x.url})),
};
}
return results;
}

async function checkShein(item) {
const keyword = [item.brand, item.name].filter(Boolean).join(" ").trim();
try {
const { status, text} = await fetchText(
`https://tw.shein.com/pdsearch/${encodeURIComponent(keyword)}/`
);
if (status!== 200 || /captcha/i.test(text) ||!/goodsName|salePrice/.test(text)) {
return { status: "blocked", httpStatus: status};
}
return { status: "not_found"};
} catch (e) {
return { status: "error", error: String(e.message || e).slice(0, 120)};
}
}

function median(nums) {
const s = [...nums].sort((a, b) => a - b);
const mid = Math.floor(s.length / 2);
return s.length % 2? s[mid]: (s[mid - 1] + s[mid]) / 2;
}

// 達標判斷；回傳 alert 物件或 null。suspicious 不通報。
function evaluateAlert(item, lastCheck) {
const oks = [];
for (const [platform, v] of Object.entries(lastCheck)) {
if (!v || v.status !== "ok" || !(v.price > 0)) continue;
const cands = Array.isArray(v.candidates) && v.candidates.length ? v.candidates : [v];
for (const c of cands) oks.push({ platform, price: c.price, title: c.title, url: c.url });
}
if (!oks.length) return null;
oks.sort((a, b) => a.price - b.price);
const best = oks[0];
const target = Number(item.targetPrice) || null;
// 假低價防護：低於期望價 40% 以上（<60%）疑似零件/標錯，不通報；
// 但若下一個候選價合理且達標，照常通報並註明已排除假低價。
if (target && best.price < target * 0.6) {
const rest = oks.filter((x) => x.price >= target * 0.6);
if (rest.length && rest[0].price <= target) {
return Object.assign({}, rest[0], { reason: "已達期望價 $" + target + "（已排除疑似假低價 $" + best.price + "）" });
}
return Object.assign({ suspicious: true }, best, { reason: "低於期望價 $" + target + " 過多，疑似零件價或標錯" });
}
if (target) {
if (best.price <= target) return Object.assign({}, best, { reason: "已達期望價 $" + target });
return null;
}
const platformBest = {};
for (const x of oks) if (!platformBest[x.platform]) platformBest[x.platform] = x;
const perPlatform = Object.values(platformBest).sort((a, b) => a.price - b.price);
if (perPlatform.length >= 3) {
const med = median(perPlatform.slice(1).map((x) => x.price));
const b = perPlatform[0];
if (b.price < med * 0.4) {
return Object.assign({ suspicious: true }, b, { reason: "低於其他平台中位數 $" + Math.round(med) + " 過多，疑似假低價" });
}
if (b.price <= med * 0.7) {
return Object.assign({}, b, { reason: "比其他平台中位數 $" + Math.round(med) + " 低 " + Math.round((1 - b.price / med) * 100) + "%" });
}
}
return null;
}

// 達標推播文字（統一排版）
function buildAlertText(item, alert, nowMs) {
const time = new Intl.DateTimeFormat("zh-TW", {
timeZone: "Asia/Taipei", month: "numeric", day: "numeric",
hour: "2-digit", minute: "2-digit", hour12: false,
}).format(new Date(nowMs));
const target = Number(item.targetPrice) || null;
return `💸 盯價達標！\n\n` +
`🛍️ ${item.brand ? item.brand + " " : ""}${item.name}\n\n` +
`平台：${alert.platform}\n` +
`價格：$${alert.price.toLocaleString()}\n` +
(target ? `你的期望價：$${target.toLocaleString()}\n` : "") +
`${alert.reason}\n\n` +
`🔗 購買連結\n${alert.url || "（無連結）"}\n\n` +
`偵測時間：${time}`;
}

// 主流程：db = firestore, pushMessage(to,text) 可選
async function runPriceCheck(db, pushMessage, opts = {}) {
const now = Date.now();
const snap = await db.collection("priceWatch").where("enabled", "==", true).get();
const summary = { items: snap.size, checked: 0, alerts: [], suspicious: [], skipped: 0};

for (const doc of snap.docs) {
const item = { id: doc.id,...doc.data()};
const platforms = (Array.isArray(item.platforms) && item.platforms.length
? item.platforms
: Object.keys(PLATFORM_INTERVAL_MS)).filter((p) => PLATFORM_INTERVAL_MS[p]);
const lastCheck = {...(item.lastCheck || {})};

const due = platforms.filter((p) => {
if (opts.force) return true;
const prev = lastCheck[p]?.checkedAt;
const prevMs = prev?.toMillis? prev.toMillis(): prev? new Date(prev).getTime(): 0;
return now - prevMs >= PLATFORM_INTERVAL_MS[p] - 30 * 1000;
});
if (!due.length) { summary.skipped++; continue;}

const biggoDue = due.filter((p) => p!== "SHEIN");
let results = {};
if (biggoDue.length) results = await checkBiggoPlatforms(item, biggoDue);
if (due.includes("SHEIN")) results.SHEIN = await checkShein(item);

for (const p of due) {
lastCheck[p] = {...results[p], checkedAt: new Date(now)};
}
summary.checked++;

const alert = evaluateAlert(item, lastCheck);
const update = { lastCheck, lastCheckedAt: new Date(now)};

if (alert && alert.suspicious) {
update.lastSuspicious = {
platform: alert.platform, price: alert.price, title: alert.title || "",
url: alert.url || "", reason: alert.reason, at: new Date(now),
};
summary.suspicious.push({ name: item.name,...update.lastSuspicious});
} else if (alert) {
const alertKey = `${alert.platform}:${alert.price}`;
const prevAlert = item.lastAlerted || {};
const prevMs = prevAlert.at?.toMillis? prevAlert.at.toMillis()
: prevAlert.at? new Date(prevAlert.at).getTime(): 0;
const deduped = prevAlert.key === alertKey && now - prevMs < 24 * 60 * 60 * 1000;
if (!deduped) {
const alertDoc = {
watchId: item.id,
name: item.name,
brand: item.brand || "",
platform: alert.platform,
price: alert.price,
targetPrice: Number(item.targetPrice) || null,
title: alert.title || "",
url: alert.url || "",
reason: alert.reason,
createdAt: new Date(now),
timestamp: new Date(now),
};
await db.collection("priceAlerts").add(alertDoc);
update.lastAlerted = { key: alertKey, at: new Date(now)};
summary.alerts.push(alertDoc);

if (pushMessage) {
// 只推到已註冊「盯價通知 開」的群組，與每日提醒脫鉤；沒註冊就不推
const settingsSnap = await db.collection("settings")
.where("priceAlertEnabled", "==", true).get();
const text = buildAlertText(item, alert, now);
for (const s of settingsSnap.docs) {
try { await pushMessage(s.id, text);} catch (e) { /* 推播失敗不擋流程 */}
}
summary.pushedTo = settingsSnap.size;
}
}
}
await doc.ref.update(update);
}
return summary;
}

module.exports = { runPriceCheck, parseBiggo, titleMatches, evaluateAlert, buildAlertText, PLATFORM_INTERVAL_MS};
