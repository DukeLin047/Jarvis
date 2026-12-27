// Gemini 呼叫韌性層：503/429/5xx 自動重試，主模型忙碌時切換備援模型。
// 主模型 gemini-flash-latest 間歇性回 503（模型過載）時，先重試一次，
// 再切 gemini-flash-lite-latest（較輕量、通常不塞車）重試。
// 總時間有上限，避免 LINE reply token 過期。

const DEFAULT_MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest"];
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// parts: Gemini contents[0].parts 陣列（文字或 inline_data）
// 回傳解析好的 JSON 物件，或 { error: "http_503" | "empty" | "bad_json" | "network" | "no_key" }
function createGeminiClient(opts = {}) {
  const apiKey = opts.apiKey;
  const fetchFn = opts.fetchFn || fetch;
  const sleepFn = opts.sleepFn || sleep;
  const models = opts.models || DEFAULT_MODELS;
  const attemptTimeoutMs = opts.attemptTimeoutMs || 15000;
  const deadlineMs = opts.deadlineMs || 45000;
  const backoffMs = opts.backoffMs || [800, 1600];

  async function attemptOnce(model, parts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
    try {
      const res = await fetchFn(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseMimeType: "application/json", temperature: 0 },
          }),
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        console.error("Gemini error", model, res.status, String(t).slice(0, 300));
        return { error: "http_" + res.status, status: res.status };
      }
      const data = await res.json();
      const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!raw) return { error: "empty" };
      try {
        return { parsed: JSON.parse(raw) };
      } catch (e) {
        return { error: "bad_json" };
      }
    } catch (e) {
      console.error("Gemini network error", model, e && e.message);
      return { error: "network" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function generateJson(parts) {
    if (!apiKey) return { error: "no_key" };
    const startedAt = Date.now();
    let lastError = "unknown";
    let attemptIndex = 0;

    for (const model of models) {
      // 每個模型最多試 2 次（首次 + 重試一次）
      for (let tryNo = 0; tryNo < 2; tryNo++) {
        if (attemptIndex > 0) {
          if (Date.now() - startedAt > deadlineMs) return { error: lastError };
          await sleepFn(backoffMs[Math.min(attemptIndex - 1, backoffMs.length - 1)]);
        }
        attemptIndex++;
        const result = await attemptOnce(model, parts);
        if (result.parsed) return result.parsed;
        lastError = result.error;
        const retryable =
          result.error === "network" ||
          result.error === "empty" ||
          result.error === "bad_json" ||
          (result.status && RETRYABLE_STATUS.has(result.status));
        if (!retryable) break; // 例如 400/403：同模型重試沒用，換備援模型試
      }
    }
    return { error: lastError };
  }

  return { generateJson };
}

// 給使用者看的友善錯誤訊息（錯誤代碼只放括號小字供除錯）
function friendlyGeminiError(error) {
  if (error === "http_503" || error === "http_429" || error === "network") {
    return `現在辨識服務忙碌，我已經自動重試過了，還是沒成功 🥺（${error}）\n請稍後再傳一次，或直接打字，例如「午餐 150」「明天買尿布」。`;
  }
  return `我剛剛沒辨識成功（${error || "unknown"}）🥺\n可以再傳一次，或直接打字，例如「午餐 150」「明天買尿布」。`;
}

module.exports = { createGeminiClient, friendlyGeminiError, DEFAULT_MODELS };
