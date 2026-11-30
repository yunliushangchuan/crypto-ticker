"use strict";

const MARKETS = {
  spot: {
    label: "现货",
    rest: "https://data-api.binance.vision/api/v3",
    stream: "wss://data-stream.binance.vision/stream?streams=",
    storage: "spot-ticker-watchlist-v1",
    instruments: { symbolStatus: "TRADING", showPermissionSets: "false", permissions: "SPOT" },
    supports: item => item.isSpotTradingAllowed,
  },
  futures: {
    label: "USDT 永续",
    rest: "https://www.binance.com/fapi/v1",
    restFallback: "https://www.binance.info/fapi/v1",
    stream: "wss://fstream.binance.com/market/stream?streams=",
    streamFallback: "wss://fstream.binance.info/market/stream?streams=",
    storage: "futures-ticker-watchlist-v1",
    instruments: {},
    supports: item => item.contractType === "PERPETUAL" && item.marginAsset === "USDT",
  },
};
const MARKET_KEY = "ticker-market-v1";
const DEFAULT_PAIRS = ["BTCUSDT", "ETHUSDT"];
const POPULAR = ["SOL", "BNB", "XRP", "DOGE", "ADA", "TRX", "LINK", "AVAX", "SUI", "LTC"];
const MAX_PAIRS = 20;
const POLL_MS = 1_000;
const STREAM_FRESH_MS = 3_500;
const STALE_MS = 30_000;
const ui = Object.fromEntries([
  "quotes", "quote-template", "status", "updated", "open-picker", "picker",
  "search", "results", "picker-caption", "retry-catalog", "notice", "market-label", "picker-market",
].map(id => [id, document.getElementById(id)]));
const marketButtons = document.querySelectorAll("[data-market-choice]");
const priceFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 8 });
const smallPriceFormat = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 5 });
const changeFormat = new Intl.NumberFormat("en-US", { signDisplay: "exceptZero", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

let selectedMarket = MARKETS[readPreference(MARKET_KEY) === "futures" ? "futures" : "spot"];
let pairs = readWatchlist();
let feed;
const catalogs = new Map(Object.values(MARKETS).map(market => [market, { pairs: [], state: "idle", loadedAt: 0 }]));
const quotes = new Map();
const rows = new Map();
const dirtyQuotes = new Set();
const restRoutes = new Map();
const streamRoutes = new Map();

function baseOf(symbol) {
  return symbol.slice(0, -4);
}

function formatPrice(price) {
  return (price < 0.0001 ? smallPriceFormat : priceFormat).format(price);
}

function readPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function readWatchlist() {
  try {
    const saved = JSON.parse(readPreference(selectedMarket.storage));
    if (Array.isArray(saved)) {
      const valid = saved.filter(symbol => typeof symbol === "string" && /^[\p{L}\p{N}]{1,25}USDT$/u.test(symbol));
      return [...new Set([...DEFAULT_PAIRS, ...valid])].slice(0, MAX_PAIRS);
    }
  } catch {
    // The widget still works if browser storage is unavailable.
  }
  return [...DEFAULT_PAIRS];
}

function setWatchlist(next) {
  pairs = next;
  try {
    localStorage.setItem(selectedMarket.storage, JSON.stringify(pairs));
  } catch {
    ui.notice.textContent = "浏览器存储不可用，自选仅在当前页面保留。";
  }
  renderWatchlist();
  startFeed();
}

function renderMarket() {
  document.body.dataset.market = selectedMarket === MARKETS.futures ? "futures" : "spot";
  ui["market-label"].textContent = `Binance · ${selectedMarket.label}`;
  ui["picker-market"].textContent = selectedMarket.label;
  for (const button of marketButtons) {
    button.setAttribute("aria-pressed", String(MARKETS[button.dataset.marketChoice] === selectedMarket));
  }
}

function switchMarket(key) {
  const next = MARKETS[key];
  if (next === selectedMarket) return;
  selectedMarket = next;
  try { localStorage.setItem(MARKET_KEY, key); } catch {}
  pairs = readWatchlist();
  quotes.clear();
  rows.clear();
  dirtyQuotes.clear();
  ui.quotes.replaceChildren();
  renderMarket();
  renderWatchlist();
  startFeed();
}

function renderWatchlist() {
  for (const [symbol, row] of rows) {
    if (pairs.includes(symbol)) continue;
    row.element.remove();
    rows.delete(symbol);
    quotes.delete(symbol);
  }
  for (const symbol of pairs) {
    if (rows.has(symbol)) continue;
    const element = ui["quote-template"].content.firstElementChild.cloneNode(true);
    const base = baseOf(symbol);
    const icon = element.querySelector(".coin-icon");
    icon.dataset.coin = base;
    icon.textContent = { BTC: "₿", ETH: "♦" }[base] || base[0];
    element.querySelector(".base").textContent = base;
    const remove = element.querySelector(".remove");
    remove.hidden = DEFAULT_PAIRS.includes(symbol);
    remove.setAttribute("aria-label", `移除 ${base}/USDT`);
    remove.addEventListener("click", () => {
      setWatchlist(pairs.filter(pair => pair !== symbol));
      ui["open-picker"].focus();
      ui.notice.textContent = `已移除 ${base}/USDT`;
    });
    rows.set(symbol, { element, price: element.querySelector(".price"), change: element.querySelector(".change") });
    ui.quotes.append(element);
  }
  ui["open-picker"].disabled = pairs.length >= MAX_PAIRS;
  ui["open-picker"].lastChild.textContent = pairs.length >= MAX_PAIRS ? " 已达 20 个交易对上限" : " 添加自选";
  renderStatus();
}

function updateQuote(symbol, lastPrice, lastId, marketTime, source, changePercent) {
  if (!rows.has(symbol)) return;
  const price = Number(lastPrice);
  const timestamp = Number(marketTime);
  const tradeId = Number(lastId);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(timestamp) || !Number.isSafeInteger(tradeId)) return;
  const now = Date.now();
  const quote = quotes.get(symbol) ?? {};
  const change = Number(changePercent);
  if (Number.isFinite(change) && timestamp >= (quote.changeAt ?? 0)) {
    quote.change = change;
    quote.changeAt = timestamp;
  }
  // The trade stream, rolling ticker and HTTP snapshot can arrive out of order.
  if (tradeId >= (quote.tradeId ?? -1)) {
    if (source === "stream") quote.streamAt = now;
    if (tradeId !== quote.tradeId || timestamp > (quote.timestamp ?? 0)) {
      quote.tradeId = tradeId;
      quote.timestamp = Math.max(timestamp, quote.timestamp ?? 0);
      quote.receivedAt = now;
      quote.price = price;
    }
    quote.unavailable = false;
  }
  quotes.set(symbol, quote);
  dirtyQuotes.add(symbol);
}

function markUnavailable(symbol) {
  quotes.set(symbol, { unavailable: true, checkedAt: Date.now() });
  dirtyQuotes.add(symbol);
}

function flushQuotes() {
  for (const symbol of dirtyQuotes) {
    const row = rows.get(symbol);
    const quote = quotes.get(symbol);
    if (!row || !quote) continue;
    const price = quote.unavailable ? "暂不可用" : formatPrice(quote.price);
    const change = quote.change;
    const changeText = change === undefined ? "—" : `${changeFormat.format(change)}%`;
    if (row.price.textContent !== price) row.price.textContent = price;
    if (row.change.textContent !== changeText) row.change.textContent = changeText;
    row.change.dataset.direction = change > 0 ? "up" : change < 0 ? "down" : "neutral";
  }
  dirtyQuotes.clear();
  renderStatus();
  window.dispatchEvent(new Event("quotesupdated"));
}

function renderStatus() {
  const now = Date.now();
  const online = navigator.onLine;
  let fresh = 0;
  let streaming = 0;
  let unavailable = 0;
  let lastUpdated = 0;
  for (const [symbol, row] of rows) {
    const quote = quotes.get(symbol);
    const receivedAt = quote?.receivedAt ?? 0;
    const current = online && receivedAt > now - STALE_MS;
    row.element.dataset.stale = String(Boolean(receivedAt && !current));
    row.price.title = receivedAt && !current ? "上次收到的价格，等待更新" : "";
    lastUpdated = Math.max(lastUpdated, quote?.timestamp ?? 0);
    if (current) fresh++;
    if (current && quote.streamAt > now - STREAM_FRESH_MS) streaming++;
    if (quote?.unavailable) unavailable++;
  }

  let state = "waiting";
  let label = "连接中";
  if (!online) {
    state = "offline";
    label = "网络离线";
  } else if (fresh && fresh + unavailable === pairs.length) {
    const live = streaming === fresh && feed?.socket?.readyState === WebSocket.OPEN;
    state = live ? "live" : feed?.pollFailed ? "waiting" : "poll";
    label = live ? "实时 · 1 秒" : feed?.pollFailed ? "行情重连中" : "备用 · 1 秒";
  } else if (fresh) {
    label = "部分行情待更新";
  } else if (lastUpdated || feed?.pollFailed) {
    label = "等待重连";
  }

  if (ui.status.dataset.state !== state) ui.status.dataset.state = state;
  if (ui.status.textContent !== label) ui.status.textContent = label;
  const updated = lastUpdated ? `${fresh ? "更新" : "上次更新"} ${timeFormat.format(lastUpdated)}` : "等待行情";
  if (ui.updated.textContent !== updated) ui.updated.textContent = updated;
}

async function marketRequest(path, params, timeout, market = selectedMarket) {
  const preferred = restRoutes.get(market) ?? market.rest;
  const routes = [...new Set([preferred, market.rest, market.restFallback].filter(Boolean))];
  const deadline = Date.now() + timeout;
  let lastError;
  for (const [index, route] of routes.entries()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const url = new URL(route + path);
    url.search = new URLSearchParams(params);
    try {
      const response = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(Math.max(1, Math.floor(remaining / (routes.length - index)))),
      });
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (!response.ok) error.status = response.status;
        throw error;
      }
      if (!response.ok) {
        throw Object.assign(new Error("行情接口请求失败"), { code: data.code, status: response.status });
      }
      if (!data || typeof data !== "object" || (!Array.isArray(data) && Number(data.code) < 0)) {
        throw new Error("行情接口返回了无效数据");
      }
      restRoutes.set(market, route);
      return data;
    } catch (error) {
      // Invalid symbols, access restrictions and rate limits apply to the market, not a route.
      if (error.status >= 400 && error.status < 500) throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error("行情接口请求超时");
}

