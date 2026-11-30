"use strict";

const pinButton = document.getElementById("pin");
const pinKey = "spot-ticker-pinned";

function applyPin(pinned) {
  window.chrome.webview.postMessage(pinned ? "pin" : "unpin");
  pinButton.setAttribute("aria-pressed", String(pinned));
}

pinButton.addEventListener("click", () => {
  const pinned = pinButton.getAttribute("aria-pressed") !== "true";
  applyPin(pinned);
  try { localStorage.setItem(pinKey, String(pinned)); } catch {}
});

try {
  if (localStorage.getItem(pinKey) === "true") applyPin(true);
} catch {}
