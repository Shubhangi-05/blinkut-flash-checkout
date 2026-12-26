"use strict";
const states = {
  REQUESTING: "Reserving…",
  RETRY: "Check reservation",
  HELD: "Reserved",
  SUBMITTING: "Submitting…",
  VERIFY: "Check payment",
  PAYMENT_PENDING: "Payment pending",
  CONFIRMED: "Order confirmed",
  FAILED: "Order failed",
  EXPIRED: "Reservation expired",
  UNAVAILABLE: "Out of stock",
};
const active = (o) =>
  [
    "REQUESTING",
    "RETRY",
    "HELD",
    "SUBMITTING",
    "VERIFY",
    "PAYMENT_PENDING",
  ].includes(o.status);
const guestValid = () =>
  Number(state.guest?.token.split(".")[1]) * 1000 > Date.now();
function badge() {
  const count = state.orders.filter(active).length;
  $("count").hidden = !count;
  $("count").textContent = count;
}
function show(screen, order) {
  view = { screen, order };
  paint();
  if (!modal.open) modal.showModal();
}
$("close").onclick = () => modal.close();
modal.onclose = () => {
  view = null;
};
modal.onclick = (e) => {
  if (e.target !== modal) return;
  const b = modal.getBoundingClientRect();
  if (
    e.clientY < b.top ||
    e.clientY > b.bottom ||
    e.clientX < b.left ||
    e.clientX > b.right
  )
    modal.close();
};
$("help").onclick = () => show("help");
$("orders").onclick = () => show("orders");
function line(o, summary = false) {
  const p = products[o.i];
  return `${picture(o.i)}<div class="body"><b>${p.name}</b><small>${label(o.store)} · ${p.size}${summary ? " × " + o.qty : ""}</small>${summary ? "<small>" + states[o.status] + "</small>" : ""}</div><b>${money(o.qty)}</b>`;
}
function paint() {
  if (!view) return;
  const { screen, order: o } = view;
  const panel = $("content");
  const title = (t) => `<h2 id="dialogTitle">${t}</h2>`;
  const cta = (t) => `<button class="primary" id="submit">${t}</button>`;
  if (screen === "help") {
    panel.innerHTML =
      title("How it works") +
      `<h3>1. Choose a store</h3><p>Each store has its own stock. Browse the ₹1 range or tap a heart to save an item.</p>
  <h3>2. Reserve a product</h3><p>Choose a quantity and confirm your hold. Check the countdown in My orders before your items return to the shelf.</p>
  <h3>3. Try checkout</h3><p>Payments are simulated. No money changes hands. A payment may be declined and the stock will be released.</p>
  <p class="note">This is a demo. Orders are tracked in this tab only.</p>${cta("Start shopping")}`;
    $("submit").onclick = () => modal.close();
  } else if (screen === "orders") {
    panel.innerHTML =
      title("My orders") +
      (state.orders.length
        ? `<p class="muted">Reservations and orders in this tab</p>` +
          state.orders
            .map(
              (item) =>
                `<button class="row">${line(item, true)}${icon("arrow")}</button>`,
            )
            .join("")
        : `<p>Nothing reserved yet. Choose a product to try the festival sale.</p>${cta("Browse products")}`);
    panel
      .querySelectorAll(".row")
      .forEach(
        (btn, i) => (btn.onclick = () => show("detail", state.orders[i])),
      );
    if ($("submit")) $("submit").onclick = () => modal.close();
  } else if (screen === "reserve") {
    const local = stock.get(products[draft.i].sku);
    if (!local) draft.nearest = true;
    const limit = draft.nearest ? 5 : Math.min(50, local);
    panel.innerHTML =
      title("Reserve item") +
      `<div class="row">${line(draft)}</div>
  <div class="row">Quantity<div class="qty">
  <button aria-label="Decrease quantity" id="minus" ${draft.qty === 1 ? "disabled" : ""}>−</button><b>${draft.qty}</b>
  <button aria-label="Increase quantity" id="plus" ${draft.qty >= limit ? "disabled" : ""}>+</button></div></div>
  <label class="near"><input type="checkbox" id="nearest" ${draft.nearest ? "checked" : ""} ${!local ? "disabled" : ""}>Use nearest store with stock</label>
  <p class="muted">${draft.nearest ? "We’ll use " + label(draft.store) + " as the starting point on the demo map." : "Stock is held for a limited time."} Payments are simulated.</p>${cta("Reserve for " + money(draft.qty))}`;
    $("nearest").onchange = () => {
      draft.nearest = $("nearest").checked;
      draft.qty = Math.min(draft.qty, draft.nearest ? 5 : local);
      paint();
    };
    $("minus").onclick = () => {
      draft.qty--;
      paint();
    };
    $("plus").onclick = () => {
      draft.qty++;
      paint();
    };
    $("submit").onclick = () => {
      const item = { ...draft, status: "REQUESTING", started: Date.now() };
      state.orders.unshift(item);
      save();
      show("detail", item);
      reserve(item);
    };
  } else {
    const held = o.status === "HELD",
      paid = o.status === "CONFIRMED";
    const message = {
      CONFIRMED: "Your mock payment succeeded. No real money was charged.",
      FAILED: "Payment declined or timed out. Your stock has been released.",
      EXPIRED:
        "Your hold has ended. You can reserve again if stock is available.",
      UNAVAILABLE:
        "Someone else reserved the remaining stock. Try another store or a smaller quantity.",
      PAYMENT_PENDING:
        "Waiting for the payment provider. You can return to My orders while it processes.",
      VERIFY: "We lost the response. Check again using the same order.",
      RETRY:
        "We could not verify the hold. Retry with the same reservation key.",
      REQUESTING: "Checking availability with the store…",
      SUBMITTING: "Submitting your mock payment…",
    };
    const invalid =
      o.guestId && (!guestValid() || o.guestId !== state.guest.id);
    panel.innerHTML =
      title(states[o.status]) +
      `<div class="row">${line(o, true)}</div>
  ${o.nearest && o.id ? `<p>Fulfilled by ${o.source ? label(o.source) : "a nearby store"} · Nearest in stock</p>` : ""}
  ${o.id ? `<p class="muted ref">Reference <code>${o.id}</code></p>` : ""}
  ${held ? `<div class="timer" aria-live="off">Time left <b id="remaining"></b></div><p class="muted">Demo payment only. You won’t be charged.</p>` : `<p class="note ${paid ? "good" : ""}">${message[o.status]}</p>`}
  <p class="muted" id="reason"></p>
  ${held ? cta("Pay " + money(o.qty) + " · Demo") : o.status === "RETRY" ? cta("Retry reservation") : o.status === "VERIFY" ? cta("Check payment") : !active(o) ? cta("Continue shopping") : ""}
  <button id="back" class="secondary">My orders</button>`;
    $("reason").textContent =
      invalid && active(o)
        ? "This guest session expired. Start a new reservation."
        : o.reason || "";
    $("back").onclick = () => show("orders");
    if ($("submit")) {
      $("submit").disabled = !!(invalid && active(o)) || o.retryAt > Date.now();
      $("submit").onclick = () => {
        if (o.status === "RETRY") reserve(o);
        else if (o.status === "HELD" || o.status === "VERIFY") pay(o);
        else modal.close();
      };
    }
    if (held) clock();
  }
}
function update(o, status, reason = "") {
  o.status = status;
  o.reason = reason;
  save();
  badge();
  if (view?.order === o || view?.screen === "orders") paint();
}
let sessionRequest;
async function session() {
  if (!guestValid()) {
    sessionRequest ??= api("storefront/session", {}).finally(() => {
      sessionRequest = null;
    });
    state.guest = await sessionRequest;
    save();
  }
  return state.guest;
}
function errorMessage(e) {
  if (e.status === 429)
    return "The store is busy. Retry in " + e.wait + " seconds.";
  if (e.status === 404)
    return "Guest checkout is unavailable. Check that evaluation mode is enabled.";
  if (e.status === 401) return "Your guest session has expired.";
  return "Connection interrupted. Please try again.";
}
async function reserve(o) {
  update(o, "REQUESTING");
  try {
    const guest = await session();
    o.guestId = guest.id;
    o.deadline = o.started + guest.ttl_seconds * 1000;
    save();
    // Match the seeded festival grid. Never request device geolocation.
    const index = o.store - 1;
    const location = o.nearest
      ? {
          lat: 28.45 + Math.floor(index / 25) * 0.01,
          lon: 76.95 + (index % 25) * 0.01,
        }
      : { store_id: "festival-" + o.store };
    const result = await api(
      o.nearest ? "cart/reserve-nearest" : "cart/reserve",
      {
        ...location,
        product_id: products[o.i].sku,
        qty: o.qty,
      },
      o.request,
      true,
    );
    o.id = result.reservation_id;
    if (o.nearest && /^festival-[0-9]+$/.test(result.store_id))
      o.source = Number(result.store_id.slice(9));
    update(o, "HELD");
    // Allow the read projection to catch up without blocking checkout.
    setTimeout(tick, 750);
  } catch (e) {
    if (e.status === 409) {
      update(o, "UNAVAILABLE");
      refresh();
    } else {
      o.retryAt = Date.now() + (e.wait || 0) * 1000;
      update(o, "RETRY", errorMessage(e));
    }
  }
}
async function pay(o) {
  if (o.status === "SUBMITTING") return;
  update(o, "SUBMITTING");
  try {
    const result = await api(
      "checkout",
      { reservation_id: o.id },
      "pay-" + o.request,
      true,
    );
    update(o, result.status);
  } catch (e) {
    o.retryAt = Date.now() + (e.wait || 0) * 1000;
    if (e.status === 409) update(o, "EXPIRED");
    else update(o, "VERIFY", errorMessage(e));
  }
}
async function poll(o) {
  if (o.polling || !guestValid() || o.guestId !== state.guest.id) return;
  o.polling = true;
  try {
    const result = await api("orders/" + o.id, null, null, true);
    if (result.status !== o.status || o.reason) update(o, result.status);
    if (!active(o)) refresh();
  } catch {
    if (!o.reason)
      update(o, o.status, "Status unavailable. Retrying automatically…");
  } finally {
    o.polling = false;
  }
}
function clock() {
  for (const o of state.orders) {
    if (
      (o.status === "HELD" || o.status === "RETRY") &&
      o.deadline <= Date.now()
    ) {
      update(o, "EXPIRED");
      refresh();
      continue;
    }
    if (o.retryAt && o.retryAt <= Date.now()) {
      delete o.retryAt;
      if (view?.order === o) paint();
    }
    if (o.status === "HELD" && view?.order === o && $("remaining")) {
      const t = Math.ceil((o.deadline - Date.now()) / 1000);
      $("remaining").textContent =
        Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
    }
  }
}
for (const o of state.orders) {
  o.polling = false;
  if (o.status === "SUBMITTING") o.status = "VERIFY";
  if (o.status === "REQUESTING") o.status = "RETRY";
}
setInterval(clock, 1000);
setInterval(() => {
  if (!document.hidden)
    for (const item of state.orders)
      if (item.status === "PAYMENT_PENDING") poll(item);
}, 1500);
clock();
render();
tick();
