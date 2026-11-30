"use strict";

/**
 * 主界面的 AI 策略助手。
 * 汇总当前市场、自选与近期 K 线，交给统一 AI 层生成策略，并支持定时自动更新。
 */
{
  const section = document.getElementById("advisor");
  const openButton = document.getElementById("advisor-open");
  const gearButton = document.getElementById("advisor-gear");
  const settingsHost = document.getElementById("advisor-settings");
  const headline = document.getElementById("advisor-headline");
  const subline = document.getElementById("advisor-sub");
  const badge = document.getElementById("advisor-bias");
  const dialog = document.getElementById("advisor-dialog");
  const dialogPair = document.getElementById("advisor-pair");
  const dialogMarket = document.getElementById("advisor-dialog-market");
  const refreshButton = document.getElementById("advisor-refresh");
  const verdictBias = document.getElementById("advisor-verdict-bias");
  const verdictText = document.getElementById("advisor-verdict-text");
  const verdictConfidence = document.getElementById("advisor-verdict-confidence");
  const levelHost = document.getElementById("advisor-levels");
  const levelEntry = document.getElementById("advisor-entry");
  const levelStop = document.getElementById("advisor-stop");
  const levelTarget = document.getElementById("advisor-target");
  const orderHost = document.getElementById("advisor-orders");
  const orderList = document.getElementById("advisor-order-list");
  const orderNote = document.getElementById("advisor-orders-note");
  const body = document.getElementById("advisor-body");
  const scrollHost = dialog.querySelector(".advisor-scroll");
  const loading = document.getElementById("advisor-loading");
  const loadingText = document.getElementById("advisor-loading-text");
  const result = document.getElementById("advisor-result");
  const source = document.getElementById("advisor-source");
  const copyButton = document.getElementById("advisor-copy");

  const SUMMARY_SYMBOL = "PORTFOLIO";
  const CANDLE_LIMIT = 5;
  const CANDLE_TTL = 60_000;
  const TICK_MS = 15_000;

  const candleCache = new Map();
  let running;
  let text = "";
  let autoTimer;
  let lastRunAt = 0;
  let lastAutoAttempt = 0;

  const marketKey = () => (selectedMarket === MARKETS.futures ? "futures" : "spot");

  function biasOf(value) {
    if (value === "偏多") return "long";
    if (value === "偏空") return "short";
    return value === "观望" ? "wait" : "none";
  }

  function stamp(at) {
    const time = new Date(at);
    return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
  }

  function currentPair() {
    return { symbol: SUMMARY_SYMBOL, label: "自选组合", market: selectedMarket, pairs: [...pairs] };
  }

  async function candlesFor(symbol, market) {
    const key = `${marketKey()}|${symbol}`;
    const cached = candleCache.get(key);
    if (cached && Date.now() - cached.at < CANDLE_TTL) return cached.data;
    try {
      const raw = await marketRequest("/klines", { symbol, interval: "15m", limit: 24 }, 8000, market);
      const data = raw.map(([time, open, high, low, close, volume]) => ({
        time, open: Number(open), high: Number(high), low: Number(low), close: Number(close), volume: Number(volume),
      }));
      candleCache.set(key, { at: Date.now(), data });
      return data;
    } catch {
      return null;
    }
  }

  /** 组装喂给模型的盘面快照。前几个交易对附带近期 K 线。 */
  async function buildSnapshot(pair) {
    const now = Date.now();
    const rows = pair.pairs.map(symbol => {
      const quote = quotes.get(symbol);
      const fresh = Boolean(quote && Number.isFinite(quote.price) && now - (quote.receivedAt || 0) <= STALE_MS);
      return {
        symbol,
        base: baseOf(symbol),
        price: quote && Number.isFinite(quote.price) ? quote.price : null,
        change: Number.isFinite(quote?.change) ? quote.change : null,
        stale: Boolean(quote) && !fresh,
        candles: null,
      };
    });
    const withCandles = rows.filter(row => row.price !== null).slice(0, CANDLE_LIMIT);
    const data = await Promise.all(withCandles.map(row => candlesFor(row.symbol, pair.market)));
    withCandles.forEach((row, index) => { row.candles = data[index]; });
    return { at: now, market: pair.market.label, rows };
  }

  function snapshotText(snapshot) {
    const lines = [
      `市场：Binance ${snapshot.market}`,
      `时间：${new Date(snapshot.at).toLocaleString("zh-CN", { hour12: false })}`,
    ];
    for (const row of snapshot.rows) {
      const price = row.price === null ? "暂无行情" : formatPrice(row.price);
      const change = row.change === null ? "—" : `${changeFormat.format(row.change)}%`;
      lines.push(`${row.base}/USDT 最新 ${price}，24h ${change}${row.stale ? "（数据陈旧）" : ""}`);
      if (row.candles && row.candles.length) {
        const closes = row.candles.slice(-12).map(bar => formatPrice(bar.close)).join(" → ");
        const highs = row.candles.map(bar => bar.high);
        const lows = row.candles.map(bar => bar.low);
        lines.push(`  近 12 根 15 分钟收盘：${closes}`);
        lines.push(`  近 ${row.candles.length} 根区间：高 ${formatPrice(Math.max(...highs))} / 低 ${formatPrice(Math.min(...lows))}`);
      }
    }
    return lines.join("\n");
  }

  function systemPrompt() {
    return [
      "你是「币价速览」内置的加密行情策略助手，服务对象是盯着 Binance 现货与 USDT 永续的交易者。",
      "你的任务：基于给出的盘面快照，给出克制、可执行、带风控的技术面策略。",
      "硬性要求：",
      "1. 不得编造数据，只能使用快照中出现的价格；快照标注数据陈旧时必须在正文中提示。",
      "2. 不给保证性收益承诺，不预测确定性走势，用概率与条件表述（若…则…）。",
      "3. 正文 400 字以内，全部使用中文。",
      "4. 严格按下列格式输出，字段名不可改动，冒号后直接写内容：",
      "【结论】一句话说清当前该做什么。",
      "【方向】只能填「偏多」「偏空」「观望」三者之一。",
      "【信心】0 到 100 的整数。",
      "【标的】最值得关注的一个交易对，例如 BTC/USDT。",
      "【入场】1 到 2 个观察价格，直接用数字。",
      "【挂单】单独成行写字段名，下面每行一档限价单，行首用破折号，格式为「- 方向 价格 仓位」，总共两到三档：",
      "  - 做空 59,900 三成",
      "  - 做空 60,050 两成",
      "  方向只用「做空」或「做多」；价格必须是数字；仓位用「三成」「两成」这类写法，各档加起来不超过七成。",
      "  正反两个方向都要挂时才写相反方向，否则只写与【方向】一致的一侧。平仓单写进【止损】和【目标】，不要写这里。",
      "【止损】1 个止损价格与技术依据。",
      "【目标】1 到 2 个目标价格与技术依据。",
      "【风险】2 条当前最需要注意的风险。",
      "【纪律】一句话给出仓位建议。",
      "字段之后可补一段简短的技术面说明，但不要重复字段内容。",
    ].join("\n");
  }

  function userPrompt(snapshot, pair) {
    return `交易对：${pair.label}（${pair.pairs.length} 个）\n市场：Binance ${pair.market.label}\n\n${snapshotText(snapshot)}\n\n请据此给出策略。`;
  }

  function setState(state) {
    if (section.dataset.state !== state) section.dataset.state = state;
  }

  function showSummary(record) {
    if (!record || !record.summary) return;
    const summary = record.summary;
    const base = (summary.symbol || "").split("/")[0].trim();
    let conclusion = summary.conclusion || "AI 策略";
    // 模型有时会省略标的名，补上以免看不出在说哪个币。
    if (base && !conclusion.includes(base)) conclusion = `${base} · ${conclusion}`;
    headline.textContent = conclusion;
    headline.title = conclusion;
    subline.textContent = `${summary.bias}${summary.confidence === null ? "" : ` · 信心 ${summary.confidence}`} · ${stamp(record.at)}`;
    badge.hidden = false;
    badge.textContent = summary.bias;
    badge.dataset.bias = biasOf(summary.bias);
  }

  function renderOrders(parsed) {
    const orders = parsed.orders || [];
    orderHost.hidden = orders.length === 0;
    if (!orders.length) {
      orderList.replaceChildren();
      return;
    }
    const reference = parsed.reference;
    const items = orders.map(order => {
      const item = document.createElement("li");
      item.dataset.side = order.side;

      const side = document.createElement("span");
      side.className = "advisor-order-side";
      side.textContent = order.side === "short" ? "空" : "多";

      const price = document.createElement("b");
      price.className = "advisor-order-price";
      price.textContent = order.prices.map(formatPrice).join(" / ");

      const weight = document.createElement("span");
      weight.className = "advisor-order-weight";
      weight.textContent = order.weight === null ? "分批" : `${order.weight}%`;

      item.append(side, price, weight);

      // 相对现价的偏离百分比，方便判断这个单挂得远不远。
      if (Number.isFinite(reference) && reference > 0) {
        const delta = (order.prices[0] - reference) / reference;
        const tag = document.createElement("small");
        tag.className = "advisor-order-gap";
        tag.textContent = `${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(2)}%`;
        item.append(tag);
      }
      return item;
    });
    orderList.replaceChildren(...items);
    const total = orders.reduce((sum, order) => sum + (order.weight ?? 0), 0);
    const sides = new Set(orders.map(order => order.side));
    const bits = [];
    if (sides.size > 1) bits.push("双向挂单");
    if (total) bits.push(`合计仓位 ${Math.min(total, 100)}%`);
    orderNote.textContent = bits.join(" · ");
  }

  function renderVerdict(parsed) {
    verdictBias.textContent = parsed.bias;
    verdictBias.dataset.bias = biasOf(parsed.bias);
    verdictText.textContent = parsed.conclusion || "已生成策略";
    verdictConfidence.hidden = parsed.confidence === null;
    verdictConfidence.textContent = parsed.confidence === null ? "" : `信心 ${parsed.confidence}`;
    const has = parsed.entry.length || parsed.stop.length || parsed.target.length;
    levelHost.hidden = !has;
    const fmt = values => (values.length ? values.map(formatPrice).join(" / ") : "—");
    levelEntry.textContent = fmt(parsed.entry);
    levelStop.textContent = fmt(parsed.stop);
    levelTarget.textContent = fmt(parsed.target);
    renderOrders(parsed);
  }

  /** 结论、方向、信心和价位已经在头部体现，正文里去掉以免重复。 */
  const HEADER_FIELDS = /^\s*【\s*(结论|方向|信心|标的|入场|止损|目标)\s*】/;
  const FIELD_MARKER = /【\s*[^】\s]{1,8}\s*】/;
  const ORDER_FIELD = /^\s*【\s*挂单\s*】/;

  function bodyOnly(answer) {
    const lines = String(answer || "").split(/\r?\n/);
    const kept = [];
    let inOrders = false;
    for (const line of lines) {
      // 【挂单】是多行字段，整段跳过，它由头部的挂单卡单独呈现。
      if (ORDER_FIELD.test(line)) {
        inOrders = true;
        continue;
      }
      if (inOrders) {
        if (FIELD_MARKER.test(line)) inOrders = false;
        else continue;
      }
      if (HEADER_FIELDS.test(line)) continue;
      if (ORDER_FIELD.test(line)) continue;
      kept.push(line);
    }
    const text = kept.join("\n").trim();
    return text || String(answer || "");
  }

  function renderAnswer(host, answer) {
    host.innerHTML = AI.renderMarkdown(bodyOnly(answer));
  }

  async function run() {
    if (running) running.abort();
    const controller = new AbortController();
    running = controller;
    const pair = currentPair();
    const config = AI.config;

    dialogMarket.textContent = pair.market.label;
    dialogPair.textContent = pair.label;
    loading.hidden = false;
    loadingText.textContent = "正在汇总盘面…";
    copyButton.disabled = true;
    setState("loading");

    let snapshot;
    try {
      snapshot = await buildSnapshot(pair);
    } catch {
      snapshot = { at: Date.now(), market: pair.market.label, rows: [] };
    }
    if (running !== controller) return;
    if (!snapshot.rows.some(row => row.price !== null)) {
      running = undefined;
      loading.hidden = true;
      result.innerHTML = '<div class="ai-error-box">还没有收到行情，等价格刷新后再试。</div>';
      setState("idle");
      return;
    }

    loadingText.textContent = `${config.label} · ${config.modelName} 正在分析…`;
    try {
      const reply = await AI.complete({
        system: systemPrompt(),
        user: userPrompt(snapshot, pair),
        signal: controller.signal,
        maxTokens: 2600,
        temperature: 0.35,
        reasoningEffort: "low",
        onReasoning: () => {
          const next = `${config.modelName} 正在推理…`;
          if (loadingText.textContent !== next) loadingText.textContent = next;
        },
        onDelta: (chunk, full) => {
          text = full;
          loading.hidden = true;
          result.innerHTML = AI.renderMarkdown(bodyOnly(full));
          // 滚动交给对话框的滚动区，正文区域不再单独滚动。
          scrollHost.scrollTop = scrollHost.scrollHeight;
        },
      });
      if (running !== controller) return;
      const answer = reply.text;
      text = answer;
      renderAnswer(result, answer);
      if (reply.truncated) {
        const notice = document.createElement("p");
        notice.className = "ai-hint";
        notice.textContent = "输出达到长度上限，策略可能不完整。可点右上角重新分析，或换用更轻量的模型。";
        result.append(notice);
      }
      // 模型可能把某个具体交易对作为标的，价格过滤尽量对齐它。
      const named = /【标的】\s*([A-Z0-9]+)\s*\/\s*USDT/i.exec(answer);
      const namedSymbol = named ? `${named[1].toUpperCase()}USDT` : "";
      const reference =
        snapshot.rows.find(row => row.symbol === namedSymbol && row.price !== null)?.price ??
        snapshot.rows.find(row => row.price !== null)?.price;
      const parsed = AI.parseStrategy(answer, reference);
      renderVerdict(parsed);
      lastRunAt = Date.now();
      AI.remember(marketKey(), pair.symbol, { text: answer, summary: parsed, at: lastRunAt });
      showSummary({ summary: parsed, at: lastRunAt });
      setState("ready");
      source.textContent = `${config.label} · ${config.modelName} · ${stamp(lastRunAt)} 生成，仅供参考 (NFA)`;
    } catch (error) {
      if (error.name === "AbortError" || running !== controller) return;
      loading.hidden = true;
      const box = document.createElement("div");
      box.className = "ai-error-box";
      box.textContent = error.message || "分析失败";
      // 配置或连接类错误直接给出入口，省得用户去找齿轮。
      if (/API Key|接口地址|模型|无法连接|超时/.test(box.textContent)) {
        const fix = document.createElement("button");
        fix.type = "button";
        fix.className = "ai-btn ai-btn-outline ai-fix";
        fix.textContent = "去配置";
        fix.addEventListener("click", () => {
          // 设置在主界面，先把弹窗关掉，否则会被遮住。
          dialog.close();
          settingsHost.hidden = false;
          gearButton.setAttribute("aria-pressed", "true");
          settingsHost.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
        box.append(document.createElement("br"), fix);
      }
      result.replaceChildren(box);
      source.textContent = "⚠️ AI 生成内容仅供技术研究参考，不构成任何投资建议 (NFA)";
      setState("error");
    } finally {
      if (running === controller) {
        running = undefined;
        loading.hidden = true;
        copyButton.disabled = !text;
      }
    }
  }

  function clearStrategy() {
    text = "";
    result.innerHTML = "";
    levelHost.hidden = true;
    orderHost.hidden = true;
    orderList.replaceChildren();
    orderNote.textContent = "";
    source.textContent = "⚠️ AI 生成内容仅供技术研究参考，不构成任何投资建议 (NFA)";
  }

  function openDialog() {
    const pair = currentPair();
    dialogPair.textContent = pair.label;
    dialogMarket.textContent = pair.market.label;
    // 缓存里可能是另一个市场的结论，先清空再按当前市场填。
    const cached = AI.strategyFor(marketKey(), pair.symbol);
    if (cached) {
      text = cached.text;
      renderAnswer(result, cached.text);
      renderVerdict(cached.summary || AI.parseStrategy(cached.text, 0));
      source.textContent = `上次分析 ${stamp(cached.at)}，仅供参考 (NFA)`;
    } else {
      clearStrategy();
    }
    dialog.showModal();
    if (!cached || Date.now() - cached.at > 3 * 60_000) run();
  }

  function schedule() {
    clearInterval(autoTimer);
    if (!AI.autoEnabled()) return;
    autoTimer = setInterval(() => {
      if (running) return;
      if (Date.now() - lastRunAt < AI.interval() * 1000) return;
      if (Date.now() - lastAutoAttempt < TICK_MS) return;
      lastAutoAttempt = Date.now();
      run();
    }, TICK_MS);
  }

  function syncBadge() {
    const cached = AI.strategyFor(marketKey(), SUMMARY_SYMBOL);
    if (cached) {
      showSummary(cached);
      setState("ready");
    } else {
      badge.hidden = true;
      headline.textContent = "AI 策略";
      subline.textContent = "点开生成实时策略";
      setState("idle");
    }
  }

  /* ---------- 设置区 ---------- */

  const aiHost = document.createElement("div");
  const autoRow = document.createElement("div");
  aiHost.className = "ai-settings";
  autoRow.className = "ai-auto-row";
  settingsHost.append(aiHost, autoRow);

  const autoLabel = document.createElement("label");
  autoLabel.className = "ai-toggle";
  const autoBox = document.createElement("input");
  autoBox.type = "checkbox";
  autoBox.checked = AI.autoEnabled();
  const autoText = document.createElement("span");
  autoText.textContent = "自动更新策略";
  autoLabel.append(autoBox, autoText);

  const intervalSelect = document.createElement("select");
  intervalSelect.className = "ai-interval";
  intervalSelect.setAttribute("aria-label", "自动更新间隔");
  for (const minutes of [60, 300, 600, 1800]) {
    const item = document.createElement("option");
    item.value = String(minutes);
    item.textContent = minutes < 60 ? `每 ${minutes} 秒` : `每 ${minutes / 60} 分钟`;
    intervalSelect.append(item);
  }
  intervalSelect.value = String(AI.interval());
  autoRow.append(autoLabel, intervalSelect);

  autoBox.addEventListener("change", () => {
    AI.setAuto(autoBox.checked);
    schedule();
  });
  intervalSelect.addEventListener("change", () => {
    AI.setInterval(Number(intervalSelect.value));
    schedule();
  });

  AI.mountSettings(aiHost, { onChange: () => schedule() });

  gearButton.addEventListener("click", () => {
    settingsHost.hidden = !settingsHost.hidden;
    gearButton.setAttribute("aria-pressed", String(!settingsHost.hidden));
  });
  openButton.addEventListener("click", openDialog);
  refreshButton.addEventListener("click", () => {
    text = "";
    result.innerHTML = "";
    run();
  });
  copyButton.addEventListener("click", () => {
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      const original = copyButton.textContent;
      copyButton.textContent = "已复制";
      setTimeout(() => { copyButton.textContent = original; }, 1500);
    });
  });
  dialog.addEventListener("close", () => {
    if (!dialog.open && running) {
      running.abort();
      running = undefined;
      loading.hidden = true;
    }
  });
  for (const button of marketButtons) {
    button.addEventListener("click", () => {
      clearStrategy();
      syncBadge();
      schedule();
    });
  }

  syncBadge();
  schedule();
}
