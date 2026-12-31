// functions/phase2.js
// 第二階段：萬用收件匣（語音/照片辨識 + 確認按鈕）/ 全域搜尋問答
// 相依注入，方便單元測試；不 require 任何套件。
// deps = { db, admin, replyQuick, replyMessage, taipeiNow, formatDate,
//          yearMonthOf, categories, geminiParseMedia, downloadLineContent }
// downloadLineContent(messageId) -> { mimeType, base64, size } | null
// geminiParseMedia(mimeType, base64, messageType) -> 解析 JSON | { error }

const { isUpcomingTodo, isUpcomingNote, isUpcomingShopping, isUpcomingAppt, money } = require("./upcoming");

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
    note: "📌 備忘", shopping: "🛒 採買清單", appointment: "🏥 回診",
  };

  // ---------- 回診 ----------
  const cleanField = (v) => String(v || "").replace(/[A-Z][12]\d{8}/g, "").trim().slice(0, 60);
  function apptFrom(parsed) {
    const a = parsed.appointment || parsed;
    return {
      patient: cleanField(a.patient), hospital: cleanField(a.hospital),
      department: cleanField(a.department), doctor: cleanField(a.doctor),
      date: String(a.date || "").trim(), time: String(a.time || "").trim(),
      note: cleanField(a.note),
    };
  }
  // 一張照片可能有多位醫生/多個時段：appointments 陣列優先，舊單筆 appointment 相容
  function apptsFrom(parsed) {
    const raw = Array.isArray(parsed.appointments) && parsed.appointments.length
      ? parsed.appointments : [parsed.appointment || parsed];
    const list = raw.map((a) => apptFrom({ appointment: a || {} }))
      .filter((a) => a.date || a.doctor || a.department || a.hospital || a.patient);
    return list.length ? list : [apptFrom(parsed)];
  }
  const apptsOfPending = (p) =>
    Array.isArray(p.appointments) && p.appointments.length ? p.appointments : [p.appointment || {}];
  function apptDateMs(date, time) {
    const m = String(date || "").match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (!m) return null;
    const t = String(time || "").match(/(\d{1,2}):(\d{2})/);
    const d = new Date(+m[1], +m[2] - 1, +m[3], t ? +t[1] : 23, t ? +t[2] : 59);
    return isNaN(d) ? null : d.getTime();
  }
  function apptWarn(a) {
    const ms = apptDateMs(a.date, a.time);
    if (!ms) return "⚠️ 日期辨識不清，請按「✏️ 修改日期」打字補上（例：2027/1/5 09:30），我不會亂猜。";
    if (ms < Date.now() - 12 * 3600 * 1000) return "⚠️ 這個日期已經過了，可能辨識錯誤，請確認或按「✏️ 修改日期」修正。";
    return "";
  }
  function describeAppt(a) {
    const lines = ["🏥 回診記錄"];
    if (a.patient) lines.push(`就診者：${a.patient}`);
    if (a.hospital || a.department) lines.push(`醫院/科別：${[a.hospital, a.department].filter(Boolean).join(" ")}`);
    if (a.doctor) lines.push(`醫生：${a.doctor}`);
    lines.push(`日期：${a.date || "（辨識不清）"}${a.time ? " " + a.time : ""}`);
    if (a.note) lines.push(`備註：${a.note}`);
    const w = apptWarn(a);
    if (w) lines.push("", w);
    return lines.join("\n");
  }
  function describeAppts(list) {
    if (list.length === 1) return describeAppt(list[0]);
    return `🏥 回診記錄（共 ${list.length} 筆）\n\n` + list.map((a, i) =>
      `【第 ${i + 1} 筆】\n${describeAppt(a).split("\n").slice(1).join("\n")}`).join("\n\n");
  }
  async function replyApptConfirm(replyToken, id, list) {
    const appts = Array.isArray(list) ? list : [list];
    const multi = appts.length > 1;
    const buttons = [btn(multi ? "✅ 全部確認記錄" : "✅ 確認記錄", `p2:confirm:${id}`)];
    appts.slice(0, 10).forEach((a, i) => {
      buttons.push(btn(multi ? `✏️ 改第${i + 1}筆日期` : "✏️ 修改日期", `p2:editdate:${id}:${i}`));
    });
    buttons.push(btn("❌ 取消", `p2:cancel:${id}`));
    await replyQuick(replyToken,
      `📥 我辨識到${multi ? ` ${appts.length} 筆` : ""}回診資訊，對嗎？\n\n${describeAppts(appts)}\n\n確認後我才會記錄，之後打「回診」隨時可查。`,
      buttons);
  }
  async function listAppointments(groupId, replyToken) {
    const docs = await fetchDocs("appointments", groupId);
    const now = Date.now() - 12 * 3600 * 1000;
    const upcoming = docs
      .map((d) => ({ ...d, ms: apptDateMs(d.data.date, d.data.time) || 0 }))
      .filter((d) => d.ms >= now)
      .sort((a, b) => a.ms - b.ms);
    if (!upcoming.length) {
      await replyMessage(replyToken, "🏥 回診查詢\n\n目前沒有記錄到未來的回診。\n把回診單照片傳到群組，我辨識後幫你記，之後打「回診」就能查。");
      return true;
    }
    const fmt = (d) => `📅 ${d.data.date}${d.data.time ? " " + d.data.time : ""}\n　　${[d.data.patient, d.data.hospital, d.data.department, d.data.doctor].filter(Boolean).join(" ")}${d.data.note ? `\n　　備註：${d.data.note}` : ""}\n　　${creatorLabel(d.data)}`;
    let text = `🏥 下一次回診\n\n${fmt(upcoming[0])}`;
    if (upcoming.length > 1) text += `\n\n近期回診（共 ${upcoming.length} 次）\n\n` + upcoming.slice(0, 8).map((d) => fmt(d)).join("\n\n");
    await replyMessage(replyToken, text);
    return true;
  }

  function describe(p) {
    const lines = [`${INTENT_LABEL[p.intent] || p.intent}`];
    if (p.intent === "expense") lines.push(`${p.category} - ${p.item}`, `金額：${money(p.amount)}`, `🏷️ 分帳：${p.tag || "家用"}`);
    else if (p.intent === "income") lines.push(`${p.item}`, `金額：${money(p.amount)}`, `🏷️ 分帳：${p.tag || "家用"}`);
    else if (p.intent === "shopping") lines.push(`「${p.item}」`);
    else if (p.intent === "appointment") return describeAppts(apptsOfPending(p));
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
    if (intent === "unsure" && messageType === "image") {
      const appts = apptsFrom(parsed);
      const pending = {
        groupId, sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
        intent: "unsure", appointment: appts[0], appointments: appts,
        category: categories.includes(parsed.category) ? parsed.category : "其他",
        tag: (tags || []).includes(parsed.tag) ? parsed.tag : "家用",
        item: String(parsed.item || "").trim(), amount: Math.round(Number(parsed.amount) || 0),
        content: String(parsed.content || "").trim(), transcript: "",
        source: messageType, status: "pending", createdAtMs: Date.now(),
        timestamp: FV().serverTimestamp(),
      };
      const ref = await db.collection("pendingInbox").add(pending);
      await replyQuick(replyToken,
        `🤔 這張照片我分不出是回診單還是收據，你告訴我是哪一種？\n\n🏥 若是回診（${appts.length} 筆）：${appts.map((a) => [a.date, a.department, a.doctor].filter(Boolean).join(" ")).join("；")}\n💰 若是收據：${pending.item || "項目不明"} ${money(pending.amount)}`,
        [btn("🏥 是回診單", `p2:asappt:${ref.id}`), btn("💰 是收據", `p2:asreceipt:${ref.id}`), btn("❌ 取消", `p2:cancel:${ref.id}`)]);
      return true;
    }
    if (intent === "appointment") {
      const appts = apptsFrom(parsed);
      const pending = {
        groupId, sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
        intent: "appointment", appointment: appts[0], appointments: appts, category: "其他", tag: "家用",
        item: "", amount: 0, content: "", transcript: "",
        source: messageType, status: "pending", createdAtMs: Date.now(),
        timestamp: FV().serverTimestamp(),
      };
      const ref = await db.collection("pendingInbox").add(pending);
      await replyApptConfirm(replyToken, ref.id, appts);
      return true;
    }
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
        return `已記帳 ✅\n${p.category} - ${p.item}\n金額：${money(p.amount)}\n🏷️ 分帳：${p.tag || "家用"}\n日期：${formatDate(now)}\n👤 ${creator.name}`;
      case "income":
        await db.collection("incomes").add({
          ...base, item: p.item, amount: p.amount,
          tag: p.tag || "家用", yearMonth: yearMonthOf(now),
        });
        return `已記錄收入 ✅\n${p.item}\n金額：${money(p.amount)}\n🏷️ 分帳：${p.tag || "家用"}\n日期：${formatDate(now)}\n👤 ${creator.name}`;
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
      case "appointment": {
        const list = apptsOfPending(p);
        const valid = list.filter((a) => apptDateMs(a.date, a.time));
        if (!valid.length) return "日期還沒確認好，先不記錄 🙏\n請重新傳照片，或按修改日期打字補上。";
        for (const a of valid) await db.collection("appointments").add({ ...base, ...a });
        const skipped = list.length - valid.length;
        return `已記錄回診 ✅（共 ${valid.length} 筆）\n\n${describeAppts(valid).split("\n").slice(1).join("\n")}${skipped ? `\n\n⚠️ 有 ${skipped} 筆日期不清、未記錄，請重傳或打字補上。` : ""}\n👤 ${creator.name}\n之後打「回診」隨時可查`;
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
    if (action === "asappt" || action === "asreceipt") {
      const next = action === "asappt" ? "appointment" : "expense";
      await snap.ref.update({ intent: next });
      if (next === "appointment") await replyApptConfirm(replyToken, id, apptsOfPending(p));
      else await replyQuick(replyToken,
        `📥 我這樣理解，對嗎？\n\n${describe({ ...p, intent: "expense" })}\n\n確認後我才會記錄。`,
        [btn("✅ 確認無誤", `p2:confirm:${id}`), btn("✏️ 修改內容", `p2:edit:${id}`), btn("❌ 取消", `p2:cancel:${id}`)]);
      return true;
    }
    if (action === "editdate") {
      const list = apptsOfPending(p);
      const idx = Math.min(Math.max(parseInt(parts[3] || "0", 10) || 0, 0), list.length - 1);
      await snap.ref.update({ status: "editing", editKind: "date", editIndex: idx, editAtMs: Date.now() });
      await replyQuick(replyToken,
        `✏️ 修改回診日期${list.length > 1 ? `（第 ${idx + 1} 筆）` : ""}\n\n${describeAppt(list[idx])}\n\n請直接回覆正確日期時間，例如：2027/1/5 09:30\n（30 分鐘內有效，改完我會再讓你確認一次）`,
        [btn("❌ 取消這筆", `p2:cancel:${id}`)]);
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
        await replyMessage(replyToken, p.editKind === "date" ? "先回覆正確日期時間（例：2027/1/5 09:30），我改好再讓你確認 ✏️" : "先回覆正確金額數字，我改好再讓你確認 ✏️");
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
    const dm = String(text).trim().match(/^(?:改日期\s*)?(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$/);
    if (dm) {
      const docs = await fetchDocs("pendingInbox", groupId);
      const editing = docs.filter((d) => d.data.status === "editing" && d.data.editKind === "date")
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
      const list = apptsOfPending(p).map((a) => ({ ...a }));
      const idx = Math.min(Math.max(p.editIndex || 0, 0), list.length - 1);
      list[idx] = { ...list[idx],
        date: `${dm[1]}-${String(dm[2]).padStart(2, "0")}-${String(dm[3]).padStart(2, "0")}`,
        time: dm[4] ? `${String(dm[4]).padStart(2, "0")}:${dm[5]}` : (list[idx].time || "") };
      await target.ref.update({ appointment: list[0], appointments: list, status: "pending", editKind: null, editIndex: null });
      await replyApptConfirm(replyToken, target.id, list);
      return true;
    }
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
    { col: "appointments", label: "回診", fields: ["patient", "hospital", "department", "doctor", "note", "date"] },
  ];

  function lineFor(src, d) {
    const date = d.data.timestamp?.toDate
      ? formatDate(d.data.timestamp.toDate())
      : "";
    const x = d.data;
    switch (src.col) {
      case "expenses":
        return `💰 記帳 ${date}\n　　${x.category} ${x.item}　${money(x.amount)}${x.tag && x.tag !== "家用" ? `　🏷️${x.tag}` : ""}`;
      case "incomes":
        return `💵 收入 ${date}\n　　${x.item}　${money(x.amount)}`;
      case "todos": {
        const due = x.dueMonth ? `（${x.dueMonth}/${x.dueDay} 到期）` : "";
        return `📌 待辦${due}\n　　${x.content}`;
      }
      case "notes":
        return `📝 備忘 ${date}\n　　${x.content}`;
      case "shopping":
        return `🛒 採買（還沒買）\n　　${x.item}`;
      case "appointments":
        return `🏥 回診 ${x.date || ""}${x.time ? " " + x.time : ""}\n　　${[x.patient, x.hospital, x.department, x.doctor].filter(Boolean).join(" ")}`;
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
        // 只提醒未發生：待辦/備忘/採買/回診只給即將到來或未完成的；
        // 記帳/收入是查過去消費，不受此限。已過事件到後台搜尋查。
        if (src.col === "todos" && !isUpcomingTodo(d.data, now)) continue;
        if (src.col === "notes" && !isUpcomingNote(d.data, now)) continue;
        if (src.col === "shopping" && !isUpcomingShopping(d.data, now)) continue;
        if (src.col === "appointments" && !isUpcomingAppt(d.data, now)) continue;
        const hay = (src.fields.map((f) => String(d.data[f] || "")).join(" ") + (src.col === "appointments" ? " 回診 預約 看診" : "")).toLowerCase();
        const score = kws.filter((k) => hay.includes(k)).length;
        if (score === 0) continue;
        // 未來到期的待辦優先（回答「下次回診哪天」這類問題）
        let boost = 0;
        if (src.col === "appointments") {
          const ms = apptDateMs(d.data.date, d.data.time);
          if (ms && ms >= Date.now() - 12 * 3600 * 1000) boost = 1;
        }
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
        `🔍 查詢「${kws.join("、")}」\n\n找不到即將到來或未完成的相關紀錄 🤔\n已過的事件可以到後台搜尋框查詢，或換個關鍵字試試。`
      );
      return true;
    }

    hits.sort((a, b) => b.boost - a.boost || b.score - a.score || b.ms - a.ms);
    const shown = hits.slice(0, 8);
    let text = `🔍 查詢「${kws.join("、")}」（${hits.length} 筆）\n\n`;
    text += shown.map((h) => `${lineFor(h.src, h.d)}\n　　${creatorLabel(h.d.data)}`).join("\n\n");
    if (hits.length > shown.length) text += `\n…還有 ${hits.length - shown.length} 筆，關鍵字再精確一點可以縮小範圍`;
    await replyMessage(replyToken, text);
    return true;
  }

  async function routeText(text, groupId, actor, replyToken) {
    actor = normActor(actor);
    if (/^(?:回診|查回診|下次回診|回診時間|預約)$/.test(text.trim())) {
      return listAppointments(groupId, replyToken);
    }
    const m = text.trim().match(/^(?:搜尋|查找|找)\s+(.+)$/);
    if (!m) return false;
    return search(m[1], groupId, replyToken);
  }

  return { handleMedia, routePostback, routeText, routeEditAmount, search, listAppointments };
};
