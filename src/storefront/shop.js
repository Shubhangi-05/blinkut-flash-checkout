"use strict";
const $ = (id) => document.getElementById(id);
const symbols = {
  pin: '<path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.6"/>',
  search: '<circle cx="10.7" cy="10.7" r="7.5"/><path d="m16.6 16.6 4.6 4.6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  arrow: '<path d="M3 12h17m-7-7 7 7-7 7"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  heart:
    '<path d="M12 21 3.6 12.4C-1 7.6 5.6-.6 12 6c6.4-6.6 13 1.6 8.4 6.4Z"/>',
  bag: '<path d="M4 7h16l1 13c0 .6-.4 1-1 1H4c-.6 0-1-.4-1-1L4 7Zm4 3V6a4 4 0 1 1 8 0v4"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>',
  candy:
    '<rect x="6" y="7" width="12" height="10" rx="4" transform="rotate(-45 12 12)"/><path d="M6 13H2l1 4-1 3 4-1 3 2v-4M15 7V3l4 1 3-1-1 4 1 3h-4m-8-1 5 6"/>',
  snack:
    '<path d="M2 12h20c-.4 4-3 7-7 8H9c-4-1-6.6-4-7-8ZM5 12a3 3 0 0 1 3-5 4 4 0 0 1 8 0 3 3 0 0 1 3 5M9 20v1h6v-1M8 7l1 2m5 0 2-2"/>',
  drink:
    '<path d="M5 8h14l-2 13H7L5 8Zm-1 0h16M12 8l2-5 4-1M6 13q3-2 6 0t6 0"/>',
  gift: '<path d="M4 11v10h16V11M12 7v14M12 7C2 9 5-3 12 7Zm0 0c10 2 7-10 0 0Z"/><rect x="2" y="7" width="20" height="5" rx="1"/>',
  decor:
    '<path d="M12 2c-4 5-4 7 0 9 4-2 4-4 0-9Zm-10 11h20c-3 10-17 10-20 0Zm6 8h8M5 9 3 7m16 2 2-2"/>',
  nut: '<path d="M4 19C-1 11 10 2 21 3c1 11-9 22-17 16Zm0 0L16 8"/>',
  bolt: '<path d="M14 2 4 14h7l-1 8 10-12h-7z"/>',
  sort: '<path d="M3 6h5m4 0h9M3 18h10m4 0h4"/><circle cx="10" cy="6" r="2.4"/><circle cx="15" cy="18" r="2.4"/>',
};
function icon(name) {
  return `<svg class="icon-${name}" aria-hidden="true" viewBox="0 0 24 24">${symbols[name]}</svg>`;
}
document
  .querySelectorAll("[data-icon]")
  .forEach((el) => (el.innerHTML = icon(el.dataset.icon)));
const categories = [
  "All",
  "Sweets",
  "Snacks",
  "Dry fruits",
  "Drinks",
  "Decor",
  "Gifts",
];
const icons = ["grid", "candy", "snack", "nut", "drink", "decor", "gift"];
const products = [
  ["Motichoor Ladoo", "250 g", 1],
  ["Kaju Katli", "200 g", 1],
  ["Painted Diyas", "Set of 2", 5],
  ["Festive Gift Box", "1 box", 6],
  ["Premium Mixed Nuts", "200 g", 3],
  ["Gulab Jamun", "500 g", 1],
  ["Kesar Badam Milk", "2 × 200 ml", 4],
  ["Marigold Garland", "1.5 m", 5],
  ["Bikaneri Bhujia", "200 g", 2],
  ["Coconut Barfi", "250 g", 1],
  ["Chocolate Truffles", "Box of 9", 6],
  ["Crispy Chakli", "150 g", 2],
  ["Rose Sharbat", "500 ml", 4],
  ["Golden Fairy Lights", "5 m", 5],
  ["Roasted Cashews", "200 g", 3],
  ["Fresh Jalebi", "250 g", 1],
  ["Celebration Hamper", "1 basket", 6],
  ["Mango Lassi", "250 ml", 4],
  ["Mini Samosas", "Pack of 6", 2],
  ["Rangoli Colours", "Set of 5", 5],
].map(([name, size, category], i) => ({
  name,
  size,
  category,
  i,
  sku: "hot-" + (i + 1),
}));
const storageKey = "blinkut-guest-v1";
const label = (n) => "Store " + String(n).padStart(3, "0");
const money = (n) => "₹" + n;
let state = { store: 1, saved: [], orders: [] };
try {
  const previous = JSON.parse(sessionStorage.getItem(storageKey));
  if (previous) state = previous;
} catch {}
function save() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(state));
  } catch {}
}
const modal = $("modal");
let category = 0,
  favorites = false,
  stock = null,
  view = null,
  draft = null,
  offline = false,
  serial = 0;
const cards = new Map();
$("store").replaceChildren(
  ...Array.from({ length: 500 }, (_, i) => new Option(label(i + 1), i + 1)),
);
$("store").value = state.store;
$("storeName").textContent = label(state.store);
$("categories").innerHTML = categories
  .map(
    (name, i) => `<button data-index="${i}">${icon(icons[i])}${name}</button>`,
  )
  .join("");
