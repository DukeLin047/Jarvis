const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const admin = require("firebase-admin");
const crypto = require("crypto");
const { createGeminiClient, friendlyGeminiError } = require("./gemini");
const { runPriceCheck, normalizeUrl } = require("./pricewatch");
const { isUpcomingTodo, isUpcomingNote, money } = require("./upcoming");
const { pinHmac, verifyPin, validateNewPin, isLockedOut, nextAttempts, ipKey } = require("./auth");

admin.initializeApp();
const db = admin.firestore();

const LINE_CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET;
const LINE_CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;

const CATEGORIES = ["餐飲", "交通", "生活用品", "醫療", "娛樂", "其他"];
const TAGS = ["家用", "工作", "個人"];

// 分帳標籤：#工作 / #個人 / #家用，或自訂 #標籤；沒寫預設家用
function extractTag(text) {
  let tag = "家用";
  const rest = String(text).replace(/#(\S+)/g, (m, t) => { tag = t.slice(0, 10); return " "; });
  return { tag, rest: rest.replace(/\s+/g, " ").trim() };
}

function formatDate(date) {
  const taipei = new Date(date.toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
  const m = taipei.getMonth() + 1;
  const d = taipei.getDate();
  const wd = ["日", "一", "二", "三", "四", "五", "六"][taipei.getDay()];
  return `${m}/${d}(${wd})`;
}

function taipeiNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}

function yearMonthOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

// ---------- LINE API helpers ----------

async function replyMessage(replyToken, text) {
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: "text", text: text.slice(0, 4900) }],
    }),
  });
}

async function replyMessages(replyToken, texts) {
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: texts.slice(0, 5).map((t) => ({ type: "text", text: t.slice(0, 4900) })),
    }),
  });
}

async function pushMessage(to, text, buttons) {
  const message = { type: "text", text: text.slice(0, 4900) };
  const items = (buttons || []).slice(0, 13).map((b) => ({
    type: "action",
    action: b.data.startsWith("text:")
      ? { type: "message", label: b.label.slice(0, 20), text: b.data.slice(5) }
      : { type: "postback", label: b.label.slice(0, 20), data: b.data, displayText: b.displayText || b.label },
  }));
  if (items.length > 0) message.quickReply = { items };
  await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ to, messages: [message] }),
  });
}

// 群組全員可用：不設白名單，任何成員都能操作；新增資料標記新增者。
const nameCache = new Map(); // key -> { name, at }，避免每次打 LINE API
const NAME_CACHE_MS = 6 * 60 * 60 * 1000;