async function fetchQuotes(symbols, market) {
  if (market === MARKETS.futures) {
    const results = await Promise.all(symbols.map(async symbol => {
      try {
        return await marketRequest("/ticker/24hr", { symbol }, 7000, market);
      } catch (error) {
        if (error.code !== -1121) throw error;
        return null;
      }
    }));
    return results.filter(Boolean);
  }
  try {
    const data = await marketRequest("/ticker/24hr", {
      symbols: JSON.stringify(symbols),
      symbolStatus: "TRADING",
    }, 7000, market);
    return data;
  } catch (error) {
    if (error.code !== -1121 && error.code !== -1220) throw error;
    // A delisted or suspended symbol should not prevent other prices from loading.
    if (symbols.length === 1) return [];
    const results = await Promise.all(symbols.map(symbol => fetchQuotes([symbol], market)));
    return results.flat();
  }
}

function startFeed() {
  if (feed) {
    clearTimeout(feed.pollTimer);
    clearTimeout(feed.reconnectTimer);
    clearInterval(feed.socketTimer);
    feed.socket?.close();
  }
  const session = { market: selectedMarket, pairs: [...pairs], retryMs: 1000, pollRetryMs: 0, pollFailed: false };
  feed = session;
  if (navigator.onLine) {
    connectStream(session);
    pollQuotes(session);
  }
  renderStatus();
}

