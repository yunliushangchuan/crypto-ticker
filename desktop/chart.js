"use strict";

{
  const chart = Object.fromEntries([
    "dialog", "pair", "status", "interval", "range", "canvas", "placeholder", "message",
    "retry", "time", "price", "ohlc", "open", "high", "low", "close", "market", "live-label", "live-price",
    "live-change", "auto", "zoom-in", "zoom-out", "history",
  ].map(id => [id, document.getElementById("chart-" + id)]));
  const modeButtons = chart.dialog.querySelectorAll("[data-chart-mode]");
  const ctx = chart.canvas.getContext("2d");
  const minute = 60_000;
  const periods = { "1m": minute, "5m": 5 * minute, "15m": 15 * minute, "1h": 60 * minute, "4h": 240 * minute, "1d": 1440 * minute };
  const refreshMs = 5_000;
  const candleBatch = 240;
  const lineLimit = 1440;
  const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const date = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });
  const axisNumber = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 });
  let mode = "candles";
  let active;
  let cursor;
  let drag;
  let geometry;
  let frame;

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function queueDraw() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      drawChart();
    });
  }

  function attachChartButtons() {
    for (const [symbol, row] of rows) {
      if (row.element.querySelector(".chart-trigger")) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chart-trigger";
      button.setAttribute("aria-label", `查看 ${baseOf(symbol)}/USDT 走势图`);
      button.title = "查看 K 线和分时走势";
      button.addEventListener("click", () => {
        chart.pair.textContent = `${baseOf(symbol)}/USDT`;
        chart.dialog.showModal();
        selectSeries(symbol);
      });
      row.element.append(button);
    }
  }

  function stopSeries() {
    clearTimeout(active?.timer);
    if (aiAbortController) aiAbortController.abort();
    active = undefined;
    drag = undefined;
    geometry = undefined;
    chart.canvas.removeAttribute("data-dragging");
  }

  function selectSeries(symbol) {
    stopSeries();
    aiRawText = "";
    if (aiResult) aiResult.innerHTML = "";
    const line = mode === "line";
    active = {
      symbol,
      market: selectedMarket,
      line,
      interval: line ? "1m" : chart.interval.value,
      limit: line ? lineLimit : candleBatch,
      points: [],
      start: null,
      count: null,
      hasOlder: !line,
    };
    cursor = undefined;
    chart.history.hidden = true;
    chart.interval.hidden = line;
    chart.range.hidden = !line;
    chart.ohlc.hidden = line;
    chart.status.textContent = "";
    chart.status.dataset.error = "false";
    chart.market.textContent = active.market.label;
    updateLivePrice();
    showPlaceholder("正在加载行情…");
    updateViewControls();
    updateChart(active);
  }

  async function requestBars(series, options) {
    const data = await marketRequest("/klines", {
      symbol: series.symbol,
      interval: series.interval,
      ...options,
    }, 8000, series.market);
    return data.map(([time, open, high, low, close, volume]) => ({
      time, open: Number(open), high: Number(high), low: Number(low), close: Number(close), volume: Number(volume),
    }));
  }

  async function requestHistory(series) {
    if (!series.line) return requestBars(series, { limit: series.limit });
    // The API returns at most 1,000 bars. Fetch two adjacent 12-hour windows.
    const half = lineLimit / 2;
    const latest = await requestBars(series, { limit: half });
    if (active !== series || latest.length < half) return latest;
    const earlier = await requestBars(series, { limit: half, endTime: latest[0].time - 1 });
    return earlier.concat(latest);
  }

  async function updateChart(series) {
    if (active !== series || !chart.dialog.open) return;
    clearTimeout(series.timer);
    chart.retry.hidden = true;
    try {
      const last = series.points.at(-1);
      const step = periods[series.interval];
      const count = last ? Math.max(3, Math.ceil((Date.now() - last.time) / step) + 2) : Infinity;
      let data;
      if (count < Math.min(1000, series.limit)) {
        data = await requestBars(series, { startTime: last.time, limit: count });
      } else {
        data = await requestHistory(series);
      }
      if (active !== series || !chart.dialog.open) return;
      if (data.length) {
        if (last && data[0].time > last.time + step) {
          series.points = data;
          resetView();
          series.hasOlder = !series.line;
        } else {
          const before = series.points.findLastIndex(point => point.time < data[0].time) + 1;
          series.points = series.points.slice(0, before).concat(data);
        }
        if (series.line && series.points.length > lineLimit) {
          const removed = series.points.length - lineLimit;
          series.points = series.points.slice(removed);
          shiftViewport(series, -removed);
        }
      }
      chart.status.dataset.error = "false";
      chart.status.textContent = `更新 ${timeFormat.format(Date.now())}`;
      chart.placeholder.hidden = series.points.length > 0;
      if (!series.points.length) showPlaceholder("该交易对暂无行情数据", true);
    } catch {
      if (active !== series || !chart.dialog.open) return;
      chart.status.dataset.error = "true";
      chart.status.textContent = "更新失败";
      if (!series.points.length) showPlaceholder("暂时无法获取行情，请重试", true);
    }
    drawChart();
    series.timer = setTimeout(() => updateChart(series), refreshMs);
  }

  function shiftViewport(series, offset) {
    if (series.start !== null) series.start = Math.max(0, series.start + offset);
    if (drag) drag.start = Math.max(0, drag.start + offset);
  }

  async function loadOlder(series) {
    if (!series.hasOlder || series.loadingOlder || Date.now() < (series.historyRetryAt ?? 0)) return;
    series.loadingOlder = true;
    const before = series.points[0].time;
    chart.history.textContent = "正在加载更早 K 线…";
    chart.history.hidden = false;
    try {
      const data = await requestBars(series, { limit: candleBatch, endTime: before - 1 });
      if (active !== series || !chart.dialog.open) return;
      if (series.points[0].time === before) {
        const older = data.filter(point => point.time < before);
        series.points = older.concat(series.points);
        shiftViewport(series, older.length);
        series.hasOlder = older.length === candleBatch;
      }
      chart.history.hidden = true;
    } catch {
      if (active !== series || !chart.dialog.open) return;
      series.historyRetryAt = Date.now() + 5000;
      chart.history.textContent = "历史行情加载失败，稍后再拖动";
    } finally {
      series.loadingOlder = false;
      if (active === series) queueDraw();
    }
  }

  function showPlaceholder(message, canRetry = false) {
    chart.message.textContent = message;
    chart.retry.hidden = !canRetry;
    chart.placeholder.hidden = false;
    updateReadout();
  }

  function updateReadout(point) {
    const label = active?.line ? "分时价" : "收盘价";
    chart.time.textContent = point ? `${date.format(point.time)} ${clock.format(point.time)} · ${label}` : "—";
    chart.price.textContent = point ? formatPrice(point.close) : "—";
    for (const field of ["open", "high", "low", "close"]) {
      chart[field].textContent = point ? formatPrice(point[field]) : "—";
    }
  }

  function updateLivePrice() {
    if (!chart.dialog.open || !active) return;
    const quote = quotes.get(active.symbol);
    const stale = Boolean(quote?.price && (!navigator.onLine || Date.now() - quote.receivedAt > STALE_MS));
    const price = quote?.price ? formatPrice(quote.price) : "—";
    const label = stale ? "上次成交价" : "最新成交价";
    if (chart["live-price"].textContent !== price) chart["live-price"].textContent = price;
    if (chart["live-label"].textContent !== label) chart["live-label"].textContent = label;
    chart["live-price"].closest(".chart-live").dataset.stale = String(stale);
    const change = chart["live-change"];
    change.hidden = !Number.isFinite(quote?.change);
    if (!change.hidden) {
      const value = `${changeFormat.format(quote.change)}%`;
      if (change.textContent !== value) change.textContent = value;
      change.dataset.direction = quote.change > 0 ? "up" : quote.change < 0 ? "down" : "neutral";
    }
  }

  function viewport(series, width) {
    const length = series.points.length;
    const defaultCount = series.line ? length : clamp(Math.round((width - 66) / 6), 24, 100);
    const count = Math.min(series.count ?? defaultCount, length);
    const start = clamp(series.start ?? length - count, 0, length - count);
    return { count, start, from: Math.floor(start), to: Math.ceil(start + count) };
  }

  function updateViewControls() {
    const count = geometry?.count ?? 0;
    const total = active?.points.length ?? 0;
    chart.auto.disabled = !total;
    chart.auto.setAttribute("aria-pressed", String(active?.start === null && active?.count === null));
    chart["zoom-in"].disabled = !count || count <= minimumCount();
    chart["zoom-out"].disabled = !count || (count >= total && !active?.hasOlder);
  }

  function minimumCount() {
    return Math.min(active?.points.length ?? 0, active?.line ? 30 : 8);
  }

  function resetView() {
    if (!active) return;
    active.start = null;
    active.count = null;
    cursor = undefined;
    chart.history.hidden = true;
    queueDraw();
  }

  function drawChart() {
    if (!chart.dialog.open || !active) return;
    const { width, height } = chart.canvas.getBoundingClientRect();
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * scale);
    const pixelHeight = Math.round(height * scale);
    if (chart.canvas.width !== pixelWidth || chart.canvas.height !== pixelHeight) {
      chart.canvas.width = pixelWidth;
      chart.canvas.height = pixelHeight;
    }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const { points, line, interval } = active;
    if (!points.length) {
      geometry = undefined;
      updateViewControls();
      updateReadout();
      return;
    }

    const visible = viewport(active, width);
    const displayed = points.slice(visible.from, visible.to);
    let low = Math.min(...displayed.map(point => line ? point.close : point.low));
    let high = Math.max(...displayed.map(point => line ? point.close : point.high));
    const pad = (high - low) * 0.07 || high * 0.001;
    low = Math.max(0, low - pad);
    high += pad;
    const ticks = Array.from({ length: 5 }, (_, index) => axisNumber.format(high - index * (high - low) / 4));
    ctx.font = "11px 'Segoe UI', sans-serif";
    const left = 8;
    const right = width - Math.max(54, ...ticks.map(text => ctx.measureText(text).width + 16));
    const top = 12;
    const bottom = height - 26;
    const plotWidth = right - left;
    const plotHeight = bottom - top;
    if (plotWidth <= 0 || plotHeight <= 0) return;
    const spacing = plotWidth / visible.count;
    const x = index => left + (index - visible.start + 0.5) * spacing;
    const y = price => bottom - (price - low) * plotHeight / (high - low);
    geometry = { ...visible, spacing, left, right, top, bottom };
    updateViewControls();

    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 1;
    for (const [index, tick] of ticks.entries()) {
      const level = top + index * plotHeight / 4;
      ctx.strokeStyle = "#eeeae2";
      ctx.beginPath();
      ctx.moveTo(left, level);
      ctx.lineTo(right, level);
      ctx.stroke();
      ctx.fillStyle = "#6f6c64";
      ctx.fillText(tick, right + 5, level);
    }
    const span = displayed.at(-1).time - displayed[0].time;
    ctx.fillStyle = "#6f6c64";
    for (const ratio of [0, 0.5, 1]) {
      const index = visible.from + Math.round((displayed.length - 1) * ratio);
      const timestamp = points[index].time;
      const day = date.format(timestamp);
      const time = clock.format(timestamp);
      const label = interval === "1d" || span > 3 * 1440 * minute ? day : span > 1440 * minute ? `${day} ${time}` : time;
      ctx.textAlign = ratio === 0 ? "left" : ratio === 1 ? "right" : "center";
      ctx.fillText(label, left + plotWidth * ratio, bottom + 13);
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, plotWidth, plotHeight);
    ctx.clip();
    if (line) {
      ctx.beginPath();
      ctx.moveTo(x(visible.from), y(displayed[0].close));
      for (const [index, point] of displayed.entries()) ctx.lineTo(x(visible.from + index), y(point.close));
      const futures = active.market === MARKETS.futures;
      ctx.strokeStyle = futures ? "#987236" : "#29815d";
      ctx.lineWidth = 1.6;
      ctx.stroke();
      const fill = ctx.createLinearGradient(0, top, 0, bottom);
      fill.addColorStop(0, futures ? "#c7a06436" : "#52ad802e");
      fill.addColorStop(1, futures ? "#c7a06405" : "#52ad8004");
      ctx.lineTo(x(visible.to - 1), bottom);
      ctx.lineTo(x(visible.from), bottom);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    } else {
      const candleWidth = Math.max(1, Math.min(22, spacing * 0.68));
      for (const [index, point] of displayed.entries()) {
        const center = x(visible.from + index);
        const open = y(point.open);
        const close = y(point.close);
        ctx.fillStyle = point.close >= point.open ? "#368c65" : "#ce5e60";
        ctx.fillRect(center - 0.5, y(point.high), 1, Math.max(1, y(point.low) - y(point.high)));
        ctx.fillRect(center - candleWidth / 2, Math.min(open, close), candleWidth, Math.max(1, Math.abs(close - open)));
      }
    }
    ctx.restore();

    const index = cursor ? displayed.findIndex(point => point.time === cursor.time) : -1;
    const selected = displayed[index];
    if (selected) {
      const center = clamp(x(visible.from + index), left, right);
      const closeLevel = y(selected.close);
      const level = cursor.fraction === undefined ? closeLevel : top + cursor.fraction * plotHeight;
      const crosshairPrice = high - (level - top) * (high - low) / plotHeight;
      ctx.lineWidth = 1;
      ctx.strokeStyle = "#958a78";
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(center, top);
      ctx.lineTo(center, bottom);
      ctx.moveTo(left, level);
      ctx.lineTo(right, level);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(center, closeLevel, 3, 0, Math.PI * 2);
      ctx.fillStyle = "#655747";
      ctx.fill();
      drawLabel(axisNumber.format(crosshairPrice), right + 4, level, width);
      const timeLabel = `${date.format(selected.time)} ${clock.format(selected.time)}`;
      const timeLeft = clamp(center - ctx.measureText(timeLabel).width / 2 - 5, 0, right - ctx.measureText(timeLabel).width - 10);
      drawLabel(timeLabel, timeLeft, bottom + 13, width);
    }
    updateReadout(selected ?? displayed.at(-1));
  }

  function drawLabel(text, left, center, width) {
    const labelWidth = ctx.measureText(text).width + 10;
    const start = clamp(left, 0, width - labelWidth);
    ctx.beginPath();
    ctx.roundRect(start, center - 9, labelWidth, 18, 4);
    ctx.fillStyle = "#3f3930";
    ctx.fill();
    ctx.textAlign = "left";
    ctx.fillStyle = "#fffdf8";
    ctx.fillText(text, start + 5, center);
  }

  function setViewport(start, count) {
    const length = active.points.length;
    active.count = clamp(count, minimumCount(), length);
    active.start = clamp(start, 0, length - active.count);
    cursor = undefined;
    if (active.start < 18) loadOlder(active);
    queueDraw();
  }

  function zoom(factor, anchor = 0.5) {
    if (!geometry || !active?.points.length) return;
    const { width } = chart.canvas.getBoundingClientRect();
    const { start, count } = viewport(active, width);
    const next = clamp(Math.round(count * factor), minimumCount(), active.points.length);
    if (next === count) {
      if (factor > 1 && start < 18) loadOlder(active);
      return;
    }
    setViewport(start + (count - next) * anchor, next);
  }

  function moveCursor(event) {
    if (!geometry || !active?.points.length) return;
    if (drag?.id === event.pointerId) {
      const distance = event.clientX - drag.x;
      if (Math.abs(distance) >= 3 || drag.moved) {
        drag.moved = true;
        chart.canvas.dataset.dragging = "true";
        setViewport(drag.start - distance / drag.spacing, drag.count);
        return;
      }
    }
    const { left, right, top, bottom, start, spacing, from, to } = geometry;
    const bounds = chart.canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    if (x >= left && x <= right && y >= top && y <= bottom) {
      const index = clamp(Math.floor(start + (x - left) / spacing), from, to - 1);
      cursor = { time: active.points[index].time, fraction: (y - top) / (bottom - top) };
    } else {
      cursor = undefined;
    }
    queueDraw();
  }

  for (const button of modeButtons) {
    button.addEventListener("click", () => {
      if (!active || mode === button.dataset.chartMode) return;
      mode = button.dataset.chartMode;
      for (const control of modeButtons) control.setAttribute("aria-pressed", String(control === button));
      selectSeries(active.symbol);
    });
  }
  chart.interval.addEventListener("change", () => {
    if (active) selectSeries(active.symbol);
  });
  chart.retry.addEventListener("click", () => {
    if (active) {
      showPlaceholder("正在加载行情…");
      updateChart(active);
    }
  });
  chart.dialog.addEventListener("close", () => {
    if (!chart.dialog.open) {
      stopSeries();
      if (aiPanel) aiPanel.hidden = true;
    }
  });
  chart.auto.addEventListener("click", resetView);
  chart["zoom-in"].addEventListener("click", () => zoom(0.8, active?.start === null ? 1 : 0.5));
  chart["zoom-out"].addEventListener("click", () => zoom(1.25, active?.start === null ? 1 : 0.5));
  chart.canvas.addEventListener("wheel", event => {
    if (!geometry || !event.deltaY) return;
    event.preventDefault();
    const x = event.clientX - chart.canvas.getBoundingClientRect().left;
    const anchor = clamp((x - geometry.left) / (geometry.right - geometry.left), 0, 1);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 160 : 1;
    zoom(Math.exp(clamp(event.deltaY * unit, -300, 300) / 360), anchor);
  }, { passive: false });
  chart.canvas.addEventListener("pointermove", moveCursor);
  chart.canvas.addEventListener("pointerdown", event => {
    if (!geometry || event.button !== 0 || !event.isPrimary) return;
    drag = { id: event.pointerId, x: event.clientX, start: geometry.start, spacing: geometry.spacing, count: geometry.count, moved: false };
    chart.canvas.setPointerCapture(event.pointerId);
    moveCursor(event);
  });
  chart.canvas.addEventListener("lostpointercapture", () => {
    drag = undefined;
    chart.canvas.removeAttribute("data-dragging");
  });
  chart.canvas.addEventListener("pointerleave", () => {
    if (drag) return;
    cursor = undefined;
    queueDraw();
  });
  chart.canvas.addEventListener("keydown", event => {
    if (!active?.points.length || !geometry) return;
    if (event.key === "Home") {
      event.preventDefault();
      resetView();
      return;
    }
    if (event.key === "+" || event.key === "-") {
      event.preventDefault();
      zoom(event.key === "+" ? 0.8 : 1.25);
      return;
    }
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const selected = cursor ? active.points.findIndex(point => point.time === cursor.time) : -1;
    const start = selected < 0 ? geometry.to - 1 : selected;
    const next = clamp(start + (event.key === "ArrowLeft" ? -1 : 1), 0, active.points.length - 1);
    if (next < geometry.from) setViewport(next, geometry.count);
    if (next >= geometry.to) setViewport(next - geometry.count + 1, geometry.count);
    cursor = { time: active.points[next].time };
    queueDraw();
  });
  window.addEventListener("quotesupdated", updateLivePrice);
  new ResizeObserver(queueDraw).observe(chart.canvas);
  new MutationObserver(attachChartButtons).observe(ui.quotes, { childList: true });
  // --- AI 盘面诊断 ---
  const aiBtn = document.getElementById("chart-ai-btn");
  const aiPanel = document.getElementById("chart-ai-panel");
  const aiPanelClose = document.getElementById("ai-panel-close");
  const aiSettingsToggle = document.getElementById("ai-settings-toggle");
  const aiSettingsCard = document.getElementById("ai-settings-card");
  const aiSettingsHost = document.getElementById("ai-settings-host");
  const aiModelTag = document.getElementById("ai-model-tag");
  const aiModeButtons = aiPanel ? aiPanel.querySelectorAll(".ai-mode-btn") : [];
  const aiLoading = document.getElementById("ai-loading");
  const aiLoadingText = document.getElementById("ai-loading-text");
  const aiResult = document.getElementById("ai-result");
  const aiCopyBtn = document.getElementById("ai-copy-btn");
  const aiRunBtn = document.getElementById("ai-run-btn");

  let aiAbortController;
  let aiCurrentMode = "comprehensive";
  let aiRawText = "";

  function initAiTag() {
    const config = AI.config;
    if (aiModelTag) aiModelTag.textContent = config.modelName || config.label;
  }

  function getSystemPrompt(mode) {
    if (mode === "levels") {
      return "你是一位资深的加密货币技术分析师。请专注于根据提供的最新 K 线价格与波动数据，测算关键的价格支撑阻力位及交易点位。\n"
        + "输出要求：\n"
        + "1. 【第一/第二阻力位 (R1/R2)】：给出具体价格数值与技术依据（如近期高点、密集成交区）；\n"
        + "2. 【第一/第二支撑位 (S1/S2)】：给出具体价格数值与技术依据（如近期低点、起涨点）；\n"
        + "3. 【关键强弱分水岭】：多空攻防核心价格；\n"
        + "4. 【防守策略】：突破或跌破关键位时的止损/仓位纪律。\n"
        + "语言极简明确，文末附带 NFA 免责声明。";
    }
    if (mode === "risk") {
      return "你是一位专门负责风险控制的加密货币量化研究员。请从防守与风控视角审视当前的盘面与 K 线表现。\n"
        + "输出要求：\n"
        + "1. 【波动与极端行情风险】：分析近 24 小时振幅与短线急涨/急跌后的潜在回调/插针风险；\n"
        + "2. 【假突破与流动性风险】：观察近期是否在阻力/支撑位出现长上影或长下影，是否存在诱多/诱空嫌疑；\n"
        + "3. 【仓位与杠杆防守要点】：针对合约/现货市场的杠杆仓位控制建议；\n"
        + "4. 【风控执行清单】：列出 3 条当前不可忽视的操作纪律。\n"
        + "客观严厉，警示风险。文末附带 NFA 免责声明。";
    }
    return "你是一位资深、严谨、客观的加密货币技术分析与量化盘面解读专家。\n"
      + "请根据提供的实时盘面数据及最新 K 线历史，进行技术面梳理与多空力量评估。\n"
      + "输出要求：\n"
      + "1. 【趋势与形态】：简述当前多空态势、均线及 K 线形态特征；\n"
      + "2. 【关键价格区间】：推算当前最具参考意义的 2 个支撑位（Support）和 2 个阻力位（Resistance）；\n"
      + "3. 【量能与指标提示】：根据成交量与走势观察是否有背离、缩量整理或放量突破迹象；\n"
      + "4. 【策略与风控推演】：提供客观的进场观察点位、盈亏比逻辑及止损考量（严禁给出直接买卖指令）。\n"
      + "要求简明精炼（300字以内），排版清晰。文末必须包含 NFA 免责声明。";
  }

  function getUserPrompt(series) {
    const symbol = baseOf(series.symbol) + "/USDT";
    const quote = quotes.get(series.symbol);
    const currentPrice = quote && Number.isFinite(quote.price)
      ? formatPrice(quote.price)
      : (series.points.length ? formatPrice(series.points.at(-1).close) : "—");
    const change = Number.isFinite(quote?.change) ? `${changeFormat.format(quote.change)}%` : "—";
    const intervalLabel = series.line ? "分时 (1m)" : (chart.interval.options[chart.interval.selectedIndex]?.text || series.interval);
    const candles = series.points.slice(-24).map(point => {
      const time = `${String(new Date(point.time).getHours()).padStart(2, "0")}:${String(new Date(point.time).getMinutes()).padStart(2, "0")}`;
      return `[${time}] 开:${point.open} 高:${point.high} 低:${point.low} 收:${point.close}${point.volume ? ` 量:${Math.round(point.volume)}` : ""}`;
    }).join("\n");
    return `【标的资产】: ${symbol} (Binance ${series.market.label})\n`
      + `【最新成交价】: ${currentPrice} USDT\n`
      + `【24小时涨跌幅】: ${change}\n`
      + `【分析周期】: ${intervalLabel}\n`
      + `【近 ${series.points.slice(-24).length} 根 K 线明细 (开高低收量)】:\n${candles}\n\n`
      + "请基于上述盘面数据生成技术诊断分析。";
  }

  function setAiBusy(busy, message) {
    aiRunBtn.disabled = busy;
    aiRunBtn.textContent = busy ? "分析中…" : "重新分析";
    aiLoading.hidden = !busy;
    if (busy && message) aiLoadingText.textContent = message;
  }

  async function runAiDiagnosis() {
    if (!active || !active.points.length) {
      aiResult.innerHTML = '<div class="ai-error-box">请等待 K 线数据加载完成再进行诊断。</div>';
      return;
    }
    if (aiAbortController) aiAbortController.abort();
    const controller = new AbortController();
    aiAbortController = controller;

    const config = AI.config;
    initAiTag();
    aiRawText = "";
    aiResult.innerHTML = "";
    setAiBusy(true, `${config.label} · ${config.modelName} 正在分析盘面…`);

    try {
      const reply = await AI.complete({
        system: getSystemPrompt(aiCurrentMode),
        user: getUserPrompt(active),
        signal: controller.signal,
        maxTokens: 2600,
        temperature: 0.3,
        reasoningEffort: 'low',
        onDelta: (chunk, full) => {
          if (aiAbortController !== controller || controller.signal.aborted) return;
          aiRawText = full;
          aiLoading.hidden = true;
          aiResult.innerHTML = AI.renderMarkdown(full);
          aiResult.scrollTop = aiResult.scrollHeight;
        },
      });
      if (aiAbortController !== controller || controller.signal.aborted) return;
      aiRawText = reply.text;
      aiResult.innerHTML = AI.renderMarkdown(reply.text);
      if (reply.truncated) {
        const notice = document.createElement("p");
        notice.className = "ai-hint";
        notice.textContent = "输出达到长度上限，诊断内容可能不完整。";
        aiResult.append(notice);
      }
    } catch (error) {
      if (error.name === "AbortError" || aiAbortController !== controller) return;
      aiResult.innerHTML = `<div class="ai-error-box">${AI.escapeHtml(error.message || "请求发生未知异常")}</div>`;
    } finally {
      if (aiAbortController === controller) setAiBusy(false);
    }
  }

  if (aiBtn && aiPanel) {
    const settings = AI.mountSettings(aiSettingsHost, { onChange: initAiTag });
    initAiTag();

    aiBtn.addEventListener("click", () => {
      aiPanel.hidden = !aiPanel.hidden;
      if (!aiPanel.hidden && !aiRawText) runAiDiagnosis();
    });

    aiPanelClose.addEventListener("click", () => {
      aiPanel.hidden = true;
      if (aiAbortController) aiAbortController.abort();
    });

    aiSettingsToggle.addEventListener("click", () => {
      aiSettingsCard.hidden = !aiSettingsCard.hidden;
      if (!aiSettingsCard.hidden) settings.rebuild();
    });

    for (const button of aiModeButtons) {
      button.addEventListener("click", () => {
        aiCurrentMode = button.dataset.mode;
        for (const other of aiModeButtons) other.setAttribute("aria-pressed", String(other === button));
        runAiDiagnosis();
      });
    }

    aiRunBtn.addEventListener("click", runAiDiagnosis);

    aiCopyBtn.addEventListener("click", () => {
      if (!aiRawText) return;
      navigator.clipboard.writeText(aiRawText).then(() => {
        const original = aiCopyBtn.textContent;
        aiCopyBtn.textContent = "已复制";
        setTimeout(() => { aiCopyBtn.textContent = original; }, 1500);
      });
    });
  }

  attachChartButtons();
}
