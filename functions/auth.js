// 後台登入驗證：家庭通關密語只在伺服器驗證，不寫進前端程式碼。
// 密語以伺服器密鑰（LINE_CHANNEL_SECRET）做 HMAC 後存 Firestore，
// 即使有人拿到 HMAC 值，沒有伺服器密鑰也無法離線猜測短密語。
const crypto = require("crypto");

const MAX_FAILS = 5; // 15 分鐘內失敗上限
const WINDOW_MS = 15 * 60 * 1000;

function pinHmac(pin, pepper) {
  return crypto.createHmac("sha256", String(pepper || ""))
    .update("family-pin:" + String(pin))
    .digest("hex");
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a || ""), "hex");
  const bb = Buffer.from(String(b || ""), "hex");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function verifyPin(pin, storedHmac, pepper) {
  if (!pin || !storedHmac || !pepper) return false;
  return safeEqualHex(pinHmac(pin, pepper), storedHmac);
}

// attempts: { fails: number, firstFailAt: epochMs } | null
function isLockedOut(attempts, now) {
  if (!attempts || !attempts.firstFailAt) return false;
  if (now - attempts.firstFailAt > WINDOW_MS) return false;
  return (attempts.fails || 0) >= MAX_FAILS;
}

function nextAttempts(attempts, now) {
  if (!attempts || !attempts.firstFailAt || now - attempts.firstFailAt > WINDOW_MS) {
    return { fails: 1, firstFailAt: now };
  }
  return { fails: (attempts.fails || 0) + 1, firstFailAt: attempts.firstFailAt };
}

// 更換密語的新密語規則：至少 6 碼、至多 64 碼、不可與舊密語相同
function validateNewPin(oldPin, newPin) {
  if (!newPin || typeof newPin !== "string") return "新密語不可空白";
  if (newPin.length < 6) return "新密語至少要 6 碼";
  if (newPin.length > 64) return "新密語太長（最多 64 碼）";
  if (newPin === oldPin) return "新密語不可與舊密語相同";
  return null;
}

function ipKey(ip) {
  return crypto.createHash("sha256").update("ip:" + String(ip || "unknown")).digest("hex").slice(0, 32);
}

module.exports = { pinHmac, verifyPin, validateNewPin, isLockedOut, nextAttempts, ipKey, MAX_FAILS, WINDOW_MS };
