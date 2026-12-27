// functions/phase2.js
// 第二階段：萬用收件匣（語音/照片辨識 + 確認按鈕）/ 全域搜尋問答
// 相依注入，方便單元測試；不 require 任何套件。
// deps = { db, admin, replyQuick, replyMessage, taipeiNow, formatDate,
//          yearMonthOf, categories, geminiParseMedia, downloadLineContent }
// downloadLineContent(messageId) -> { mimeType, base64, size } | null
// geminiParseMedia(mimeType, base64, messageType) -> 解析 JSON | { error }

module.exports = function createPhase2(deps) {
  const {
    db, admin, replyQuick, replyMessage, taipeiNow, formatDate,
    yearMonthOf, categories, tags, geminiParseMedia, downloadLineContent,
  } = deps;
  const friendlyGeminiError = deps.friendlyGeminiError || ((error) =>
    `現在辨識服務忙碌，我已經自動重試過了，還是沒成功 🥺（${error || "unknown"}）\n請稍後再傳一次，或直接打字，例如「午餐 150」「明天買尿布」。`);
  const FV = () => admin.firestore.FieldValue;
  const normActor = (a) =>
    typeof a === "string" ? { id: "", name: a } : a && a.name ? a : { id: "", name: "未標記" };
  const creatorLabel = (d) => `👤 ${d?.createdByName || d?.sender || "未標記"}`;
  const PENDING_MS = 30 * 60 * 1000;
  const MAX_BYTES = 15 * 1024 * 1024;

  const btn = (label, data) => ({
    label: label.length > 20 ? label.slice(0, 19) + "…" : label,
    data,
    displayText: label.length > 20 ? label.slice(0, 20) : label,
  });

  async function fetchDocs(col, groupId) {
    const snap = await db.collection(col).where("groupId", "==", groupId).get();
    return snap.docs.map((d) => ({ id: d.id, data: d.data(), ref: d.ref }));
  }
  const millis = (d) => d.data.timestamp?.toMillis?.() || 0;

  const INTENT_LABEL = {
    expense: "💰 記帳", income: "💵 收入", todo: "📝 待辦",
    note: "📌 備忘", shopping: "🛒 採買清單",
  };

  function describe(p) {
    const lines = [`${INTENT_LABEL[p.intent] || p.intent}`];
    if (p.intent === "expense") lines.push(`${p.category} - ${p.item}`, `金額：$${p.amount}`, `🏷️ 分帳：${p.tag || "家用"}`);
    else if (p.intent === "income") lines.push(`${p.item}`, `金額：$${p.amount}`, `🏷️ 分帳：${p.tag || "家用"}`);
    else if (p.intent === "shopping") lines.push(`「${p.item}」`);
    else lines.push(`「${p.content}」`);
    if (p.transcript) lines.push(`\n🎧 辨識內容：${String(p.transcript).slice(0, 200)}`);
    return lines.join("\n");
  }

  // ---------- 萬用收件匣：語音 / 照片 ----------

  async function handleMedia(messageType, messageId, groupId, actor, replyToken) {
    actor = normActor(actor);
    const kind = messageType === "audio" ? "語音" : "照片";
    let content = null;
    try {
      content = await downloadLineContent(messageId);
    } catch (e) {
      console.error("downloadLineContent error", e);
    }
    if (!content || !content.base64) {
      await replyMessage(replyToken, `${kind}下載失敗，請再傳一次，或改用打字告訴我 🙏`);
      return true;
    }
    if (content.size && content.size > MAX_BYTES) {
      await replyMessage(replyToken, `這${messageType === "audio" ? "段語音" : "張照片"}太大了，我處理不了 🙏\n請傳短一點的語音，或改用打字。`);
      return true;
    }

    let parsed = null;
    try {
      parsed = await geminiParseMedia(content.mimeType, content.base64, messageType);
    } catch (e) {
      console.error("geminiParseMedia error", e);
    }
    if (!parsed || parsed.error) {
      await replyMessage(replyToken, friendlyGeminiError(parsed?.error));
      return true;
    }

    const intent = parsed.intent;
    if (intent === "chat" || !INTENT_LABEL[intent]) {
      await replyMessage(
        replyToken,
        parsed.reply || `我收到${kind}了，但看不出要記什麼 🤔\n可以打字告訴我，例如「記帳 餐飲 午餐 150」。`
      );
      return true;
    }

    const amount = Math.round(Number(parsed.amount) || 0);
    const item = String(parsed.item || "").trim();
    const text = String(parsed.content || "").trim();
    if ((intent === "expense" || intent === "income") && (!item || amount <= 0)) {
      await replyMessage(
        replyToken,
        `我辨識不到${!item ? "項目" : "金額"}，怕記錯先不入帳 🙏\n${parsed.transcript ? `辨識內容：${String(parsed.transcript).slice(0, 200)}\n` : ""}請再傳一次，或打字補上，例如「${item || "午餐"} 150」。`
      );
      return true;
    }
    if ((intent === "todo" || intent === "note") && !text && !item) {
      await replyMessage(replyToken, `我辨識不到內容，請再傳一次或改用打字 🙏`);
      return true;
    }
    if (intent === "shopping" && !item && !text) {
      await replyMessage(replyToken, `我辨識不到要買什麼，請再傳一次或打字「採買 尿布」🙏`);
      return true;
    }

    const pending = {
      groupId,
      sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
      intent,
      category: categories.includes(parsed.category) ? parsed.category : "其他",
      tag: (tags || []).includes(parsed.tag) ? parsed.tag : "家用",
      item: item || text,
      amount,
      content: text || item,
      transcript: String(parsed.transcript || "").slice(0, 500),
      source: messageType,
      status: "pending",
      createdAtMs: Date.now(),
      timestamp: FV().serverTimestamp(),
    };
    const ref = await db.collection("pendingInbox").add(pending);
    await replyQuick(
      replyToken,
      `📥 我這樣理解，對嗎？\n\n${describe(pending)}\n\n確認後我才會記錄，怕記錯先跟你核對一次。`,
      [
        btn("✅ 確認無誤", `p2:confirm:${ref.id}`),
        btn("✏️ 修改內容", `p2:edit:${ref.id}`),
        btn("❌ 取消", `p2:cancel:${ref.id}`),
      ]
    );
    return true;
  }

  async function executePending(p, groupId, actor) {
    actor = normActor(actor);
    const now = taipeiNow();
    // 新增者以傳語音/照片的人為準（pending 已記錄），確認的人不同也不改
    const creator = {
      id: p.createdById || actor.id || "",
      name: p.createdByName || p.sender || actor.name,
    };
    const base = { groupId, sender: creator.name, createdById: creator.id, createdByName: creator.name, timestamp: FV().serverTimestamp() };
    switch (p.intent) {
      case "expense":
        await db.collection("expenses").add({
          ...base, category: p.category, item: p.item, amount: p.amount,
          tag: p.tag || "家用", yearMonth: yearMonthOf(now),
        });
        return `已記帳 ✅\n${p.category} - ${p.item}\n金額：$${p.amount}\n🏷️ 分帳：${p.tag || "家用"}\n日期：${formatDate(now)}\n👤 ${creator.name}`;
      case "income":
        await db.collection("incomes").add({
          ...base, item: p.item, amount: p.amount,
          tag: p.tag || "家用", yearMonth: yearMonthOf(now),
        });
        return `已記錄收入 ✅\n${p.item}\n金額：$${p.amount}\n🏷️ 分帳：${p.tag || "家用"}\n日期：${formatDate(now)}\n👤 ${creator.name}`;
      case "todo": {
        let dueMonth = null, dueDay = null;
        const m = String(p.content).match(/(\d{1,2})[\/月](\d{1,2})日?/);
        if (m) {
          const mm = parseInt(m[1], 10), dd = parseInt(m[2], 10);
          if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) { dueMonth = mm; dueDay = dd; }
        }
        await db.collection("todos").add({
          ...base, content: p.content, done: false,
          dueMonth, dueDay, remindedDate: null,
        });
        return `已加入待辦 ✅\n「${p.content}」${dueMonth ? `\n提醒日期：${dueMonth}/${dueDay}` : ""}\n👤 ${creator.name}`;
      }
      case "note":
        await db.collection("notes").add({ ...base, content: p.content });
        return `已記錄備忘 ✅\n「${p.content}」\n日期：${formatDate(now)}\n👤 ${creator.name}`;
      case "shopping": {
        const docs = await fetchDocs("shopping", groupId);
        const same = docs.filter(
          (d) => (d.data.item || "").trim().toLowerCase() === p.item.trim().toLowerCase()
        );
        if (same.some((d) => !d.data.done)) return `「${p.item}」已經在採買清單裡囉 🛒`;
        const bought = same.find((d) => d.data.done);
        if (bought) {
          await bought.ref.update({ done: false, sender: creator.name, createdById: creator.id, createdByName: creator.name, timestamp: FV().serverTimestamp() });
        } else {
          await db.collection("shopping").add({
            ...base, item: p.item, done: false, buyCount: 0,
          });
        }
        return `已加入採買 ✅「${p.item}」👤 ${creator.name}\n傳「採買清單」可以查看`;
      }
      default:
        return "這個項目我沒辦法記錄 🙏";
    }
  }

  async function routePostback(data, groupId, actor, replyToken) {
    actor = normActor(actor);
    if (!data || !data.startsWith("p2:")) return false;
    const parts = data.split(":");
    const action = parts[1];
    const id = parts[2];
    if (!id) return false;

    const snap = await db.collection("pendingInbox").doc(id).get();
    if (!snap.exists) {
      await replyMessage(replyToken, "這一項已經不存在了，請重新傳送一次 🙏");
      return true;
    }
    const p = snap.data();
    if (p.groupId !== groupId) {
      await replyMessage(replyToken, "沒有權限操作這一項");
      return true;
    }
    if (p.status !== "pending" && p.status !== "editing") {
      await replyMessage(replyToken, "這一項已經處理過了，不會重複記錄 ✅");
      return true;
    }
    if (Date.now() - (p.createdAtMs || 0) > PENDING_MS) {
      await snap.ref.update({ status: "expired" });
      await replyMessage(replyToken, "這一項放太久過期了（超過 30 分鐘），請重新傳送一次 🙏");
      return true;
    }

    if (action === "cancel") {
      await snap.ref.update({ status: "cancelled" });
      await replyMessage(replyToken, "已取消這筆操作，沒有記錄任何東西 👌");
      return true;
    }
    if (action === "edit") {
      if (p.intent === "expense" || p.intent === "income") {
        await snap.ref.update({ status: "editing", editAtMs: Date.now() });
        await replyQuick(
          replyToken,
          `✏️ 修改金額\n${describe(p)}\n\n請直接回覆正確金額數字就好，例如：280\n（30 分鐘內有效，改完我會再讓你確認一次）`,
          [btn("❌ 取消這筆", `p2:cancel:${id}`)]
        );
        return true;
      }
      await snap.ref.update({ status: "cancelled" });
      await replyMessage(
        replyToken,
        "好，這筆先取消 ✏️\n請重新傳正確的語音/照片，或直接打字告訴我，例如「晚餐 280」「明天買尿布」。"
      );
      return true;
    }
    if (action === "confirm") {
      if (p.status === "editing") {
        await replyMessage(replyToken, "先回覆正確金額數字，我改好再讓你確認 ✏️");
        return true;
      }
      // 先標記完成再寫入，避免連點兩次重複入帳
      await snap.ref.update({ status: "done" });
      const text = await executePending(p, groupId, actor);
      await replyMessage(replyToken, text);
      return true;
    }
    return false;
  }

  // ---------- 修改金額：點 ✏️ 後回覆數字 ----------

  async function routeEditAmount(text, groupId, actor, replyToken) {
    actor = normActor(actor);
    const m = String(text).trim().match(/^(?:改金額\s*)?\$?([\d,]+(?:\.\d+)?)\s*元?$/);
    if (!m) return false;
    const amount = Math.round(parseFloat(m[1].replace(/,/g, "")));
    if (!amount || amount <= 0) return false;

    const docs = await fetchDocs("pendingInbox", groupId);
    const editing = docs
      .filter((d) => d.data.status === "editing")
      .sort((a, b) => (b.data.editAtMs || 0) - (a.data.editAtMs || 0));
    const mine = editing.filter((d) => ((actor.id && d.data.createdById === actor.id) || d.data.sender === actor.name));
    const target = mine[0] || editing[0];
    if (!target) return false;

    const p = target.data;
    if (Date.now() - (p.createdAtMs || 0) > PENDING_MS) {
      await target.ref.update({ status: "expired" });
      await replyMessage(replyToken, "這一項放太久過期了（超過 30 分鐘），請重新傳送一次 🙏");
      return true;
    }
    await target.ref.update({ amount, status: "pending" });
    const updated = { ...p, amount };
    await replyQuick(
      replyToken,
      `✏️ 金額改好了，這樣對嗎？\n\n${describe(updated)}\n\n確認後我才會記錄。`,
      [
        btn("✅ 確認無誤", `p2:confirm:${target.id}`),
        btn("✏️ 再改金額", `p2:edit:${target.id}`),
        btn("❌ 取消", `p2:cancel:${target.id}`),
      ]
    );
    return true;
  }

  // ---------- 全域搜尋問答 ----------

  const SEARCH_SOURCES = [
    { col: "expenses", label: "記帳", fields: ["item", "category", "tag"] },
    { col: "incomes", label: "收入", fields: ["item"] },
    { col: "todos", label: "待辦", fields: ["content"] },
    { col: "notes", label: "備忘", fields: ["content"] },
    { col: "shopping", label: "採買", fields: ["item"] },
  ];

  function lineFor(src, d) {
    const date = d.data.timestamp?.toDate
      ? formatDate(d.data.timestamp.toDate())
      : "";
    const x = d.data;
    switch (src.col) {
      case "expenses":
        return `・[${src.label} ${date}] ${x.category} ${x.item} $${x.amount}${x.tag && x.tag !== "家用" ? ` 🏷️${x.tag}` : ""}`;
      case "incomes":
        return `・[${src.label} ${date}] ${x.item} $${x.amount}`;
      case "todos": {
        const due = x.dueMonth ? `（${x.dueMonth}/${x.dueDay} 到期）` : "";
        return `・[${src.label} ${date}] ${x.done ? "✅" : "⬜"} ${x.content}${due}`;
      }
      case "notes":
        return `・[${src.label} ${date}] ${x.content}`;
      case "shopping":
        return `・[${src.label} ${date}] ${x.item}${x.done ? "（已買）" : "（還沒買）"}`;
      default:
        return `・[${src.label} ${date}]`;
    }
  }

  async function search(keywords, groupId, replyToken) {
    const kws = (Array.isArray(keywords) ? keywords : String(keywords || "").split(/\s+/))
      .map((k) => String(k).trim().toLowerCase())
      .filter((k) => k.length >= 1);
    if (kws.length === 0) {
      await replyMessage(replyToken, "要找什麼呢？例如傳「搜尋 尿布」，或直接問「上次尿布買多少」");
      return true;
    }

    const now = taipeiNow();
    const hits = [];
    for (const src of SEARCH_SOURCES) {
      const docs = await fetchDocs(src.col, groupId);
      for (const d of docs) {
        const hay = src.fields.map((f) => String(d.data[f] || "")).join(" ").toLowerCase();
        const score = kws.filter((k) => hay.includes(k)).length;
        if (score === 0) continue;
        // 未來到期的待辦優先（回答「下次回診哪天」這類問題）
        let boost = 0;
        if (src.col === "todos" && !d.data.done && d.data.dueMonth) {
          const due = new Date(now.getFullYear(), d.data.dueMonth - 1, d.data.dueDay);
          if (due >= new Date(now.getFullYear(), now.getMonth(), now.getDate())) boost = 1;
        }
        hits.push({ src, d, score, boost, ms: millis(d) });
      }
    }

    if (hits.length === 0) {
      await replyMessage(
        replyToken,
        `咦？我翻遍了記帳、待辦、備忘和採買清單，找不到關於「${kws.join("、")}」的紀錄 🤔\n換個關鍵字試試，或直接告訴我新的內容我幫你記。`
      );
      return true;
    }

    hits.sort((a, b) => b.boost - a.boost || b.score - a.score || b.ms - a.ms);
    const shown = hits.slice(0, 8);
    let text = `🔍 幫你查到 ${hits.length} 筆關於「${kws.join("、")}」的紀錄：\n`;
    text += shown.map((h) => `${lineFor(h.src, h.d)}（${creatorLabel(h.d.data)}）`).join("\n");
    if (hits.length > shown.length) text += `\n…還有 ${hits.length - shown.length} 筆，關鍵字再精確一點可以縮小範圍`;
    await replyMessage(replyToken, text);
    return true;
  }

  async function routeText(text, groupId, actor, replyToken) {
    actor = normActor(actor);
    const m = text.trim().match(/^(?:搜尋|查找|找)\s+(.+)$/);
    if (!m) return false;
    return search(m[1], groupId, replyToken);
  }

  return { handleMedia, routePostback, routeText, routeEditAmount, search };
};
