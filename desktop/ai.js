"use strict";

/**
 * 统一的 AI 接入层。
 * 通过桌面消息桥接 Codex CLI，也支持 Gemini 和自定义 OpenAI 兼容服务。
 * 主界面的「AI 策略」和走势图里的「AI 诊断」共用这一层。
 */
const AI = (function () {
  const STORE = {
    provider: "ai-provider-v1",
    chosen: "ai-provider-chosen-v1",
    base: "ai-base-v1",
    key: provider => `ai-key-${provider}-v1`,
    model: provider => `ai-model-${provider}-v1`,
    auto: "ai-auto-v1",
    interval: "ai-interval-v1",
    cache: "ai-strategy-cache-v1",
  };

  const PROVIDERS = {
    codex: {
      label: "ChatGPT · Codex CLI",
      kind: "codex",
      base: () => "",
      model: () => "default",
      note: "使用本机 Codex 的 ChatGPT 登录状态。默认模型由 CLI 选择，也可填写模型 ID。",
      needsKey: false,
    },
    gemini: {
      label: "Google Gemini",
      kind: "gemini",
      base: () => "https://generativelanguage.googleapis.com/v1beta",
      model: () => "gemini-3.8-flash",
      note: "需要在 Google AI Studio 申请 API Key，Key 只保存在本机。",
      needsKey: true,
    },
    custom: {
      label: "自定义 OpenAI 兼容",
      kind: "openai",
      base: () => "",
      model: () => "",
      note: "任何支持 /chat/completions 流式输出的服务。",
      needsKey: true,
    },
  };

  const GEMINI_MODELS = [
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
  ];

  /* ---------- 存储 ---------- */

  function read(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  function write(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch {
      // 本地存储不可用时退回到内存中的默认值。
    }
  }

  // 早期版本只支持 Gemini，这里把旧的 Key 与模型迁移到新结构。
  // 不写入通道选择，让下面的默认逻辑决定用哪条通道。
  (function migrate() {
    if (read(STORE.provider)) return;
    const legacyKey = read("gemini-api-key-v1");
    const legacyModel = read("gemini-model-v1");
    if (!legacyKey) return;
    write(STORE.key("gemini"), legacyKey);
    if (legacyModel) write(STORE.model("gemini"), legacyModel);
  })();

  if (!read("ai-codex-migrated-v1")) {
    write(STORE.provider, "codex");
    write(STORE.chosen, "1");
    write(STORE.cache, null);
    write("ai-codex-migrated-v1", "1");
  }

  function providerId() {
    if (read(STORE.chosen)) {
      const saved = read(STORE.provider);
      if (saved && PROVIDERS[saved]) return saved;
    }
    return "codex";
  }

  function resolve() {
    const id = providerId();
    const preset = PROVIDERS[id];
    const base = (id === "custom" ? read(STORE.base) || "" : preset.base()).replace(/\/+$/, "");
    const model = read(STORE.model(id)) || preset.model() || "";
    const stored = read(STORE.key(id)) || "";
    const key = stored;
    const modelName = id === "codex" && model === "default" ? "Codex 默认模型" : model;
    return { id, kind: preset.kind, label: preset.label, base, model, modelName, key, needsKey: preset.needsKey };
  }

  function save(patch) {
    const id = providerId();
    if (patch.provider) {
      write(STORE.provider, patch.provider);
      write(STORE.chosen, "1");
    }
    if (patch.key !== undefined) write(STORE.key(patch.provider || id), patch.key);
    if (patch.model !== undefined) write(STORE.model(patch.provider || id), patch.model);
    if (patch.base !== undefined) write(STORE.base, patch.base);
  }

  /* ---------- 错误 ---------- */

  class AIError extends Error {
    constructor(message, status) {
      super(message);
      this.name = "AIError";
      this.status = status;
    }
  }

  const STATUS_TEXT = {
    400: "请求被模型服务拒绝",
    401: "密钥无效或已失效",
    403: "密钥没有该模型的访问权限",
    404: "模型不存在，或接口地址填错了",
    408: "请求超时",
    413: "输入内容超出模型限制",
    429: "请求太频繁或配额已用尽",
    500: "模型服务内部错误",
    502: "网关无法连接到上游模型",
    503: "模型服务暂时不可用",
  };

  async function describeFailure(response) {
    let detail = "";
    try {
      const text = await response.text();
      try {
        const json = JSON.parse(text);
        detail = (json.error && (json.error.message || json.error.status)) || json.message || text;
      } catch {
        detail = text;
      }
    } catch {
      // 读取失败时只保留状态码信息。
    }
    detail = String(detail || "").replace(/\s+/g, " ").trim().slice(0, 160);
    const base = STATUS_TEXT[response.status] || `请求失败 (HTTP ${response.status})`;
    return new AIError(detail ? `${base}：${detail}` : base, response.status);
  }

  /* ---------- 流式读取 ---------- */

  async function readEventStream(response, onLine) {
    if (!response.body) throw new AIError("当前环境不支持流式读取");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          onLine(line);
        }
      }
      if (buffer.trim()) onLine(buffer.replace(/\r$/, ""));
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  function ssePayload(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return null;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") return null;
    try { return JSON.parse(payload); } catch { return null; }
  }

  const cliRequests = new Map();
  const bridge = window.chrome?.webview;
  if (bridge) {
    bridge.addEventListener("message", event => {
      const data = event.data;
      if (data?.type !== "codex.response") return;
      const pending = cliRequests.get(data.id);
      if (!pending) return;
      if (data.kind === "progress") {
        pending.options.onReasoning?.(data.text);
      } else if (data.kind === "delta") {
        const chunk = data.text.slice(pending.text.length);
        pending.text = data.text;
        pending.options.onDelta?.(chunk, data.text);
      } else {
        pending.finish();
        if (data.kind === "error") pending.reject(new AIError(data.text));
        else pending.resolve(data.text);
      }
    });
  }

  function callCodex(config, options, signal, probe = false) {
    if (!bridge) throw new AIError("Codex CLI 需要在桌面 EXE 中使用。");
    if (signal?.aborted) throw new DOMException("分析已取消", "AbortError");
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const finish = () => {
        cliRequests.delete(id);
        signal?.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        finish();
        bridge.postMessage({ type: "codex.cancel", id });
        reject(new DOMException("分析已取消", "AbortError"));
      };
      cliRequests.set(id, { resolve, reject, finish, options, text: "" });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        bridge.postMessage({
          type: probe ? "codex.probe" : "codex.start",
          id, model: config.model, system: options.system, user: options.user,
        });
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  async function streamOpenAI(config, options, signal) {
    const messages = [];
    if (options.system) messages.push({ role: "system", content: options.system });
    messages.push({ role: "user", content: options.user });
    const body = {
      model: config.model,
      messages,
      stream: true,
      temperature: options.temperature ?? 0.3,
      max_tokens: options.maxTokens ?? 2600,
    };
    const response = await fetch(`${config.base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.key}` },
      body: JSON.stringify(body),
      signal,
      cache: "no-store",
    });
    if (!response.ok) throw await describeFailure(response);

    let text = "";
    let finish = null;
    await readEventStream(response, line => {
      const data = ssePayload(line);
      if (!data) return;
      const choice = data.choices && data.choices[0];
      if (!choice) return;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) return;
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        if (options.onReasoning) options.onReasoning(delta.reasoning_content);
      }
      if (typeof delta.content === "string" && delta.content) {
        text += delta.content;
        if (options.onDelta) options.onDelta(delta.content, text);
      }
    });
    return { text, finish };
  }

  async function streamGemini(config, options, signal) {
    const url = `${config.base}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`;
    const body = {
      contents: [{ role: "user", parts: [{ text: options.user }] }],
      generationConfig: {
        temperature: options.temperature ?? 0.35,
        maxOutputTokens: options.maxTokens ?? 2600,
      },
    };
    if (options.system) body.systemInstruction = { parts: [{ text: options.system }] };

    const response = await fetch(url, {
      method: "POST",
      // Key 走请求头，避免出现在 URL 与网络日志里。
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.key },
      body: JSON.stringify(body),
      signal,
      cache: "no-store",
    });
    if (!response.ok) throw await describeFailure(response);

    let text = "";
    let blocked = "";
    let finish = null;
    await readEventStream(response, line => {
      const data = ssePayload(line);
      if (!data) return;
      if (data.promptFeedback && data.promptFeedback.blockReason) {
        blocked = data.promptFeedback.blockReason;
      }
      const candidate = data.candidates && data.candidates[0];
      if (!candidate) return;
      if (candidate.finishReason) finish = candidate.finishReason;
      if (candidate.finishReason === "SAFETY" && !blocked) blocked = "SAFETY";
      const parts = (candidate.content && candidate.content.parts) || [];
      for (const part of parts) {
        if (typeof part.text === "string" && part.text) {
          text += part.text;
          if (options.onDelta) options.onDelta(part.text, text);
        }
      }
    });
    if (!text && blocked) throw new AIError(`模型拒绝回答（${blocked}），请调整问题后重试`);
    return { text, finish, reasoning: false };
  }

  /**
   * 发起一次流式补全。
   * 思考型模型偶尔把整个输出预算花在推理上，正文为空。
   * 这时降低推理强度重试一次，避免用户看到一次空回复。
   * @returns {Promise<{text: string, truncated: boolean}>}
   */
  async function complete(options) {
    const config = resolve();
    if (config.kind === "codex") {
      const controller = new AbortController();
      const relay = () => controller.abort();
      if (options.signal?.aborted) controller.abort();
      else options.signal?.addEventListener("abort", relay, { once: true });
      const timer = setTimeout(relay, options.timeout || 185_000);
      try {
        const text = await callCodex(config, options, controller.signal);
        if (!text.trim()) throw new AIError("Codex 没有返回正文，请重试。");
        return { text, truncated: false };
      } catch (error) {
        if (controller.signal.aborted && !options.signal?.aborted)
          throw new AIError("Codex 分析超时，请重试。");
        throw error;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", relay);
      }
    }
    if (!config.base) throw new AIError("还没有配置接口地址，请先在设置里填写。");
    if (!config.model) throw new AIError("还没有选择模型，请先在设置里配置。");
    if (!config.key) throw new AIError("还没有填写 API Key，请先在设置里配置。");

    const attempts = [options.reasoningEffort];

    let lastError;
    for (const effort of attempts) {
      try {
        return await completeOnce(config, { ...options, reasoningEffort: effort });
      } catch (error) {
        lastError = error;
        // 只有"推理吃光预算"这种可恢复情况才换档重试。
        if (!(error instanceof AIError) || !error.retryable) break;
        if (options.signal && options.signal.aborted) break;
      }
    }
    throw lastError;
  }

  async function completeOnce(config, options) {
    const controller = new AbortController();
    const relay = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", relay, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), options.timeout || 150_000);
    try {
      const run = config.kind === "gemini" ? streamGemini : streamOpenAI;
      const result = await run(config, options, controller.signal);
      if (!result.text.trim()) {
        const empty = new AIError(
          result.finish === "length"
            ? "模型把输出预算耗在推理上没有写出正文，正在降低推理强度重试。"
            : "模型没有返回内容，请稍后重试。"
        );
        empty.retryable = result.finish === "length";
        throw empty;
      }
      return { text: result.text, truncated: result.finish === "length" };
    } catch (error) {
      if (error.name === "AbortError") {
        if (options.signal && options.signal.aborted) throw error;
        throw new AIError("请求超时，模型没有在预期时间内返回。");
      }
      if (error instanceof AIError) throw error;
      if (error instanceof TypeError) {
        throw new AIError(`无法连接到「${config.label}」。请确认服务已启动、网络可用（国内访问 Gemini 可能需要代理）。`);
      }
      throw new AIError(error.message || "请求发生未知错误");
    } finally {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", relay);
    }
  }

  /** 探测通道是否可用，返回可用模型列表。 */
  async function probe() {
    const config = resolve();
    if (config.kind === "codex") {
      const message = await callCodex(config, {}, AbortSignal.timeout(20_000), true);
      return { config, models: [{ id: "default", name: "Codex 默认模型" }], message };
    }
    if (!config.base) throw new AIError("还没有配置接口地址。");
    if (config.kind === "gemini") {
      if (!config.key) throw new AIError("还没有填写 API Key。");
      const response = await fetch(`${config.base}/models?pageSize=50`, {
        headers: { "x-goog-api-key": config.key },
        signal: AbortSignal.timeout(15_000),
        cache: "no-store",
      });
      if (!response.ok) throw await describeFailure(response);
      const data = await response.json();
      const models = (data.models || [])
        .filter(item => (item.supportedGenerationMethods || []).includes("generateContent"))
        .map(item => String(item.name || "").replace(/^models\//, ""))
        .filter(Boolean);
      return { config, models };
    }
    const headers = config.key ? { Authorization: `Bearer ${config.key}` } : {};
    const response = await fetch(`${config.base}/models`, {
      headers,
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
    if (!response.ok) throw await describeFailure(response);
    const data = await response.json();
    const models = (data.data || []).map(item => ({ id: item.id, name: item.name || item.id }));
    return { config, models };
  }

  /* ---------- Markdown ---------- */

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function inline(value) {
    return value
      .replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  }

  /**
   * 行级 Markdown 渲染。只支持模型实际会用到的子集：
   * 标题、无序/有序列表、引用、分隔线、代码块、粗体/斜体/行内代码。
   */
  function renderMarkdown(source) {
    if (!source) return "";
    const lines = String(source).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let list = null;
    let paragraph = [];
    let fence = null;

    const flushList = () => {
      if (!list) return;
      out.push(`<${list.type}>${list.items.map(item => `<li>${item}</li>`).join("")}</${list.type}>`);
      list = null;
    };
    const flushParagraph = () => {
      if (!paragraph.length) return;
      out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
      paragraph = [];
    };
    const pushItem = (type, content) => {
      if (!list || list.type !== type) {
        flushList();
        flushParagraph();
        list = { type, items: [] };
      }
      list.items.push(inline(content));
    };

    for (const raw of lines) {
      const line = raw.replace(/\s+$/, "");
      const fenceMatch = line.match(/^\s*```(.*)$/);
      if (fenceMatch) {
        if (fence === null) {
          flushList();
          flushParagraph();
          fence = { lang: fenceMatch[1].trim(), lines: [] };
        } else {
          out.push(`<pre><code>${escapeHtml(fence.lines.join("\n"))}</code></pre>`);
          fence = null;
        }
        continue;
      }
      if (fence !== null) {
        fence.lines.push(raw);
        continue;
      }
      if (!line.trim()) {
        flushList();
        flushParagraph();
        continue;
      }
      const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
      if (heading) {
        flushList();
        flushParagraph();
        const level = Math.min(6, heading[1].length + 1);
        out.push(`<h${level}>${inline(escapeHtml(heading[2]))}</h${level}>`);
        continue;
      }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        flushList();
        flushParagraph();
        out.push("<hr>");
        continue;
      }
      const quote = line.match(/^\s*>\s?(.*)$/);
      if (quote) {
        flushList();
        flushParagraph();
        out.push(`<blockquote>${inline(escapeHtml(quote[1]))}</blockquote>`);
        continue;
      }
      // 形如【方向】偏空 的结构化字段各自成行，避免挤成一段。
      if (/^\s*【[^】]+】/.test(line)) {
        flushList();
        flushParagraph();
        out.push(`<p class="ai-line">${inline(escapeHtml(line.trim()))}</p>`);
        continue;
      }
      const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
      if (bullet) { pushItem("ul", escapeHtml(bullet[1])); continue; }
      const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ordered) { pushItem("ol", escapeHtml(ordered[1])); continue; }
      paragraph.push(escapeHtml(line.trim()));
    }
    flushList();
    flushParagraph();
    if (fence !== null && fence.lines.length) {
      out.push(`<pre><code>${escapeHtml(fence.lines.join("\n"))}</code></pre>`);
    }
    return out.join("");
  }

  /* ---------- 策略结果解析与缓存 ---------- */

  const strategyCache = new Map();

  function field(text, name) {
    const match = String(text || "").match(new RegExp(`【\\s*${name}\\s*】\\s*([^\\n]*)`));
    return match ? match[1].trim() : "";
  }

  function numbers(text, reference) {
    // 模型习惯写 59,900 这样的千分位，先把分隔符去掉再取数。
    const cleaned = String(text || "").replace(/(\d),(?=\d{3}\b)/g, "$1");
    const values = (cleaned.match(/\d+(?:\.\d+)?/g) || [])
      .map(Number)
      .filter(value => value > 0);
    if (!Number.isFinite(reference) || reference <= 0) return values.slice(0, 3);
    const near = values.filter(value => value >= reference * 0.5 && value <= reference * 2);
    return (near.length ? near : values).slice(0, 3);
  }

  function parseStrategy(text, reference) {
    const biasText = field(text, "方向");
    let bias = "观望";
    if (/偏多|看多|做多/.test(biasText)) bias = "偏多";
    else if (/偏空|看空|做空/.test(biasText)) bias = "偏空";
    const confidenceRaw = Number((field(text, "信心").match(/\d+/) || [])[0]);
    return {
      conclusion: field(text, "结论"),
      bias,
      confidence: Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(100, confidenceRaw)) : null,
      symbol: field(text, "标的"),
      entry: numbers(field(text, "入场"), reference).slice(0, 2),
      stop: numbers(field(text, "止损"), reference).slice(0, 1),
      target: numbers(field(text, "目标"), reference).slice(0, 2),
      orders: parseOrders(text, reference),
      reference: Number.isFinite(reference) ? reference : null,
    };
  }

  /* ---------- 挂单建议 ---------- */

  const ORDER_FIELD = /^\s*【\s*挂单\s*】/;
  const FIELD_MARKER = /【\s*[^】\s]{1,8}\s*】/;

  /** 【挂单】是唯一的多行字段，一直读到下一个字段标记为止。 */
  function orderBlock(text) {
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    const start = lines.findIndex(line => ORDER_FIELD.test(line));
    if (start < 0) return "";
    const collected = [lines[start].replace(/^[^】]*】/, "")];
    for (let index = start + 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (FIELD_MARKER.test(line)) break;
      collected.push(line);
    }
    return collected.join("\n");
  }

  function sideOf(line) {
    const head = String(line).slice(0, 14);
    if (/做空|卖出|空单|挂空|开空/.test(head)) return "short";
    if (/做多|买入|多单|挂多|开多/.test(head)) return "long";
    if (/^\s*[-*•]?\s*空/.test(head)) return "short";
    if (/^\s*[-*•]?\s*多/.test(head)) return "long";
    return "";
  }

  // 模型通常写「三成」而不是「30%」，需要先认中文数字。
  const CHINESE_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 半: 5 };

  function chineseNumber(text) {
    const value = String(text || "").trim();
    if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
    if (value === "十") return 10;
    const ten = value.match(/^十([一二两三四五六七八九])$/);
    if (ten) return 10 + CHINESE_DIGITS[ten[1]];
    const mixed = value.match(/^([一二两三四五六七八九])十([一二两三四五六七八九])?$/);
    if (mixed) return CHINESE_DIGITS[mixed[1]] * 10 + (mixed[2] ? CHINESE_DIGITS[mixed[2]] : 0);
    if (value.length === 1 && value in CHINESE_DIGITS) return CHINESE_DIGITS[value];
    return null;
  }

  function weightOf(line) {
    const text = String(line);
    const cheng = text.match(/([0-9.]+|[零一二两三四五六七八九十半]{1,3})\s*成/);
    if (cheng) {
      const value = chineseNumber(cheng[1]);
      if (Number.isFinite(value)) return Math.max(0, Math.min(100, Math.round(value * 10)));
    }
    const percent = text.match(/([0-9]+(?:\.\d+)?)\s*[%％]/);
    if (percent) {
      const value = Number(percent[1]);
      if (Number.isFinite(value)) return Math.max(0, Math.min(100, Math.round(value)));
    }
    return null;
  }

  function parseOrders(text, reference) {
    const block = orderBlock(text);
    if (!block.trim()) return [];
    const orders = [];
    for (const raw of block.split("\n")) {
      const line = raw.replace(/^\s*[-*•]\s*/, "").trim();
      if (!line) continue;
      // 「失效」「备注」这类说明行不是挂单本身。
      if (/^(失效|备注|说明|取消|不挂)/.test(line)) continue;
      const side = sideOf(line);
      if (!side) continue;
      const prices = numbers(line, reference);
      if (!prices.length) continue;
      orders.push({
        side,
        prices: prices.slice(0, 2).sort((a, b) => a - b),
        weight: weightOf(line),
      });
      if (orders.length >= 4) break;
    }
    return orders;
  }

  function remember(market, symbol, record) {
    if (!symbol || !record) return;
    strategyCache.set(`${market}|${symbol}`, { ...record, at: Date.now() });
    const plain = {};
    for (const [key, value] of strategyCache) {
      if (Date.now() - value.at < 6 * 3600_000) plain[key] = value;
    }
    write(STORE.cache, JSON.stringify(plain));
  }

  (function restore() {
    const saved = read(STORE.cache);
    if (!saved) return;
    try {
      const parsed = JSON.parse(saved);
      for (const [key, value] of Object.entries(parsed)) {
        if (value && typeof value.at === "number" && Date.now() - value.at < 6 * 3600_000) {
          strategyCache.set(key, value);
        }
      }
    } catch {
      // 缓存损坏时忽略。
    }
  })();

  function strategyFor(market, symbol) {
    const record = strategyCache.get(`${market}|${symbol}`);
    if (!record || Date.now() - record.at > 20 * 60_000) return null;
    return record;
  }

  function forget(market) {
    for (const key of [...strategyCache.keys()]) {
      if (key.startsWith(`${market}|`)) strategyCache.delete(key);
    }
  }

  /* ---------- 设置界面 ---------- */

  let fieldSeed = 0;

  function label(text) {
    const element = document.createElement("label");
    element.textContent = text;
    return element;
  }

  function wrapField(text, control) {
    const host = document.createElement("div");
    host.className = "ai-field";
    const caption = label(text);
    if (!control.id) control.id = `ai-field-${++fieldSeed}`;
    caption.htmlFor = control.id;
    host.append(caption, control);
    return host;
  }

  function option(value, text) {
    const element = document.createElement("option");
    element.value = value;
    element.textContent = text;
    return element;
  }

  /**
   * 把设置表单挂到容器里，两个面板共用。
   * @param {HTMLElement} host
   * @param {{ onChange?: Function }} options
   */
  function mountSettings(host, options = {}) {
    let available = null;
    const status = document.createElement("p");
    status.className = "ai-status";

    function note(text, tone) {
      status.textContent = text;
      status.dataset.tone = tone || "";
    }

    function build() {
      host.replaceChildren();
      const current = resolve();
      const provider = document.createElement("select");
      for (const [id, preset] of Object.entries(PROVIDERS)) provider.append(option(id, preset.label));
      provider.value = current.id;
      provider.addEventListener("change", () => {
        save({ provider: provider.value });
        available = null;
        note("");
        build();
        if (options.onChange) options.onChange();
      });
      host.append(wrapField("AI 通道", provider));

      const modelSelect = document.createElement("select");
      const modelInput = document.createElement("input");
      modelInput.type = "text";
      modelInput.placeholder = "模型 ID";

      if (current.id === "codex") {
        modelInput.value = current.model === "default" ? "" : current.model;
        modelInput.placeholder = "留空使用 Codex 默认模型";
        modelInput.addEventListener("change", () => {
          save({ model: modelInput.value.trim() || "default" });
          if (options.onChange) options.onChange();
        });
        host.append(wrapField("模型（可选）", modelInput));
      } else if (current.id === "gemini" || (available && current.id !== "custom")) {
        const list = current.id === "gemini" && (!available || !available.length) ? GEMINI_MODELS : available;
        const entries = list.map(item => (typeof item === "string" ? { id: item, name: item } : item));
        if (!entries.some(item => item.id === current.model)) entries.unshift({ id: current.model, name: current.model });
        for (const item of entries) {
          modelSelect.append(option(item.id, item.name && item.name !== item.id ? `${item.id} · ${item.name}` : item.id));
        }
        modelSelect.value = current.model;
        modelSelect.addEventListener("change", () => {
          save({ model: modelSelect.value });
          if (options.onChange) options.onChange();
        });
        host.append(wrapField("模型", modelSelect));
      } else {
        modelInput.value = current.model;
        modelInput.addEventListener("change", () => {
          save({ model: modelInput.value.trim() });
          if (options.onChange) options.onChange();
        });
        host.append(wrapField("模型", modelInput));
      }

      if (current.id === "custom") {
        const base = document.createElement("input");
        base.type = "text";
        base.placeholder = "https://example.com/v1";
        base.value = read(STORE.base) || "";
        base.addEventListener("change", () => {
          save({ base: base.value.trim() });
          if (options.onChange) options.onChange();
        });
        host.append(wrapField("接口地址", base));
      }

      if (current.needsKey) {
        const key = document.createElement("input");
        key.type = "password";
        key.autocomplete = "off";
        key.placeholder = current.id === "gemini" ? "AIzaSy…" : "sk-…";
        key.value = read(STORE.key(current.id)) || "";
        key.addEventListener("change", () => {
          save({ key: key.value.trim() });
          if (options.onChange) options.onChange();
        });
        host.append(wrapField("API Key", key));
      } else {
        const hint = document.createElement("p");
        hint.className = "ai-hint";
        hint.textContent = "沿用 Codex CLI 登录。如登录失效，在终端运行 codex login。";
        host.append(hint);
      }

      const actions = document.createElement("div");
      actions.className = "ai-settings-actions";
      const test = document.createElement("button");
      test.type = "button";
      test.className = "ai-btn ai-btn-outline";
      test.textContent = "测试连接";
      test.addEventListener("click", async () => {
        test.disabled = true;
        note("正在连接…", "wait");
        try {
          const result = await probe();
          available = result.models;
          note(result.message || `连接成功，可用模型 ${result.models.length} 个`, "ok");
          build();
        } catch (error) {
          note(error.message || "连接失败", "error");
        } finally {
          test.disabled = false;
        }
      });
      actions.append(test, status);
      host.append(actions);

      const hint = document.createElement("p");
      hint.className = "ai-hint";
      hint.textContent = PROVIDERS[current.id].note;
      host.append(hint);
    }

    build();
    return { rebuild: build };
  }

  return {
    AIError,
    complete,
    probe,
    renderMarkdown,
    escapeHtml,
    parseStrategy,
    remember,
    strategyFor,
    forget,
    mountSettings,
    get config() { return resolve(); },
    get providers() { return PROVIDERS; },
    autoEnabled: () => read(STORE.auto) !== "false",
    setAuto: value => write(STORE.auto, value),
    interval: () => {
      const value = Number(read(STORE.interval));
      return [60, 300, 600, 1800].includes(value) ? value : 300;
    },
    setInterval: value => write(STORE.interval, value),
  };
})();