function connectStream(session) {
  if (feed !== session || !navigator.onLine) return;
  const streams = session.pairs.flatMap(symbol => {
    const lower = symbol.toLowerCase();
    return [`${lower}@aggTrade`, `${lower}@ticker`];
  }).join("/");
  const route = streamRoutes.get(session.market) ?? session.market.stream;
  const socket = new WebSocket(route + streams);
  session.socket = socket;
  let lastMessageAt = 0;
  session.socketTimer = setInterval(() => {
    if (!lastMessageAt || Date.now() - lastMessageAt >= 10_000) socket.close();
  }, 5_000);

  socket.addEventListener("message", event => {
    if (feed !== session || session.socket !== socket) return;
    const { data } = JSON.parse(event.data);
    if (!data || !rows.has(data.s)) return;
    lastMessageAt = Date.now();
    streamRoutes.set(session.market, route);
    session.retryMs = 1000;
    if (data.e === "aggTrade") updateQuote(data.s, data.p, data.l, data.T, "stream");
    if (data.e === "24hrTicker") updateQuote(data.s, data.c, data.L, data.C, "stream", data.P);
  });

  socket.addEventListener("close", () => {
    if (feed !== session || session.socket !== socket) return;
    clearInterval(session.socketTimer);
    if (!lastMessageAt && session.market.streamFallback) {
      streamRoutes.set(session.market,
        route === session.market.stream ? session.market.streamFallback : session.market.stream);
    }
    session.reconnectTimer = setTimeout(() => connectStream(session), session.retryMs);
    session.retryMs = Math.min(30_000, session.retryMs * 2);
    renderStatus();
  });
}

