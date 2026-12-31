// functions/phase1.js
// 第一階段：家庭採買清單 / 今日作戰板 / 晚間2分鐘清倉
// 相依注入，方便單元測試；不 require 任何套件。
// deps = { db, admin, replyQuick, taipeiNow, formatDate, yearMonthOf }
// replyQuick(replyToken, text, buttons)，buttons = [{label, data, displayText}]
// data 以 "text:" 開頭表示送出文字指令，其餘為 postback data。

const { isUpcomingTodo, isUpcomingNote, isUpcomingShopping, money, joinBlocks } = require("./upcoming");

module.exports = function createPhase1(deps) {
  const { db, admin, replyQuick, taipeiNow, formatDate, yearMonthOf } = deps;
  const FV = () => admin.firestore.FieldValue;
  const normActor = (a) =>
    typeof a === "string" ? { id: "", name: a } : a && a.name ? a : { id: "", name: "未標記" };
  const creatorLabel = (d) => `👤 ${d?.createdByName || d?.sender || "未標記"}`;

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
  const byOldest = (a, b) => millis(a) - millis(b);
  const byNewest = (a, b) => millis(b) - millis(a);

  function taipeiYMD(date) {
    const t = new Date(date.toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
    return `${t.getFullYear()}-${t.getMonth() + 1}-${t.getDate()}`;
  }
  function tomorrow() {
    const t = taipeiNow();
    t.setDate(t.getDate() + 1);
    return t;
  }

  async function todayExpenseTotal(groupId) {
    const docs = await fetchDocs("expenses", groupId);
    const today = taipeiYMD(taipeiNow());
    return docs
      .filter((d) => d.data.timestamp?.toDate && taipeiYMD(d.data.timestamp.toDate()) === today)
      .reduce((s, d) => s + (Number(d.data.amount) || 0), 0);
  }

  async function undoneTodos(groupId) {
    const docs = await fetchDocs("todos", groupId);
    const now = taipeiNow();
    return docs.filter((d) => isUpcomingTodo(d.data, now)).sort(byOldest);
  }

  function tomorrowDueText(todos) {
    const t = tomorrow();
    const due = todos.filter(
      (d) => d.data.dueMonth === t.getMonth() + 1 && d.data.dueDay === t.getDate()
    );
    if (due.length === 0) return "明天重點：目前沒有明天到期的待辦 🎉";
    return "明天重點：\n" + due.map((d) => `・${d.data.content}`).join("\n");
  }

  // ---------- 採買清單 ----------

  async function showShopping(groupId, replyToken, prefix) {
    const docs = await fetchDocs("shopping", groupId);
    const pending = docs.filter((d) => isUpcomingShopping(d.data, taipeiNow())).sort(byOldest);
    let text = prefix ? prefix + "\n\n" : "";
    if (pending.length === 0) {
      text += "🛒 採買清單\n\n清單是空的，補給都備齊囉 🎉\n要加東西傳「採買 尿布」就好";
    } else {
      text += `🛒 採買清單（還要買 ${pending.length} 項）\n\n`;
      text += pending.map((d, i) => `${i + 1}. ${d.data.item}\n　　${creatorLabel(d.data)}`).join("\n\n");
      text += "\n\n買到哪項就點哪項 👇";
    }
    const buttons = pending
      .slice(0, 12)
      .map((d) => btn(`✅ ${d.data.item}`, `p1:shop:bought:${d.id}`));
    buttons.push(btn("🔁 常買再加入", "p1:shop:frequent"));
    await replyQuick(replyToken, text, buttons.slice(0, 13));
  }

  async function addShopping(item, groupId, actor, replyToken) {
    actor = normActor(actor);
    item = item.trim();
    if (!item) {
      await replyQuick(replyToken, "格式：採買 物品\n例如：採買 尿布", []);
      return;
    }
    const docs = await fetchDocs("shopping", groupId);
    const same = docs.filter(
      (d) => (d.data.item || "").trim().toLowerCase() === item.toLowerCase()
    );
    if (same.some((d) => !d.data.done)) {
      await showShopping(groupId, replyToken, `「${item}」已經在清單裡囉，不用重複加`);
      return;
    }
    const bought = same.find((d) => d.data.done);
    if (bought) {
      await bought.ref.update({
        done: false,
        sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
        timestamp: FV().serverTimestamp(),
      });
    } else {
      await db.collection("shopping").add({
        groupId,
        item,
        done: false,
        buyCount: 0,
        sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
        timestamp: FV().serverTimestamp(),
      });
    }
    await showShopping(groupId, replyToken, `已加入採買 ✅「${item}」👤 ${actor.name}`);
  }

  async function markBoughtByKeyword(keyword, groupId, actor, replyToken) {
    actor = normActor(actor);
    const docs = await fetchDocs("shopping", groupId);
    const target = docs
      .filter((d) => !d.data.done && (d.data.item || "").includes(keyword))
      .sort(byOldest)[0];
    if (!target) {
      await showShopping(groupId, replyToken, `清單裡找不到「${keyword}」`);
      return;
    }
    await target.ref.update({
      done: true,
      boughtBy: actor.name, completedById: actor.id || "", completedByName: actor.name,
      boughtAt: FV().serverTimestamp(),
      buyCount: FV().increment(1),
    });
    await showShopping(groupId, replyToken, `買好了 ✅「${target.data.item}」👤 ${actor.name} 買的`);
  }

  async function showFrequent(groupId, replyToken) {
    const docs = await fetchDocs("shopping", groupId);
    const freq = docs
      .filter((d) => d.data.done && (d.data.buyCount || 0) > 0)
      .sort((a, b) => (b.data.buyCount || 0) - (a.data.buyCount || 0))
      .slice(0, 12);
    if (freq.length === 0) {
      await replyQuick(
        replyToken,
        "還沒有常買紀錄\n買過的東西之後會出現在這裡，點一下就能再加入",
        [btn("🛒 看採買清單", "text:採買清單")]
      );
      return;
    }
    const text =
      "🔁 常買清單（點一下再加入）\n\n" +
      freq.map((d, i) => `${i + 1}. ${d.data.item}\n　　買過 ${d.data.buyCount} 次`).join("\n\n");
    const buttons = freq.map((d) => btn(`➕ ${d.data.item}`, `p1:shop:readd:${d.id}`));
    buttons.push(btn("🛒 看採買清單", "text:採買清單"));
    await replyQuick(replyToken, text, buttons.slice(0, 13));
  }

  // ---------- 今日作戰板 ----------

  async function showBoard(groupId, replyToken) {
    const now = taipeiNow();
    const [todos, notes, shopping, settingsDoc, todayTotal, appts] = await Promise.all([
      undoneTodos(groupId),
      fetchDocs("notes", groupId),
      fetchDocs("shopping", groupId),
      db.collection("settings").doc(groupId).get(),
      todayExpenseTotal(groupId),
      fetchDocs("appointments", groupId).catch(() => []),
    ]);
    const pendingShop = shopping.filter((d) => isUpcomingShopping(d.data, now)).length;
    const recentNotes = notes.filter((d) => isUpcomingNote(d.data, now)).sort(byNewest).slice(0, 3);

    let text = `🛡️ 今日作戰板\n📅 ${formatDate(now)}`;
    text += `\n\n📌 待辦（${todos.length}）`;
    if (todos.length === 0) text += "\n今天沒有待辦，輕鬆一下 🎉";
    else {
      text +=
        "\n" +
        todos
          .slice(0, 5)
          .map((d, i) => {
            const due =
              d.data.dueMonth === now.getMonth() + 1 && d.data.dueDay === now.getDate()
                ? " 📌今天到期"
                : d.data.dueMonth
                  ? ` (${d.data.dueMonth}/${d.data.dueDay})`
                  : "";
            return `${i + 1}. ${d.data.content}${due}\n　　${creatorLabel(d.data)}`;
          })
          .join("\n");
      if (todos.length > 5) text += `\n…還有 ${todos.length - 5} 項，傳「查待辦」看全部`;
    }

    const soonAppts = (appts || [])
      .map((d) => ({ d, ms: (() => { const m = String(d.data.date || "").match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0; })() }))
      .filter((x) => x.ms >= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() && x.ms <= Date.now() + 7 * 86400000)
      .sort((a, b) => a.ms - b.ms);
    if (soonAppts.length) {
      text += `\n\n🏥 近期回診（7天內）\n` + soonAppts.map(({ d }) =>
        `・${d.data.date}${d.data.time ? " " + d.data.time : ""} ${[d.data.patient, d.data.hospital, d.data.department].filter(Boolean).join(" ")}`).join("\n");
    }

    text += `\n\n📝 備忘提醒`;
    text +=
      recentNotes.length === 0
        ? "\n（沒有即將到來的備忘）"
        : "\n" + recentNotes.map((d) => `・${d.data.content}\n　　${creatorLabel(d.data)}`).join("\n");

    const budgets =
      settingsDoc && settingsDoc.exists ? settingsDoc.data().budgets || {} : {};
    const cats = Object.keys(budgets);
    text += `\n\n💰 本月預算剩餘`;
    if (cats.length === 0) {
      text += "\n（還沒設定預算，傳「設定預算 餐飲 3000」）";
    } else {
      const expDocs = await fetchDocs("expenses", groupId);
      const ym = yearMonthOf(now);
      const monthDocs = expDocs.filter((d) => d.data.yearMonth === ym);
      text +=
        "\n" +
        cats
          .map((cat) => {
            const spent = monthDocs
              .filter((d) => d.data.category === cat)
              .reduce((s, d) => s + (Number(d.data.amount) || 0), 0);
            const left = budgets[cat] - spent;
            return `${left < 0 ? "⚠️" : "・"}${cat}：剩 ${money(left)}\n　　已花 ${money(spent)}／預算 ${money(budgets[cat])}`;
          })
          .join("\n");
    }

    text += `\n\n💸 今天已花：${money(todayTotal)}`;
    text += `\n🛒 採買還要買：${pendingShop} 項`;

    const buttons = [];
    todos.slice(0, 3).forEach((d, i) => {
      buttons.push(btn(`✅ 完成${i + 1}`, `p1:todo:done:${d.id}:board`));
      buttons.push(btn(`⏳ 延後${i + 1}`, `p1:todo:postpone:${d.id}:board`));
    });
    buttons.push(btn("🛒 採買清單", "text:採買清單"));
    buttons.push(btn("🌙 晚間清倉", "text:晚間清倉"));
    await replyQuick(replyToken, text, buttons.slice(0, 13));
  }

  // ---------- 晚間清倉 ----------

  async function showCleanup(groupId, replyToken, skipIds) {
    const skip = new Set(skipIds || []);
    const [todos, todayTotal] = await Promise.all([
      undoneTodos(groupId),
      todayExpenseTotal(groupId),
    ]);
    const remaining = todos.filter((d) => !skip.has(d.id));

    if (todos.length === 0) {
      await replyQuick(
        replyToken,
        `🌙 晚間清倉\n\n今天完美收工，所有待辦都處理完了 ✨\n\n💸 今天花費：${money(todayTotal)}\n${tomorrowDueText(todos)}`,
        [btn("🛡️ 今日作戰板", "text:今日作戰板")]
      );
      return;
    }
    if (remaining.length === 0) {
      await replyQuick(
        replyToken,
        `🌙 晚間清倉\n\n剩下的 ${todos.length} 項都先跳過了，明天再處理也沒關係\n\n💸 今天花費：${money(todayTotal)}\n${tomorrowDueText(todos)}`,
        [btn("🔄 重新清倉", "text:晚間清倉"), btn("🛡️ 今日作戰板", "text:今日作戰板")]
      );
      return;
    }

    const cur = remaining[0];
    const due = cur.data.dueMonth ? `（${cur.data.dueMonth}/${cur.data.dueDay} 到期）` : "";
    const text =
      `🌙 晚間 2 分鐘清倉（還剩 ${remaining.length} 項）\n\n` +
      `「${cur.data.content}」${due}（${creatorLabel(cur.data)}）\n\n` +
      `💸 今天花費：${money(todayTotal)}\n${tomorrowDueText(todos)}`;
    const skipList = [...skip, cur.id].join(",");
    const buttons = [
      btn("✅ 完成", `p1:todo:done:${cur.id}:cleanup`),
      btn("⏳ 順延明天", `p1:todo:postpone:${cur.id}:cleanup`),
      btn("🗑️ 不需要了", `p1:todo:delete:${cur.id}:cleanup`),
      btn("⏭️ 先跳過", `p1:todo:skip:${cur.id}:cleanup:${skipList}`),
    ];
    await replyQuick(replyToken, text, buttons);
  }

  // ---------- 路由 ----------

  async function routeText(text, groupId, actor, replyToken) {
    actor = normActor(actor);
    const t = text.trim();
    if (t === "今日" || t === "作戰板" || t === "今日作戰板") {
      await showBoard(groupId, replyToken);
      return true;
    }
    if (t === "清倉" || t === "晚間清倉") {
      await showCleanup(groupId, replyToken, []);
      return true;
    }
    if (t === "採買" || t === "採買清單" || t === "購物清單") {
      await showShopping(groupId, replyToken);
      return true;
    }
    if (t === "常買" || t === "常買清單") {
      await showFrequent(groupId, replyToken);
      return true;
    }
    let m = t.match(/^加入採買\s*(.+)$/) || t.match(/^採買\s+(.+)$/);
    if (m) {
      await addShopping(m[1], groupId, actor, replyToken);
      return true;
    }
    m = t.match(/^(?:已買|買好)\s+(.+)$/);
    if (m) {
      await markBoughtByKeyword(m[1].trim(), groupId, actor, replyToken);
      return true;
    }
    return false;
  }

  async function getOwnedDoc(col, id, groupId, replyToken) {
    const snap = await db.collection(col).doc(id).get();
    if (!snap.exists) {
      await replyQuick(replyToken, "這一項已經不存在了（可能已被刪除）", [
        btn("🛡️ 今日作戰板", "text:今日作戰板"),
      ]);
      return null;
    }
    if (snap.data().groupId !== groupId) {
      await replyQuick(replyToken, "沒有權限操作這一項", []);
      return null;
    }
    return { id, data: snap.data(), ref: snap.ref };
  }

  async function routePostback(data, groupId, actor, replyToken) {
    actor = normActor(actor);
    if (!data || !data.startsWith("p1:")) return false;
    const parts = data.split(":");
    const domain = parts[1];
    const action = parts[2];
    const id = parts[3];
    const mode = parts[4];

    if (domain === "shop") {
      if (action === "frequent") {
        await showFrequent(groupId, replyToken);
        return true;
      }
      const doc = await getOwnedDoc("shopping", id, groupId, replyToken);
      if (!doc) return true;
      if (action === "bought") {
        if (!doc.data.done) {
          await doc.ref.update({
            done: true,
            boughtBy: actor.name, completedById: actor.id || "", completedByName: actor.name,
            boughtAt: FV().serverTimestamp(),
            buyCount: FV().increment(1),
          });
        }
        await showShopping(groupId, replyToken, `買好了 ✅「${doc.data.item}」👤 ${actor.name} 買的`);
        return true;
      }
      if (action === "readd") {
        await doc.ref.update({
          done: false,
          sender: actor.name, createdById: actor.id || "", createdByName: actor.name,
          timestamp: FV().serverTimestamp(),
        });
        await showShopping(groupId, replyToken, `已再加入 ✅「${doc.data.item}」👤 ${actor.name}`);
        return true;
      }
      return false;
    }

    if (domain === "todo") {
      if (action === "skip") {
        const skipIds = (parts[5] || "").split(",").filter(Boolean);
        await showCleanup(groupId, replyToken, skipIds);
        return true;
      }
      const doc = await getOwnedDoc("todos", id, groupId, replyToken);
      if (!doc) return true;
      if (action === "done") {
        await doc.ref.update({
          done: true,
          doneBy: actor.name, completedById: actor.id || "", completedByName: actor.name,
          doneAt: FV().serverTimestamp(),
        });
      } else if (action === "postpone") {
        const t = tomorrow();
        await doc.ref.update({
          dueMonth: t.getMonth() + 1,
          dueDay: t.getDate(),
          remindedDate: null,
        });
      } else if (action === "delete") {
        await doc.ref.delete();
      } else {
        return false;
      }
      if (mode === "cleanup") await showCleanup(groupId, replyToken, []);
      else await showBoard(groupId, replyToken);
      return true;
    }

    return false;
  }

  return { routeText, routePostback, addShopping };
};