async function getActor(source) {
  const userId = source?.userId || "";
  const fallback = userId ? `成員${userId.slice(-4)}` : "群組成員";
  if (!userId) return { id: "", name: fallback };
  const cacheKey = `${source.groupId || source.roomId || "user"}:${userId}`;
  const hit = nameCache.get(cacheKey);
  if (hit && Date.now() - hit.at < NAME_CACHE_MS) return { id: userId, name: hit.name };
  try {
    let url;
    if (source.type === "group" && source.groupId) {
      url = `https://api.line.me/v2/bot/group/${source.groupId}/member/${userId}`;
    } else if (source.type === "room" && source.roomId) {
      url = `https://api.line.me/v2/bot/room/${source.roomId}/member/${userId}`;
    } else {
      url = `https://api.line.me/v2/bot/profile/${userId}`;
    }
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}` },
    });
    const data = await res.json().catch(() => ({}));
    const name = data.displayName || fallback;
    if (data.displayName) nameCache.set(cacheKey, { name, at: Date.now() });
    return { id: userId, name };
  } catch (e) {
    return { id: userId, name: fallback };
  }
}

// 新增者標籤：新資料用 createdByName，舊資料退回 sender，都沒有顯示未標記
function creatorLabel(d) {
  return `👤 ${d?.createdByName || d?.sender || "未標記"}`;
}

function getGroupId(source) {
  return source.groupId || source.roomId || source.userId;
}

// ---------- 第一階段：採買清單 / 今日作戰板 / 晚間清倉 ----------

async function replyQuick(replyToken, text, buttons) {
  const items = (buttons || []).slice(0, 13).map((b) => ({
    type: "action",
    action: b.data.startsWith("text:")
      ? { type: "message", label: b.label.slice(0, 20), text: b.data.slice(5) }
      : { type: "postback", label: b.label.slice(0, 20), data: b.data, displayText: b.displayText || b.label },
  }));
  const message = { type: "text", text: text.slice(0, 4900) };
  if (items.length > 0) message.quickReply = { items };
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ replyToken, messages: [message] }),
  });
}

const phase1 = require("./phase1")({
  db, admin, replyQuick, taipeiNow, formatDate, yearMonthOf,
});

// ---------- 第二階段：萬用收件匣（語音/照片）/ 全域搜尋 ----------

async function downloadLineContent(messageId) {
  const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    mimeType: res.headers.get("content-type") || "application/octet-stream",
    base64: buf.toString("base64"),
    size: buf.length,
  };
}

async function geminiParseMedia(mimeType, base64, messageType) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { error: "no_key" };
  const kind = messageType === "audio" ? "語音" : "照片";
  const prompt = `你是家庭記帳助手的辨識引擎。使用者傳了一${messageType === "audio" ? "段" : "張"}${kind}，請辨識後只輸出 JSON，不要其他文字。
可用類別：${CATEGORIES.join("、")}。
格式：{"intent":"expense|income|todo|note|shopping|appointment|unsure|chat","category":"類別或空字串","item":"項目名稱","amount":金額數字或0,"content":"待辦或備忘內容","tag":"家用|工作|個人","transcript":"語音逐字稿，或照片文字重點","reply":"intent 為 chat 時的簡短回覆","appointments":[{"patient":"就診者姓名或空字串","hospital":"醫院或空字串","department":"科別或空字串","doctor":"醫生或空字串","date":"YYYY-MM-DD 或空字串","time":"HH:MM 24小時制或空字串","note":"注意事項如抽血/空腹/帶健保卡或空字串"}]}
規則：語音先轉成文字再判斷；照片是回診單/預約單/掛號單（有就診日期、醫院科別）是 appointment，填 appointments 陣列：逐列掃描整張單不要漏列，有幾位醫生/幾個回診時段就填幾筆，同一天不同醫生分開、不同日期分開，每筆各自填就診者/醫院/科別/醫生/日期/時間/備註，共通的就診者與醫院每筆都要填，日期看不清楚就填空字串絕對不要編造；收據/發票照片抓總金額與店家或品項，是 expense；照片分不出是回診單還是收據是 unsure，appointments 與 item/amount 都盡量填；絕對不要輸出身分證字號、健保卡號等證件號碼；東西快沒了、要買但還沒買是 shopping（item 填物品名）；已花錢是 expense；收到錢是 income；要做的事是 todo（content 保留日期文字）；記住資訊是 note；金額看不清楚或沒有就填 0，絕對不要編造；無法歸類是 chat。tag 分帳：提到工作/公司/客戶是工作，個人花費是個人，沒提到是家用。`;
  const client = createGeminiClient({ apiKey: key });
  return client.generateJson([
    { text: prompt },
    { inline_data: { mime_type: mimeType, data: base64 } },
  ]);
}

const phase2 = require("./phase2")({
  db, admin, replyQuick, replyMessage, taipeiNow, formatDate, yearMonthOf,
  categories: CATEGORIES, tags: TAGS, geminiParseMedia, downloadLineContent, friendlyGeminiError,
});

async function phase1Route(text, event, replyToken) {
  const t = text.trim();
  const hit =
    ["今日","作戰板","今日作戰板","清倉","晚間清倉","採買","採買清單","購物清單","常買","常買清單"].includes(t) ||
    /^加入採買\s*.+$/.test(t) || /^採買\s+.+$/.test(t) || /^(?:已買|買好)\s+.+$/.test(t);
  if (!hit) return false;
  const groupId = getGroupId(event.source);
  const actor = await getActor(event.source);
  return phase1.routeText(text, groupId, actor, replyToken);
}

// ---------- 記帳（支出） ----------

function parseExpense(text) {
  const { tag, rest } = extractTag(text);
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;

  const amountStr = tokens[tokens.length - 1];
  const amount = parseFloat(amountStr.replace(/[,元]/g, ""));
  if (isNaN(amount)) return null;

  let category = "其他";
  let itemTokens;
  if (CATEGORIES.includes(tokens[0])) {
    category = tokens[0];
    itemTokens = tokens.slice(1, -1);
  } else {
    itemTokens = tokens.slice(0, -1);
  }
  const item = itemTokens.join(" ").trim();
  if (!item) return null;

  return { category, item, amount, tag };
}

async function checkBudgetWarning(groupId, category) {
  const settingsDoc = await db.collection("settings").doc(groupId).get();
  const budgets = settingsDoc.exists ? settingsDoc.data().budgets || {} : {};
  const budget = budgets[category];
  if (!budget) return "";

  const yearMonth = yearMonthOf(taipeiNow());
  const snap = await db.collection("expenses").where("groupId", "==", groupId).get();
  const spent = snap.docs
    .map((d) => d.data())
    .filter((d) => d.yearMonth === yearMonth && d.category === category)
    .reduce((s, d) => s + d.amount, 0);

  if (spent >= budget) {
    return `\n\n⚠️ 本月「${category}」已超支！\n已花 ${money(spent)}／預算 ${money(budget)}`;
  } else if (spent >= budget * 0.8) {
    return `\n\n🔔 本月「${category}」接近預算\n已花 ${money(spent)}／預算 ${money(budget)}`;
  }
  return "";
}

async function handleDeleteExpense(keyword, groupId, replyToken) {
  if (!keyword) {
    await replyMessage(replyToken, "格式: 刪除記帳 關鍵字\n例如: 刪除記帳 午餐");
    return;
  }
  const snap = await db.collection("expenses").where("groupId", "==", groupId).get();
  const docs = snap.docs
    .filter((d) => d.data().item.includes(keyword))
    .sort((a, b) => (b.data().timestamp?.toMillis?.() || 0) - (a.data().timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, `找不到符合「${keyword}」的記帳紀錄`);
    return;
  }
  const target = docs[0];
  const data = target.data();
  await target.ref.delete();
  await replyMessage(replyToken, `🗑️ 已刪除記帳\n\n${data.category} - ${data.item}\n金額：${money(data.amount)}`);
}

async function handleEditExpense(text, groupId, actor, replyToken) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 3) {
    await replyMessage(
      replyToken,
      "格式: 改記帳 舊關鍵字 類別 項目 金額\n例如: 改記帳 午餐 餐飲 排骨飯 120\n(類別可省略)"
    );
    return;
  }
  const keyword = tokens[0];
  const parsed = parseExpense(tokens.slice(1).join(" "));
  if (!parsed) {
    await replyMessage(replyToken, "新內容格式不對喔～請用: 改記帳 舊關鍵字 類別 項目 金額");
    return;
  }

  const snap = await db.collection("expenses").where("groupId", "==", groupId).get();
  const docs = snap.docs
    .filter((d) => d.data().item.includes(keyword))
    .sort((a, b) => (b.data().timestamp?.toMillis?.() || 0) - (a.data().timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, `找不到符合「${keyword}」的記帳紀錄`);
    return;
  }
  const target = docs[0];
  const old = target.data();
  await target.ref.update({
    category: parsed.category,
    item: parsed.item,
    amount: parsed.amount,
    tag: parsed.tag,
    editedBy: actor.name, editedById: actor.id || "",
    editedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await replyMessage(
    replyToken,
    `✏️ 已修改記帳\n\n${old.category} - ${old.item} ${money(old.amount)}\n→ ${parsed.category} - ${parsed.item} ${money(parsed.amount)}\n修改人：${actor.name}`
  );
}

async function handleAddExpense(text, groupId, actor, replyToken) {
  const parsed = parseExpense(text);
  if (!parsed) {
    await replyMessage(
      replyToken,
      "格式不對喔～請用:\n記帳 類別 項目 金額\n例如: 記帳 餐飲 午餐 150\n(類別可省略，會自動歸類「其他」)\n\n可用類別: " +
        CATEGORIES.join("/")
    );
    return;
  }
  const now = taipeiNow();
  const yearMonth = yearMonthOf(now);

  await db.collection("expenses").add({
    groupId,
    category: parsed.category,
    item: parsed.item,
    amount: parsed.amount,
    tag: parsed.tag,
    sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
    yearMonth,
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
  });

  const warning = await checkBudgetWarning(groupId, parsed.category);

  await replyMessage(
    replyToken,
    `✅ 已記帳\n\n${parsed.category} - ${parsed.item}\n金額：${money(parsed.amount)}\n🏷️ 分帳：${parsed.tag}\n日期：${formatDate(now)}\n👤 ${actor.name}${warning}`
  );
}

async function handleQueryExpense(text, groupId, replyToken) {
  const arg = text.trim();
  const yearMonth = yearMonthOf(taipeiNow());

  const snap = await db.collection("expenses").where("groupId", "==", groupId).get();
  let docs = snap.docs.map((d) => d.data()).filter((d) => d.yearMonth === yearMonth);

  let title = `📊 本月記帳統計（${yearMonth}）`;
  if (arg && CATEGORIES.includes(arg)) {
    docs = docs.filter((d) => d.category === arg);
    title = `📊 本月「${arg}」明細`;
  } else if (arg && (TAGS.includes(arg) || arg.startsWith("#"))) {
    const tag = arg.replace(/^#/, "");
    docs = docs.filter((d) => (d.tag || "家用") === tag);
    title = `📊 本月🏷️「${tag}」明細`;
  }

  if (docs.length === 0) {
    await replyMessage(replyToken, "本月還沒有任何記帳紀錄喔");
    return;
  }

  docs.sort((a, b) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0));

  if (arg && (CATEGORIES.includes(arg) || TAGS.includes(arg) || arg.startsWith("#"))) {
    const lines = docs
      .slice(0, 15)
      .map((d) => `・${formatDate(d.timestamp?.toDate?.() || new Date())} ${d.item}　${money(d.amount)}\n　　${creatorLabel(d)}`);
    const total = docs.reduce((s, d) => s + d.amount, 0);
    await replyMessage(replyToken, `${title}\n\n${lines.join("\n\n")}\n\n小計：${money(total)}`);
  } else {
    const byCategory = {};
    let total = 0;
    for (const d of docs) {
      byCategory[d.category] = (byCategory[d.category] || 0) + d.amount;
      total += d.amount;
    }
    const lines = Object.entries(byCategory)
      .sort((a, b) => b[1] - a[1])
      .map(([cat, amt]) => `・${cat}：${money(amt)}`);
    const byTag = {};
    for (const d of docs) byTag[d.tag || "家用"] = (byTag[d.tag || "家用"] || 0) + d.amount;
    const tagLines = Object.entries(byTag)
      .sort((a, b) => b[1] - a[1])
      .map(([t, amt]) => `・🏷️ ${t}：${money(amt)}`);

    const incomeSnap = await db.collection("incomes").where("groupId", "==", groupId).get();
    const incomeTotal = incomeSnap.docs
      .map((d) => d.data())
      .filter((d) => d.yearMonth === yearMonth)
      .reduce((s, d) => s + d.amount, 0);
    const balance = incomeTotal - total;

    await replyMessage(
      replyToken,
      `${title}\n\n【各類別】\n${lines.join("\n")}\n\n【分帳】\n${tagLines.join("\n")}\n\n支出總計：${money(total)}\n收入總計：${money(incomeTotal)}\n結餘：${money(balance)}\n\n輸入「查帳 類別」或「查帳 工作」可看明細`
    );
  }
}

// ---------- 收入 ----------

function parseIncome(text) {
  const { tag, rest } = extractTag(text);
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;
  const amountStr = tokens[tokens.length - 1];
  const amount = parseFloat(amountStr.replace(/[,元]/g, ""));
  if (isNaN(amount)) return null;
  const item = tokens.slice(0, -1).join(" ").trim();
  if (!item) return null;
  return { item, amount, tag };
}

async function handleAddIncome(text, groupId, actor, replyToken) {
  const parsed = parseIncome(text);
  if (!parsed) {
    await replyMessage(replyToken, "格式: 收入 項目 金額\n例如: 收入 薪水 45000");
    return;
  }
  const now = taipeiNow();
  const yearMonth = yearMonthOf(now);

  await db.collection("incomes").add({
    groupId,
    item: parsed.item,
    amount: parsed.amount,
    tag: parsed.tag,
    sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
    yearMonth,
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
  });

  await replyMessage(
    replyToken,
    `✅ 已記錄收入\n\n${parsed.item}\n金額：${money(parsed.amount)}\n🏷️ 分帳：${parsed.tag}\n日期：${formatDate(now)}\n👤 ${actor.name}`
  );
}

async function handleQueryIncome(groupId, replyToken) {
  const yearMonth = yearMonthOf(taipeiNow());
  const snap = await db.collection("incomes").where("groupId", "==", groupId).get();
  const docs = snap.docs
    .map((d) => d.data())
    .filter((d) => d.yearMonth === yearMonth)
    .sort((a, b) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, "本月還沒有任何收入紀錄喔");
    return;
  }
  const lines = docs.map((d) => `・${formatDate(d.timestamp?.toDate?.() || new Date())} ${d.item}　${money(d.amount)}\n　　${creatorLabel(d)}`);
  const total = docs.reduce((s, d) => s + d.amount, 0);
  await replyMessage(replyToken, `💰 本月收入（${yearMonth}）\n\n${lines.join("\n\n")}\n\n總計：${money(total)}`);
}

// ---------- 預算 ----------

async function handleSetBudget(text, groupId, replyToken) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== 2 || !CATEGORIES.includes(tokens[0])) {
    await replyMessage(
      replyToken,
      "格式: 設定預算 類別 金額\n例如: 設定預算 餐飲 3000\n可用類別: " + CATEGORIES.join("/")
    );
    return;
  }
  const category = tokens[0];
  const amount = parseFloat(tokens[1]);
  if (isNaN(amount)) {
    await replyMessage(replyToken, "金額格式不對喔～請用: 設定預算 類別 金額");
    return;
  }

  await db.collection("settings").doc(groupId).set(
    { budgets: { [category]: amount } },
    { merge: true }
  );
  await replyMessage(replyToken, `✅ 已設定預算\n\n${category}：${money(amount)}／月`);
}

async function handleQueryBudget(groupId, replyToken) {
  const settingsDoc = await db.collection("settings").doc(groupId).get();
  const budgets = settingsDoc.exists ? settingsDoc.data().budgets || {} : {};
  const categories = Object.keys(budgets);

  if (categories.length === 0) {
    await replyMessage(replyToken, "目前還沒有設定任何預算\n格式: 設定預算 類別 金額");
    return;
  }

  const yearMonth = yearMonthOf(taipeiNow());
  const snap = await db.collection("expenses").where("groupId", "==", groupId).get();
  const docs = snap.docs.map((d) => d.data()).filter((d) => d.yearMonth === yearMonth);

  const lines = categories.map((cat) => {
    const spent = docs.filter((d) => d.category === cat).reduce((s, d) => s + d.amount, 0);
    const budget = budgets[cat];
    const pct = Math.round((spent / budget) * 100);
    const flag = spent >= budget ? "⚠️" : spent >= budget * 0.8 ? "🔔" : "✅";
    return `${flag} ${cat}：${money(spent)}／${money(budget)}（${pct}%）`;
  });

  await replyMessage(replyToken, `💳 本月預算狀況（${yearMonth}）\n\n${lines.join("\n\n")}`);
}

// ---------- 待辦 ----------

function parseDueDate(content) {
  const tokens = content.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { content: content.trim(), dueMonth: null, dueDay: null };
  const last = tokens[tokens.length - 1];
  const m = last.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (m) {
    return {
      content: tokens.slice(0, -1).join(" "),
      dueMonth: parseInt(m[1], 10),
      dueDay: parseInt(m[2], 10),
    };
  }
  return { content: content.trim(), dueMonth: null, dueDay: null };
}

async function handleDeleteTodo(keyword, groupId, replyToken) {
  if (!keyword) {
    await replyMessage(replyToken, "格式: 刪除待辦 關鍵字\n例如: 刪除待辦 買尿布");
    return;
  }
  const snap = await db.collection("todos").where("groupId", "==", groupId).get();
  const docs = snap.docs
    .filter((d) => d.data().content.includes(keyword))
    .sort((a, b) => (b.data().timestamp?.toMillis?.() || 0) - (a.data().timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, `找不到符合「${keyword}」的待辦事項`);
    return;
  }
  const target = docs[0];
  const content = target.data().content;
  await target.ref.delete();
  await replyMessage(replyToken, `🗑️ 已刪除待辦\n\n「${content}」`);
}

async function handleEditTodo(text, groupId, actor, replyToken) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    await replyMessage(replyToken, "格式: 改待辦 舊關鍵字 新內容\n例如: 改待辦 尿布 買濕紙布");
    return;
  }
  const keyword = tokens[0];
  const newContentRaw = tokens.slice(1).join(" ");
  const { content: newContent, dueMonth, dueDay } = parseDueDate(newContentRaw);

  const snap = await db.collection("todos").where("groupId", "==", groupId).get();
  const docs = snap.docs
    .filter((d) => d.data().content.includes(keyword))
    .sort((a, b) => (b.data().timestamp?.toMillis?.() || 0) - (a.data().timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, `找不到符合「${keyword}」的待辦事項`);
    return;
  }
  const target = docs[0];
  const old = target.data().content;
  await target.ref.update({
    content: newContent,
    dueMonth: dueMonth || null,
    dueDay: dueDay || null,
    remindedDate: null,
    editedBy: actor.name, editedById: actor.id || "",
    editedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await replyMessage(replyToken, `✏️ 已修改待辦\n\n「${old}」\n→「${newContent}」\n修改人：${actor.name}`);
}

async function handleAddTodo(text, groupId, actor, replyToken) {
  if (!text) {
    await replyMessage(replyToken, "格式: 待辦 內容 (日期可省略)\n例如: 待辦 買尿布\n待辦 倒垃圾 7/20");
    return;
  }
  const { content, dueMonth, dueDay } = parseDueDate(text);
  if (!content) {
    await replyMessage(replyToken, "格式: 待辦 內容 (日期可省略)\n例如: 待辦 買尿布\n待辦 倒垃圾 7/20");
    return;
  }

  await db.collection("todos").add({
    groupId,
    content,
    done: false,
    dueMonth: dueMonth || null,
    dueDay: dueDay || null,
    remindedDate: null,
    sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
  });

  const dueText = dueMonth ? `\n提醒日期：${dueMonth}/${dueDay}` : "";
  await replyMessage(replyToken, `✅ 已加入待辦\n\n「${content}」${dueText}\n👤 ${actor.name}`);
}

async function handleQueryTodo(groupId, replyToken) {
  const snap = await db.collection("todos").where("groupId", "==", groupId).get();
  const now = taipeiNow();
  const docs = snap.docs
    .map((d) => d.data())
    .filter((d) => isUpcomingTodo(d, now))
    .sort((a, b) => (a.timestamp?.toMillis?.() || 0) - (b.timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, "📝 待辦事項\n\n目前沒有即將到來的待辦 🎉\n已過的待辦可以到後台搜尋框查詢。");
    return;
  }
  const lines = docs.map((d, i) => {
    const due = d.dueMonth ? `（${d.dueMonth}/${d.dueDay} 到期）` : "";
    return `${i + 1}. ${d.content}${due}\n　　${creatorLabel(d)}`;
  });
  await replyMessage(replyToken, `📝 待辦事項（${docs.length} 項）\n\n${lines.join("\n\n")}\n\n完成後輸入「完成 關鍵字」`);
}

async function handleCompleteTodo(keyword, groupId, actor, replyToken) {
  if (!keyword) {
    await replyMessage(replyToken, "格式: 完成 關鍵字\n例如: 完成 買尿布");
    return;
  }
  const snap = await db.collection("todos").where("groupId", "==", groupId).get();
  const target = snap.docs.find((d) => !d.data().done && d.data().content.includes(keyword));

  if (!target) {
    await replyMessage(replyToken, `找不到符合「${keyword}」的待辦事項`);
    return;
  }
  await target.ref.update({
    done: true,
    doneBy: actor.name, completedById: actor.id || "", completedByName: actor.name,
    doneAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await replyMessage(replyToken, `✅ 已完成\n\n「${target.data().content}」\n完成人：${actor.name}`);
}

// ---------- 備忘 ----------

async function handleDeleteNote(keyword, groupId, replyToken) {
  if (!keyword) {
    await replyMessage(replyToken, "格式: 刪除備忘 關鍵字\n例如: 刪除備忘 聚餐");
    return;
  }
  const snap = await db.collection("notes").where("groupId", "==", groupId).get();
  const docs = snap.docs
    .filter((d) => d.data().content.includes(keyword))
    .sort((a, b) => (b.data().timestamp?.toMillis?.() || 0) - (a.data().timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, `找不到符合「${keyword}」的備忘紀錄`);
    return;
  }
  const target = docs[0];
  const content = target.data().content;
  await target.ref.delete();
  await replyMessage(replyToken, `🗑️ 已刪除備忘\n\n「${content}」`);
}

async function handleEditNote(text, groupId, actor, replyToken) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    await replyMessage(replyToken, "格式: 改備忘 舊關鍵字 新內容\n例如: 改備忘 聚餐 改成週六聚餐");
    return;
  }
  const keyword = tokens[0];
  const newContent = tokens.slice(1).join(" ");

  const snap = await db.collection("notes").where("groupId", "==", groupId).get();
  const docs = snap.docs
    .filter((d) => d.data().content.includes(keyword))
    .sort((a, b) => (b.data().timestamp?.toMillis?.() || 0) - (a.data().timestamp?.toMillis?.() || 0));

  if (docs.length === 0) {
    await replyMessage(replyToken, `找不到符合「${keyword}」的備忘紀錄`);
    return;
  }
  const target = docs[0];
  const old = target.data().content;
  await target.ref.update({
    content: newContent,
    editedBy: actor.name, editedById: actor.id || "",
    editedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await replyMessage(replyToken, `✏️ 已修改備忘\n\n「${old}」\n→「${newContent}」\n修改人：${actor.name}`);
}

async function handleAddNote(content, groupId, actor, replyToken) {
  if (!content) {
    await replyMessage(replyToken, "格式: 備忘 內容\n例如: 備忘 週日阿嬤生日");
    return;
  }
  await db.collection("notes").add({
    groupId,
    content,
    sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
  });
  await replyMessage(replyToken, `✅ 已記錄備忘\n\n「${content}」\n日期：${formatDate(taipeiNow())}\n👤 ${actor.name}`);
}

async function handleQueryNote(groupId, replyToken) {
  const snap = await db.collection("notes").where("groupId", "==", groupId).get();
  const now = taipeiNow();
  const docs = snap.docs
    .map((d) => d.data())
    .filter((d) => isUpcomingNote(d, now))
    .sort((a, b) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0))
    .slice(0, 10);

  if (docs.length === 0) {
    await replyMessage(replyToken, "📌 備忘提醒\n\n目前沒有即將到來的備忘。\n已過的備忘可以到後台搜尋框查詢。");
    return;
  }

  const groups = [];
  for (const d of docs) {
    const dateLabel = formatDate(d.timestamp?.toDate?.() || new Date());
    let group = groups.find((g) => g.dateLabel === dateLabel);
    if (!group) {
      group = { dateLabel, items: [] };
      groups.push(group);
    }
    group.items.push(d);
  }

  let text = "📌 備忘提醒";
  for (const g of groups) {
    text += `\n${g.dateLabel}\n`;
    text += g.items.map((d, i) => `${i + 1}. ${d.content}\n　　${creatorLabel(d)}`).join("\n\n");
  }

  await replyMessage(replyToken, text);
}

// ---------- 依日期查詢 ----------

async function handleQueryByDate(year, month, day, groupId, replyToken) {
  const [expSnap, incSnap, todoSnap, noteSnap] = await Promise.all([
    db.collection("expenses").where("groupId", "==", groupId).get(),
    db.collection("incomes").where("groupId", "==", groupId).get(),
    db.collection("todos").where("groupId", "==", groupId).get(),
    db.collection("notes").where("groupId", "==", groupId).get(),
  ]);

  const toTaipei = (timestamp) =>
    new Date(timestamp.toDate().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));

  const matchDate = (timestamp) => {
    if (!timestamp?.toDate) return false;
    const d = toTaipei(timestamp);
    if (d.getMonth() + 1 !== month || d.getDate() !== day) return false;
    return year ? d.getFullYear() === year : true;
  };

  const byTimeDesc = (a, b) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0);

  const expenses = expSnap.docs.map((d) => d.data()).filter((d) => matchDate(d.timestamp)).sort(byTimeDesc);
  const incomes = incSnap.docs.map((d) => d.data()).filter((d) => matchDate(d.timestamp)).sort(byTimeDesc);
  const notes = noteSnap.docs.map((d) => d.data()).filter((d) => matchDate(d.timestamp)).sort(byTimeDesc);

  // 待辦：當天新增的 + 設定當天到期的
  const todos = todoSnap.docs
    .map((d) => d.data())
    .map((d) => {
      const created = matchDate(d.timestamp);
      let due = d.dueMonth === month && d.dueDay === day;
      if (due && year && d.timestamp?.toDate) {
        due = toTaipei(d.timestamp).getFullYear() === year;
      }
      return { ...d, _created: created, _due: due };
    })
    .filter((d) => d._created || d._due)
    .sort(byTimeDesc);

  const label = year ? `${year}/${month}/${day}` : `${month}/${day}`;

  if (expenses.length === 0 && incomes.length === 0 && todos.length === 0 && notes.length === 0) {
    await replyMessage(replyToken, `找不到 ${label} 的任何記帳、待辦或備忘紀錄`);
    return;
  }

  let text = `📅 ${label} 紀錄`;

  // 記帳（支出 + 收入）
  if (expenses.length > 0 || incomes.length > 0) {
    text += `\n\n【記帳】`;
    let n = 1;
    for (const d of expenses) {
      text += `\n${n++}. ${d.category} ${d.item}　-${money(d.amount)}\n　　${creatorLabel(d)}`;
    }
    for (const d of incomes) {
      text += `\n${n++}. 收入 ${d.item}　+${money(d.amount)}\n　　${creatorLabel(d)}`;
    }
    const expTotal = expenses.reduce((s, d) => s + d.amount, 0);
    const incTotal = incomes.reduce((s, d) => s + d.amount, 0);
    text += `\n\n支出 ${money(expTotal)}`;
    if (incomes.length > 0) text += `／收入 ${money(incTotal)}`;
  }

  // 待辦
  if (todos.length > 0) {
    text += `\n\n【待辦】`;
    todos.forEach((d, i) => {
      const mark = d.done ? "✅" : "⬜";
      const tag = d._due ? " 📌到期" : "";
      text += `\n${i + 1}. ${mark} ${d.content}${tag}\n　　${creatorLabel(d)}`;
    });
  }

  // 備忘
  if (notes.length > 0) {
    text += `\n\n【備忘】`;
    notes.forEach((d, i) => {
      text += `\n${i + 1}. ${d.content}\n　　${creatorLabel(d)}`;
    });
  }

  await replyMessage(replyToken, text);
}

// ---------- 每日提醒（兩種：每日摘要 + 待辦到期提醒） ----------

async function handleSetReminder(text, groupId, replyToken) {
  const arg = text.trim();

  if (arg === "關閉") {
    await db.collection("settings").doc(groupId).set({ reminderEnabled: false }, { merge: true });
    await replyMessage(replyToken, "已關閉每日待辦提醒 🔕");
    return;
  }

  if (!arg) {
    const doc = await db.collection("settings").doc(groupId).get();
    const data = doc.exists ? doc.data() : {};
    if (data.reminderEnabled) {
      await replyMessage(replyToken, `目前每日提醒：開啟 ⏰ ${data.reminderTime}\n關閉請輸入「提醒 關閉」`);
    } else {
      await replyMessage(replyToken, `目前每日提醒：關閉\n開啟請輸入「提醒 時間」，例如: 提醒 20:00`);
    }
    return;
  }

  const match = arg.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    await replyMessage(replyToken, "格式: 提醒 時間\n例如: 提醒 20:00\n關閉請輸入: 提醒 關閉");
    return;
  }
  const hh = String(parseInt(match[1], 10)).padStart(2, "0");
  const mm = match[2];
  const time = `${hh}:${mm}`;

  await db.collection("settings").doc(groupId).set(
    { reminderEnabled: true, reminderTime: time },
    { merge: true }
  );
  await replyMessage(replyToken, `⏰ 已開啟每日待辦提醒\n\n時間：${time}\n每天這個時間傳即將到來的待辦清單。`);
}

const DUE_DATE_CHECK_TIME = "08:00"; // 每天固定檢查一次「今天到期」的待辦

exports.dailyReminderCheck = onSchedule(
  { schedule: "every 1 minutes", timeZone: "Asia/Taipei" },
  async () => {
    const taipei = taipeiNow();
    const hh = String(taipei.getHours()).padStart(2, "0");
    const mm = String(taipei.getMinutes()).padStart(2, "0");
    const currentTime = `${hh}:${mm}`;

    // 1. 各群組自訂的每日待辦摘要時間
    const settingsSnap = await db
      .collection("settings")
      .where("reminderEnabled", "==", true)
      .where("reminderTime", "==", currentTime)
      .get();

    for (const doc of settingsSnap.docs) {
      const groupId = doc.id;
      const todoSnap = await db.collection("todos").where("groupId", "==", groupId).get();
      const undone = todoSnap.docs
        .map((d) => d.data())
        .filter((d) => isUpcomingTodo(d, taipei))
        .sort((a, b) => (a.timestamp?.toMillis?.() || 0) - (b.timestamp?.toMillis?.() || 0));

      let text;
      if (undone.length === 0) {
        text = "⏰ 每日待辦提醒\n\n目前沒有即將到來的待辦 🎉";
      } else {
        const lines = undone.map((d, i) => {
          const due = d.dueMonth ? `（${d.dueMonth}/${d.dueDay} 到期）` : "";
          return `${i + 1}. ${d.content}${due}\n　　${creatorLabel(d)}`;
        });
        text = `⏰ 每日待辦提醒（${undone.length} 項）\n\n${lines.join("\n\n")}`;
      }
      await pushMessage(groupId, text);
    }

    // 2. 固定時間檢查「今天到期」的待辦事項（不論有沒有開啟每日摘要）
    if (currentTime === DUE_DATE_CHECK_TIME) {
      const todayMonth = taipei.getMonth() + 1;
      const todayDay = taipei.getDate();
      const todayStr = `${taipei.getFullYear()}-${todayMonth}-${todayDay}`;

      const dueSnap = await db
        .collection("todos")
        .where("done", "==", false)
        .where("dueMonth", "==", todayMonth)
        .where("dueDay", "==", todayDay)
        .get();

      const byGroup = {};
      for (const doc of dueSnap.docs) {
        const data = doc.data();
        if (data.remindedDate === todayStr) continue; // 今天已提醒過，避免重複
        if (!byGroup[data.groupId]) byGroup[data.groupId] = [];
        byGroup[data.groupId].push({ ref: doc.ref, data });
      }

      for (const groupId of Object.keys(byGroup)) {
        const items = byGroup[groupId];
        const lines = items.map((it, i) => `${i + 1}. ${it.data.content}\n　　${creatorLabel(it.data)}`);
        const text = `📅 今天到期的待辦\n\n${lines.join("\n\n")}`;
        await pushMessage(groupId, text);
        await Promise.all(items.map((it) => it.ref.update({ remindedDate: todayStr })));
      }
    }
  }
);

// ---------- 盯價通知開關（與每日提醒脫鉤） ----------
// 在群組傳「盯價通知 開」註冊該群組為達標即時推播目標；不開啟每日摘要。
async function handlePriceAlertToggle(text, groupId, replyToken) {
  const arg = text.trim();
  if (arg === "開" || arg === "開啟") {
    await db.collection("settings").doc(groupId).set(
      { priceAlertEnabled: true, priceAlertAt: new Date() }, { merge: true });
    await replyMessage(replyToken,
      "💸 盯價通知已開啟\n\n之後偵測到比你設定價格低的商品，會馬上在這個群組通知並附購買連結。\n沒有達標就不打擾。\n\n關閉請輸入「盯價通知 關」");
    return;
  }
  if (arg === "關" || arg === "關閉") {
    await db.collection("settings").doc(groupId).set(
      { priceAlertEnabled: false }, { merge: true });
    await replyMessage(replyToken, "💸 盯價通知已關閉 🔕\n\n達標只會顯示在後台比價清單。");
    return;
  }
  const doc = await db.collection("settings").doc(groupId).get();
  const on = doc.exists && doc.data().priceAlertEnabled;
  await replyMessage(replyToken, on
    ? "💸 盯價通知：開啟中\n\n達標會馬上在這個群組通知。\n關閉請輸入「盯價通知 關」"
    : "💸 盯價通知：未開啟\n\n開啟請輸入「盯價通知 開」，達標會馬上在這個群組通知並附購買連結。");
}

// ---------- 盯價忽略網址 ----------
// 通報按鈕「🚫 這個網址不要再傳」→ 記錄忽略，之後同網址不再通報。
async function handlePriceIgnorePostback(data, actor, replyToken) {
  if (data.startsWith("pwignore:")) {
    const alertId = data.slice("pwignore:".length);
    const alertDoc = await db.collection("priceAlerts").doc(alertId).get();
    if (!alertDoc.exists) {
      await replyMessage(replyToken, "🚫 這筆通報已不存在，無法忽略");
      return true;
    }
    const a = alertDoc.data();
    const normalizedUrl = normalizeUrl(a.url);
    if (!normalizedUrl) {
      await replyMessage(replyToken, "🚫 這筆通報沒有購買網址，無法忽略");
      return true;
    }
    const dup = await db.collection("priceWatchIgnore")
      .where("normalizedUrl", "==", normalizedUrl).limit(1).get();
    let ignoreId;
    if (dup.empty) {
      const ref = await db.collection("priceWatchIgnore").add({
        url: a.url || "",
        normalizedUrl,
        watchId: a.watchId || "",
        name: a.name || "",
        brand: a.brand || "",
        platform: a.platform || "",
        price: a.price || null,
        ignoredById: actor?.id || "",
        ignoredByName: actor?.name || "",
        createdAt: new Date(),
        timestamp: new Date(),
      });
      ignoreId = ref.id;
    } else {
      ignoreId = dup.docs[0].id;
    }
    await replyQuick(replyToken,
      `🚫 已忽略，之後這個網址不再通報\n\n🛍️ ${a.brand ? a.brand + " " : ""}${a.name}\n平台：${a.platform}\n\n其他網址的低價照常通報。\n想恢復請按下面按鈕，或輸入「盯價忽略清單」`,
      [{ label: "↩️ 取消忽略", data: `pwunignore:${ignoreId}`, displayText: "↩️ 取消忽略" }]);
    return true;
  }
  if (data.startsWith("pwunignore:")) {
    const ignoreId = data.slice("pwunignore:".length);
    const doc = await db.collection("priceWatchIgnore").doc(ignoreId).get();
    if (!doc.exists) {
      await replyMessage(replyToken, "↩️ 這筆忽略已不存在（可能已取消）");
      return true;
    }
    const d = doc.data();
    await doc.ref.delete();
    await replyMessage(replyToken,
      `↩️ 已取消忽略\n\n🛍️ ${d.brand ? d.brand + " " : ""}${d.name}\n平台：${d.platform}\n\n之後這個網址達標會再通報。`);
    return true;
  }
  return false;
}

async function handlePriceIgnoreList(replyToken) {
  const snap = await db.collection("priceWatchIgnore").get();
  if (snap.empty) {
    await replyMessage(replyToken, "🚫 盯價忽略清單\n\n目前沒有忽略任何網址。\n通報時按「🚫 這個網址不要再傳」就會加進來。");
    return;
  }
  const docs = snap.docs.slice().sort((x, y) =>
    (y.data().timestamp?.toMillis?.() || 0) - (x.data().timestamp?.toMillis?.() || 0)).slice(0, 13);
  const lines = docs.map((doc, i) => {
    const d = doc.data();
    const url = String(d.url || "");
    const short = url.length > 60 ? url.slice(0, 60) + "…" : url;
    return `${i + 1}. ${d.brand ? d.brand + " " : ""}${d.name}｜${d.platform}\n　　${short}`;
  });
  await replyQuick(replyToken,
    `🚫 盯價忽略清單（${snap.size} 筆）\n\n${lines.join("\n\n")}\n\n按下面按鈕可取消忽略，之後達標會再通報。`,
    docs.map((doc, i) => ({
      label: `↩️ 取消忽略 ${i + 1}`,
      data: `pwunignore:${doc.id}`,
      displayText: `↩️ 取消忽略 ${i + 1}`,
    })));
}

// ---------- 免費程式盯價（不用 LLM） ----------
// 排程每小時；所有平台每小時檢查一次。
// 達標才寫 priceAlerts 並即時推播到已註冊「盯價通知 開」的群組。
exports.priceWatchCheck = onSchedule(
  { schedule: "every 1 hours", timeZone: "Asia/Taipei", timeoutSeconds: 300 },
  async () => {
    const summary = await runPriceCheck(db, pushMessage);
    console.log("priceWatchCheck", JSON.stringify({
      items: summary.items, checked: summary.checked,
      alerts: summary.alerts.length, suspicious: summary.suspicious.length,
    }));
  }
);

// ---------- 說明 ----------

const HELP_TEXT_1 = `🏠 家庭小管家 使用說明 (1/2)

【💰 記帳（支出）】
・記帳 類別 項目 金額
  例: 記帳 餐飲 午餐 150
  （類別可省略，自動歸類「其他」）
・查帳 → 看本月各類別統計+結餘
・查帳 類別 → 看該類別明細
  例: 查帳 餐飲
・改記帳 舊關鍵字 類別 項目 金額
  例: 改記帳 午餐 餐飲 排骨飯 120
・刪除記帳 關鍵字
  例: 刪除記帳 午餐

可用類別: ${CATEGORIES.join("/")}\n分帳標籤: 加 #工作 或 #個人（沒加預設家用）\n  例: 記帳 交通 計程車 200 #工作\n・查帳 工作 → 看該分帳明細

【💵 收入】
・收入 項目 金額
  例: 收入 薪水 45000
・查收入 → 看本月收入明細

【📊 預算】
・設定預算 類別 金額
  例: 設定預算 餐飲 3000
・查預算 → 看各類別花費/預算進度
（記帳超過預算八成或超支會自動提醒）`;

const HELP_TEXT_2 = `🏠 家庭小管家 使用說明 (2/2)

【📝 待辦】
・待辦 內容
  例: 待辦 買尿布
・待辦 內容 日期 → 加上到期提醒
  例: 待辦 倒垃圾 7/20
  （當天早上8點自動提醒一次）
・查待辦 → 看未完成清單
・完成 關鍵字
  例: 完成 買尿布
・改待辦 舊關鍵字 新內容
・刪除待辦 關鍵字

【📌 備忘】
・備忘 內容
  例: 備忘 週日阿嬤生日
・查備忘 → 看最近10筆
・改備忘 舊關鍵字 新內容
・刪除備忘 關鍵字

【📅 依日期查詢】
・查7/12 → 每年7/12的記帳+待辦+備忘
・查2026/7/12 → 只查該年當天

【⏰ 每日提醒】
・提醒 20:00 → 開啟，每天這時間傳待辦清單
・提醒 關閉 → 關閉
・提醒 → 查看目前設定

【💸 盯價通知】
・盯價通知 開 → 每小時檢查，達標馬上在這個群組通知+購買連結
・盯價通知 關 → 關閉
・盯價 → 立即檢查一次各平台價格
・通報按「🚫 這個網址不要再傳」→ 之後同網址不再通報
・盯價忽略清單 → 查看/取消忽略

【🛒 採買清單】
・採買 尿布 → 加入清單（或直接說「尿布快沒了」）
・採買清單 → 查看，點按鈕勾選已買
・常買 → 買過的東西一鍵再加入

【🛡️ 今日作戰板】
・今日作戰板 → 待辦+備忘+預算剩餘+今天花費一則看完

【🌙 晚間清倉】
・晚間清倉 → 一次一項處理未完成待辦

【📥 萬用收件匣】
・直接傳語音或照片（收據、回診單）→ AI 辨識後按「確認」才記錄\n・傳「回診」→ 查下一次回診時間\n・金額辨識錯按「✏️ 修改內容」，回覆正確數字就改好
・也可以打字：「晚餐 280」「明天買尿布」

【🔍 全域搜尋】
・搜尋 尿布 → 查記帳/待辦/備忘/採買紀錄
・或直接問：「上次尿布買多少」「下次回診哪天」

💻 也可以打開網頁查看完整列表與統計圖表：
https://dukelin047.github.io/Jarvis/`;

// ---------- 後台登入：家庭通關密語伺服器驗證，核准 Firebase Auth family claim ----------
function corsJson(req, res, status, body) {
  res.set("Access-Control-Allow-Origin", "https://dukelin047.github.io");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.status(status).json(body);
}

// 後台先匿名登入取得身分，再送密語+ID token；驗證通過核准 family claim
exports.familyLogin = onRequest(async (req, res) => {
  if (req.method === "OPTIONS") { corsJson(req, res, 204, {}); return; }
  if (req.method !== "POST") { corsJson(req, res, 405, { error: "method" }); return; }
  const pin = req.body && req.body.pin;
  const idToken = req.body && req.body.idToken;
  if (!pin || typeof pin !== "string" || pin.length > 64 || !idToken) {
    corsJson(req, res, 400, { error: "pin and idToken required" }); return;
  }
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch (e) {
    corsJson(req, res, 401, { error: "invalid idToken" }); return;
  }
  const now = Date.now();
  const attemptRef = db.collection("settings").doc("authAttempts_" + ipKey(req.ip));
  const attemptSnap = await attemptRef.get();
  const attempts = attemptSnap.exists ? attemptSnap.data() : null;
  if (isLockedOut(attempts, now)) {
    corsJson(req, res, 429, { error: "locked", message: "嘗試次數太多，請 15 分鐘後再試" });
    return;
  }
  const verifierSnap = await db.collection("settings").doc("authVerifier").get();
  const stored = verifierSnap.exists ? verifierSnap.data().hmac : null;
  if (!verifyPin(pin, stored, LINE_CHANNEL_SECRET)) {
    await attemptRef.set(nextAttempts(attempts, now));
    await new Promise((r) => setTimeout(r, 800)); // 延遲防暴力猜測
    corsJson(req, res, 401, { error: "wrong pin" });
    return;
  }
  await attemptRef.delete().catch(() => {});
  await admin.auth().setCustomUserClaims(decoded.uid, { family: true });
  corsJson(req, res, 200, { ok: true });
});

// ---------- 後台更換通關密語：已登入（family claim）＋驗舊密語才可換 ----------
// 更換後舊密語立即失效；其他已登入裝置的 family claim 會被撤銷，
// 需用新密語重新登入（已發出的 ID token 最多再有效 1 小時）。
exports.changePin = onRequest(async (req, res) => {
  if (req.method === "OPTIONS") { corsJson(req, res, 204, {}); return; }
  if (req.method !== "POST") { corsJson(req, res, 405, { error: "method" }); return; }
  const oldPin = req.body && req.body.oldPin;
  const newPin = req.body && req.body.newPin;
  const idToken = req.body && req.body.idToken;
  if (!oldPin || typeof oldPin !== "string" || oldPin.length > 64 || !idToken) {
    corsJson(req, res, 400, { error: "oldPin and idToken required" }); return;
  }
  const pinError = validateNewPin(oldPin, newPin);
  if (pinError) { corsJson(req, res, 400, { error: "invalid new pin", message: pinError }); return; }
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch (e) {
    corsJson(req, res, 401, { error: "invalid idToken" }); return;
  }
  if (!decoded.family) {
    corsJson(req, res, 403, { error: "not logged in", message: "請先登入後台再更換密語" }); return;
  }
  const now = Date.now();
  const attemptRef = db.collection("settings").doc("authAttempts_" + ipKey(req.ip));
  const attemptSnap = await attemptRef.get();
  const attempts = attemptSnap.exists ? attemptSnap.data() : null;
  if (isLockedOut(attempts, now)) {
    corsJson(req, res, 429, { error: "locked", message: "嘗試次數太多，請 15 分鐘後再試" });
    return;
  }
  const verifierRef = db.collection("settings").doc("authVerifier");
  const verifierSnap = await verifierRef.get();
  const stored = verifierSnap.exists ? verifierSnap.data().hmac : null;
  if (!verifyPin(oldPin, stored, LINE_CHANNEL_SECRET)) {
    await attemptRef.set(nextAttempts(attempts, now));
    await new Promise((r) => setTimeout(r, 800)); // 延遲防暴力猜測
    corsJson(req, res, 401, { error: "wrong pin", message: "舊密語不對喔，再試一次" });
    return;
  }
  await verifierRef.set({ hmac: pinHmac(newPin, LINE_CHANNEL_SECRET), updatedAt: now }, { merge: true });
  await attemptRef.delete().catch(() => {});
  // 撤銷其他裝置的 family claim，讓它們用新密語重新登入（本裝置維持登入）
  let revoked = 0;
  try {
    let pageToken;
    do {
      const page = await admin.auth().listUsers(1000, pageToken);
      for (const u of page.users) {
        if (u.uid !== decoded.uid && u.customClaims && u.customClaims.family) {
          await admin.auth().setCustomUserClaims(u.uid, {});
          await admin.auth().revokeRefreshTokens(u.uid).catch(() => {});
          revoked++;
        }
      }
      pageToken = page.pageToken;
    } while (pageToken);
  } catch (e) {
    console.error("changePin revoke other devices failed:", e.message);
  }
  corsJson(req, res, 200, { ok: true, revoked });
});

// ---------- 一次性設定：建立底部固定選單 ----------
exports.setupRichMenu = onRequest(async (req, res) => {
  if (req.query.secret !== LINE_CHANNEL_SECRET) {
    res.status(403).send("Forbidden");
    return;
  }

  try {
    const imgRes = await fetch("https://dukelin047.github.io/Jarvis/richmenu.png");
    if (!imgRes.ok) throw new Error("找不到 richmenu.png，請先上傳到 repo 根目錄");
    const imgBuffer = Buffer.from(await imgRes.arrayBuffer());

    const labels = ["記帳", "查帳", "待辦", "查待辦", "完成", "備忘", "查備忘", "說明"];
    const CW = 2500 / 4;
    const CH = 1686 / 2;
    const areas = labels.map((text, i) => {
      const col = i % 4;
      const row = Math.floor(i / 4);
      return {
        bounds: { x: Math.round(col * CW), y: Math.round(row * CH), width: Math.round(CW), height: Math.round(CH) },
        action: { type: "message", text },
      };
    });

    const createRes = await fetch("https://api.line.me/v2/bot/richmenu", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        size: { width: 2500, height: 1686 },
        selected: true,
        name: "家庭小管家選單",
        chatBarText: "選單",
        areas,
      }),
    });
    const createData = await createRes.json();
    if (!createData.richMenuId) throw new Error("建立選單失敗: " + JSON.stringify(createData));
    const richMenuId = createData.richMenuId;

    const uploadRes = await fetch(`https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: imgBuffer,
    });
    if (!uploadRes.ok) throw new Error("上傳圖片失敗: " + (await uploadRes.text()));

    const defaultRes = await fetch(`https://api.line.me/v2/bot/user/all/richmenu/${richMenuId}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}` },
    });
    if (!defaultRes.ok) throw new Error("設定預設選單失敗: " + (await defaultRes.text()));

    res.status(200).send(`選單設定成功！richMenuId: ${richMenuId}\n請重新打開 LINE 聊天室查看效果（可能需要切換分頁或重進聊天室）。`);
  } catch (err) {
    console.error(err);
    res.status(500).send("設定失敗: " + err.message);
  }
});