function reset() {
  $("inStock").checked = false;
  $("search").value = "";
  favorites = false;
  category = 0;
}
$("store").onchange = () => {
  state.store = Number($("store").value);
  $("storeName").textContent = label(state.store);
  stock = null;
  offline = false;
  save();
  render();
  refresh();
};
$("search").oninput = $("inStock").onchange = render;
$("sort").onchange = () => {
  $("sortName").textContent =
    $("sort").value === "default"
      ? "Sort by"
      : $("sort").selectedOptions[0].text;
  render();
};
$("categories").onclick = (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  category = Number(btn.dataset.index);
  favorites = false;
  $("search").value = "";
  render();
};
$("saved").onclick = () => {
  const next = !favorites;
  reset();
  favorites = next;
  render();
};
let toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => ($("toast").hidden = true), 2200);
}
function picture(i, empty = false) {
  return `<div class="pic i${i}${empty ? " sold" : ""}" aria-hidden="true"></div>`;
}
function card(p) {
  const left = stock.get(p.sku);
  const saved = state.saved.includes(p.i);
  const key = [left, saved, offline].join("-");
  if (cards.get(p.i)?.key === key) return cards.get(p.i).el;
  const el = document.createElement("article");
  el.innerHTML = `<div class="stock ${left ? "" : "empty"}">${left ? left + " left" : "Sold out"}</div>
 <button class="round" aria-label="Save ${p.name}" aria-pressed="${saved}">${icon("heart")}</button>
 ${picture(p.i, !left)}
 <h3>${p.name}</h3><p>${p.size}</p>
 <div class="price"><strong>₹1</strong><button class="reserve" aria-label="Reserve ${p.name}" ${offline ? "disabled" : ""}>${left ? icon("bolt") + "Reserve" : "Find nearby"}</button></div>`;
  el.querySelector(".round").onclick = () => {
    state.saved = saved
      ? state.saved.filter((i) => i !== p.i)
      : state.saved.concat(p.i);
    save();
    render();
    toast(saved ? "Removed from saved items" : "Saved for later");
  };
  el.querySelector(".reserve").onclick = () => {
    draft = {
      i: p.i,
      store: state.store,
      nearest: !left,
      qty: 1,
      request: crypto.randomUUID(),
    };
    show("reserve");
  };
  cards.set(p.i, { el, key });
  return el;
}
function render() {
  const q = $("search").value.trim().toLowerCase();
  $("heading").textContent = favorites
    ? "Saved items"
    : q
      ? "Results"
      : category
        ? categories[category]
        : "All products";
  $("saved").setAttribute("aria-pressed", favorites);
  Array.from($("categories").children).forEach((el, i) =>
    el.setAttribute("aria-pressed", !favorites && category === i),
  );
  const all = products.filter((p) => stock?.has(p.sku));
  const list = all.filter(
    (p) =>
      (!category || category === p.category) &&
      (!favorites || state.saved.includes(p.i)) &&
      (p.name + " " + categories[p.category]).toLowerCase().includes(q) &&
      (!$("inStock").checked || stock.get(p.sku) > 0),
  );
  if ($("sort").value === "name")
    list.sort((a, b) => a.name.localeCompare(b.name));
  if ($("sort").value === "stock")
    list.sort((a, b) => stock.get(b.sku) - stock.get(a.sku));
  $("total").textContent = list.length;
  const next = list.map(card),
    grid = $("grid");
  if (
    next.length !== grid.children.length ||
    next.some((el, i) => el !== grid.children[i])
  )
    grid.replaceChildren(...next);
  const notice = $("notice");
  notice.hidden = !!list.length && !offline;
  if (!notice.hidden) {
    if (offline)
      notice.textContent = "Stock updates are unavailable. Retrying shortly…";
    else if (!stock) notice.textContent = "Checking store stock…";
    else if (!all.length)
      notice.textContent =
        "No festival products here yet. Try another store above.";
    else {
      notice.innerHTML = `${favorites && !state.saved.length ? "Tap a heart to save a product." : "No products match these filters."}<button class="secondary">View all products</button>`;
      notice.querySelector("button").onclick = () => {
        reset();
        render();
      };
    }
  }
  badge();
}
async function api(path, body, key, auth = false) {
  const headers = {};
  if (auth) headers.Authorization = "Bearer " + state.guest.token;
  if (key) headers["Idempotency-Key"] = key;
  if (body) headers["Content-Type"] = "application/json";
  const r = await fetch("/api/" + path, {
    headers,
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(8500),
  });
  if (!r.ok)
    throw Object.assign(Error("HTTP " + r.status), {
      status: r.status,
      wait: Number(r.headers.get("Retry-After")) || 1,
    });
  return r.json();
}
async function refresh() {
  const id = ++serial;
  try {
    const response = await api("stores/festival-" + state.store + "/products");
    if (id !== serial) return;
    stock = new Map(response.products.map((p) => [p.product_id, p.available]));
    offline = false;
  } catch {
    if (id !== serial) return;
    offline = true;
  }
  render();
}
let fetching = false;
async function tick() {
  if (document.hidden || fetching) return;
  fetching = true;
  try {
    await refresh();
  } finally {
    fetching = false;
  }
}
setInterval(tick, 3000);
document.addEventListener("visibilitychange", tick);