async function pollQuotes(session) {
  const now = Date.now();
  const open = session.socket?.readyState === WebSocket.OPEN;
  const needed = session.pairs.filter(symbol => {
    const quote = quotes.get(symbol);
    if (quote?.unavailable) return now - quote.checkedAt >= 60_000;
    return !open || (quote?.streamAt ?? 0) < now - STREAM_FRESH_MS;
  });
  if (needed.length) {
    try {
      const data = await fetchQuotes(needed, session.market);
      if (feed !== session) return;
      for (const ticker of data) {
        updateQuote(ticker.symbol, ticker.lastPrice, ticker.lastId, ticker.closeTime, "poll", ticker.priceChangePercent);
      }
      const returned = new Set(data.map(ticker => ticker.symbol));
      for (const symbol of needed) {
        if (!returned.has(symbol) && (quotes.get(symbol)?.streamAt ?? 0) < now) markUnavailable(symbol);
      }
      session.pollFailed = false;
      session.pollRetryMs = 0;
    } catch (error) {
      if (feed !== session) return;
      session.pollFailed = true;
      session.pollRetryMs = [418, 429].includes(error.status)
        ? 60_000
        : Math.min(30_000, Math.max(2_000, session.pollRetryMs * 2));
    }
  }
  const wait = Math.max(250, POLL_MS - (Date.now() - now), session.pollRetryMs);
  session.pollTimer = setTimeout(() => pollQuotes(session), wait);
}

function renderPicker() {
  if (!ui.picker.open) return;
  const catalog = catalogs.get(selectedMarket);
  ui.results.replaceChildren();
  ui["retry-catalog"].hidden = catalog.state !== "failed";
  if (catalog.state === "loading" && !catalog.pairs.length) {
    ui["picker-caption"].textContent = "正在加载交易对…";
    return;
  }
  if (catalog.state === "failed" && !catalog.pairs.length) {
    ui["picker-caption"].textContent = "交易对加载失败，请重试。";
    return;
  }

  const query = ui.search.value.toUpperCase().replace(/[\s/_-]/g, "");
  const available = catalog.pairs.filter(symbol => !pairs.includes(symbol) && symbol.includes(query));
  if (query) {
    const score = symbol => {
      if (symbol === query || baseOf(symbol) === query) return 0;
      return symbol.startsWith(query) ? 1 : 2;
    };
    available.sort((a, b) => score(a) - score(b));
  }
  ui["picker-caption"].textContent = available.length
    ? (query ? `找到 ${available.length} 个交易对` : "搜索币种代码，或从下方选择")
    : "没有匹配且尚未添加的交易对。";
  for (const symbol of available.slice(0, 40)) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    const name = document.createElement("strong");
    const action = document.createElement("small");
    button.type = "button";
    button.className = "result";
    name.textContent = `${baseOf(symbol)} / USDT`;
    action.textContent = "+ 添加";
    button.append(name, action);
    button.addEventListener("click", () => {
      if (pairs.includes(symbol) || pairs.length >= MAX_PAIRS) return;
      setWatchlist([...pairs, symbol]);
      ui.picker.close();
      ui.notice.textContent = `已添加 ${baseOf(symbol)}/USDT`;
    });
    li.append(button);
    ui.results.append(li);
  }
}

async function loadCatalog() {
  const market = selectedMarket;
  const catalog = catalogs.get(market);
  if (catalog.state === "loading" || Date.now() - catalog.loadedAt < 300_000) return;
  catalog.state = "loading";
  renderPicker();
  try {
    const data = await marketRequest("/exchangeInfo", market.instruments, 15_000, market);
    const symbols = data.symbols
      .filter(item => item.status === "TRADING" && item.quoteAsset === "USDT" && market.supports(item))
      .map(item => item.symbol)
      .sort((a, b) => a.localeCompare(b));
    const preferred = POPULAR.map(base => base + "USDT").filter(symbol => symbols.includes(symbol));
    catalog.pairs = [...new Set([...preferred, ...symbols])];
    catalog.loadedAt = Date.now();
    catalog.state = "ready";
  } catch {
    catalog.state = "failed";
  }
  if (market === selectedMarket) renderPicker();
}

for (const button of marketButtons) {
  button.addEventListener("click", () => switchMarket(button.dataset.marketChoice));
}
ui["open-picker"].addEventListener("click", () => {
  ui.search.value = "";
  ui.picker.showModal();
  renderPicker();
  loadCatalog();
});
ui.search.addEventListener("input", renderPicker);
ui["retry-catalog"].addEventListener("click", loadCatalog);
window.addEventListener("online", startFeed);
window.addEventListener("offline", startFeed);
window.addEventListener("pageshow", event => {
  if (event.persisted) startFeed();
});
setInterval(flushQuotes, 1000);
renderMarket();
renderWatchlist();
startFeed();