// ---------- AI 自然語言 ----------
// 需要環境變數 GEMINI_API_KEY（Google AI Studio 免費申請）。
// 沒有設定金鑰時自動略過，原有指令照常運作。

async function aiParseIntent(text) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { error: "no_key" };
  const prompt = `你是家庭記帳助手的意圖解析器。把使用者訊息解析成 JSON，只輸出 JSON，不要其他文字。
可用類別：${CATEGORIES.join("、")}。
格式：{"intent":"expense|income|todo|note|shopping|query_expense|query_todo|search|chat","category":"類別或空字串","item":"項目名稱","amount":金額數字或0,"content":"待辦或備忘內容","tag":"家用|工作|個人","keywords":["搜尋關鍵字"],"reply":"intent 為 chat 時的簡短回覆"}
規則：東西快沒了、要買但還沒買、提醒採買是 shopping（item 填物品名）；已經花錢買了、花錢、付費是 expense；領薪水、收到錢是 income；要做的事是 todo；記住資訊是 note；問本月花了多少是 query_expense；問目前待辦清單是 query_todo；問過去某筆紀錄或某件事的日期（例如「上次尿布買多少」「佑佑下次回診哪天」「上次聚餐花多少」）是 search，keywords 抽出核心名詞（例如 ["尿布"]、["回診"]）；其他閒聊是 chat。tag 分帳：提到工作/公司/客戶是工作，個人是個人，沒提到或 #家用 是家用，#工作/#個人 直接採用。
訊息：${text}`;
  const client = createGeminiClient({ apiKey: key });
  return client.generateJson([{ text: prompt }]);
}

async function handleAiNaturalLanguage(text, groupId, actor, replyToken) {
  const parsed = await aiParseIntent(text);
  if (!parsed || parsed.error) { await replyMessage(replyToken, friendlyGeminiError(parsed?.error) + "\n也可以用「說明」看固定指令 🙏"); return false; }
  const amount = Math.round(Number(parsed.amount) || 0);
  switch (parsed.intent) {
    case "expense":
      if (!parsed.item || amount <= 0) return false;
      await handleAddExpense(`${parsed.category || ""} ${parsed.item} ${amount} #${parsed.tag || "家用"}`.trim(), groupId, actor, replyToken);
      return true;
    case "income":
      if (!parsed.item || amount <= 0) return false;
      await handleAddIncome(`${parsed.item} ${amount} #${parsed.tag || "家用"}`, groupId, actor, replyToken);
      return true;
    case "todo":
      if (!parsed.content) return false;
      await handleAddTodo(parsed.content, groupId, actor, replyToken);
      return true;
    case "note":
      if (!parsed.content) return false;
      await handleAddNote(parsed.content, groupId, actor, replyToken);
      return true;
    case "shopping":
      if (!parsed.item) return false;
      await phase1.addShopping(parsed.item, groupId, actor, replyToken);
      return true;
    case "query_expense":
      await handleQueryExpense("", groupId, replyToken);
      return true;
    case "query_todo":
      await handleQueryTodo(groupId, replyToken);
      return true;
    case "search":
      await phase2.search(parsed.keywords?.length ? parsed.keywords : text, groupId, replyToken);
      return true;
    case "chat":
      if (parsed.reply) { await replyMessage(replyToken, parsed.reply); return true; }
      return false;
    default:
      return false;
  }
}

// ---------- 主 webhook ----------

exports.lineWebhook = onRequest(async (req, res) => {
  const signature = req.headers["x-line-signature"];
  const hash = crypto
    .createHmac("sha256", LINE_CHANNEL_SECRET)
    .update(req.rawBody)
    .digest("base64");

  if (signature !== hash) {
    res.status(401).send("Invalid signature");
    return;
  }

  const events = req.body.events || [];

  await Promise.all(
    events.map(async (event) => {
      if (event.type === "postback") {
        const groupId = getGroupId(event.source);
        try {
          const actor = await getActor(event.source);
          if (await handlePriceIgnorePostback(event.postback.data, actor, event.replyToken)) return;
          const handled = await phase1.routePostback(event.postback.data, groupId, actor, event.replyToken);
          if (!handled) await phase2.routePostback(event.postback.data, groupId, actor, event.replyToken);
        } catch (err) {
          console.error(err);
          await replyMessage(event.replyToken, "發生錯誤，請稍後再試 🙏");
        }
        return;
      }
      if (event.type === "message" && (event.message.type === "audio" || event.message.type === "image")) {
        // 萬用收件匣：語音 / 照片辨識後先確認再記錄
        try {
          const actor = await getActor(event.source);
          await phase2.handleMedia(
            event.message.type, event.message.id,
            getGroupId(event.source), actor, event.replyToken
          );
        } catch (err) {
          console.error(err);
          await replyMessage(event.replyToken, "發生錯誤，請稍後再試 🙏");
        }
        return;
      }
      if (event.type !== "message" || event.message.type !== "text") return;

      const text = event.message.text.trim();
      const groupId = getGroupId(event.source);
      const replyToken = event.replyToken;

      try {
        if (/^(?:改金額\s*)?\$?[\d,]+(?:\.\d+)?\s*元?$/.test(text) || /^(?:改日期\s*)?\d{4}[-\/]\d{1,2}[-\/]\d{1,2}(?:\s+\d{1,2}:\d{2})?$/.test(text)) {
          const actor = await getActor(event.source);
          if (await phase2.routeEditAmount(text, groupId, actor, replyToken)) {
            // 收件匣修改金額已處理
          } else {
            await handleAiNaturalLanguage(text, groupId, actor, replyToken);
          }
        } else if (false) {
        } else {
        const dateMatch = text.match(/^查\s*(?:(\d{4})\/)?(\d{1,2})\/(\d{1,2})$/);
        if (dateMatch) {
          const year = dateMatch[1] ? parseInt(dateMatch[1], 10) : null;
          const month = parseInt(dateMatch[2], 10);
          const day = parseInt(dateMatch[3], 10);
          await handleQueryByDate(year, month, day, groupId, replyToken);
        } else if (text.startsWith("刪除記帳")) {
          await handleDeleteExpense(text.slice(4).trim(), groupId, replyToken);
        } else if (text.startsWith("改記帳")) {
          const actor = await getActor(event.source);
          await handleEditExpense(text.slice(3).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("記帳")) {
          const actor = await getActor(event.source);
          await handleAddExpense(text.slice(2).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("查帳")) {
          await handleQueryExpense(text.slice(2).trim(), groupId, replyToken);
        } else if (text.startsWith("設定預算")) {
          await handleSetBudget(text.slice(4).trim(), groupId, replyToken);
        } else if (text.startsWith("查預算")) {
          await handleQueryBudget(groupId, replyToken);
        } else if (text.startsWith("查收入")) {
          await handleQueryIncome(groupId, replyToken);
        } else if (text.startsWith("收入")) {
          const actor = await getActor(event.source);
          await handleAddIncome(text.slice(2).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("刪除待辦")) {
          await handleDeleteTodo(text.slice(4).trim(), groupId, replyToken);
        } else if (text.startsWith("改待辦")) {
          const actor = await getActor(event.source);
          await handleEditTodo(text.slice(3).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("查待辦")) {
          await handleQueryTodo(groupId, replyToken);
        } else if (text.startsWith("待辦")) {
          const actor = await getActor(event.source);
          await handleAddTodo(text.slice(2).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("完成")) {
          const actor = await getActor(event.source);
          await handleCompleteTodo(text.slice(2).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("刪除備忘")) {
          await handleDeleteNote(text.slice(4).trim(), groupId, replyToken);
        } else if (text.startsWith("改備忘")) {
          const actor = await getActor(event.source);
          await handleEditNote(text.slice(3).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("查備忘")) {
          await handleQueryNote(groupId, replyToken);
        } else if (text.startsWith("備忘")) {
          const actor = await getActor(event.source);
          await handleAddNote(text.slice(2).trim(), groupId, actor, replyToken);
        } else if (text.startsWith("提醒")) {
          await handleSetReminder(text.slice(2).trim(), groupId, replyToken);
        } else if (text === "盯價忽略清單" || text === "忽略清單") {
          await handlePriceIgnoreList(replyToken);
        } else if (text.startsWith("盯價通知")) {
          await handlePriceAlertToggle(text.slice(4).trim(), groupId, replyToken);
        } else if (text === "盯價" || text === "比價" || text === "盯價檢查") {
          const summary = await runPriceCheck(db, pushMessage, { force: true });
          const snap = await db.collection("priceWatch").where("enabled", "==", true).get();
          const lines = snap.docs.map((d) => {
            const it = d.data();
            const lc = it.lastCheck || {};
            const parts = Object.entries(lc).map(([p, v]) =>
              v.status === "ok" ? `${p} $${Number(v.price).toLocaleString()}`
                : v.status === "blocked" ? `${p} 被擋`
                : v.status === "not_found" ? `${p} 查不到` : `${p} 錯誤`);
            return `🔎 ${it.brand ? it.brand + " " : ""}${it.name}\n　　${parts.join("｜") || "尚未檢查"}`;
          });
          const alertText = summary.alerts.length
            ? `\n\n💸 達標\n${summary.alerts.map((a) => `・${a.name}\n　　${a.platform} ${money(a.price)}${a.suspicious ? "\n　　⚠️ 疑似零件價/標錯，請點連結確認" : ""}\n　　🔗 購買連結\n　　${a.url || "（無連結）"}`).join("\n\n")}`
            : "";
          await replyQuick(replyToken,
            (lines.length ? `💸 盯價檢查完成\n\n${lines.join("\n\n")}` : "💸 盯價\n\n比價清單是空的，先到後台新增監測商品。") + alertText,
            summary.alerts.filter((a) => a.id && a.url).map((a) => ({
              label: "🚫 這個網址不要再傳",
              data: `pwignore:${a.id}`,
              displayText: "🚫 這個網址不要再傳",
            })));
        } else if (await phase2.routeText(text, groupId, await getActor(event.source), replyToken)) {
          // 全域搜尋（搜尋 關鍵字）
        } else if (await phase1Route(text, event, replyToken)) {
          // 已由第一階段功能處理（採買清單 / 今日作戰板 / 晚間清倉）
        } else if (text === "說明" || text === "功能" || text.toLowerCase() === "help") {
          await replyMessages(replyToken, [HELP_TEXT_1, HELP_TEXT_2]);
        } else {
          // 不符合固定指令格式時，交給 AI 自然語言解析
          const actor = await getActor(event.source);
          await handleAiNaturalLanguage(text, groupId, actor, replyToken);
        }
        }
      } catch (err) {
        console.error(err);
        await replyMessage(replyToken, "發生錯誤，請稍後再試 🙏");
      }
    })
  );

  res.status(200).send("OK");
});
