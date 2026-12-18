import test from "node:test";
import assert from "node:assert/strict";
import { square } from "../supabase/functions/_shared/square.mjs";
import { price } from "../supabase/functions/_shared/residential.mjs";

const locationId = "loc";
const reference = "TP-001";
const usd = amount => ({ currency: "USD", amount });
const order = {
  id: "deposit", location_id: locationId, reference_id: reference,
  total_money: usd(3500), state: "OPEN", tenders: [{ payment_id: "payment" }]
};
const payment = {
  id: "payment", order_id: order.id, location_id: locationId, status: "COMPLETED",
  amount_money: usd(3500), total_money: usd(3500), updated_at: "2026-12-19T15:00:00Z"
};

function provider(...responses) {
  const calls = [];
  async function fetch(url, { method, body, headers }) {
    assert.equal(headers.Authorization, "Bearer test");
    assert.ok(url.startsWith("https://connect.squareupsandbox.com/v2/"));
    calls.push({ endpoint: method + " " + url.split("/v2")[1], body: body && JSON.parse(body) });
    const result = responses.shift();
    assert.ok(result, "Unexpected request to " + url);
    return result instanceof Response ? result : Response.json(result);
  }
  return { calls, api: square({ token: "test", locationId, fetch }) };
}

test("checkout charges exactly $35 once per booking and can expire an abandoned link", async () => {
  const link = { payment_link: { id: "link", order_id: order.id, url: "https://square.link/u/EXAMPLE" } };
  const { calls, api } = provider(link, link, {}, new Response(null, { status: 404 }));
  const params = { reference, email: "home@example.com", redirectUrl: "https://example.com/return" };
  assert.deepEqual(await api.checkout(params), { orderId: "deposit", linkId: "link", url: link.payment_link.url });
  await api.checkout(params);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[0].body.order.reference_id, reference);
  assert.deepEqual(calls[0].body.order.line_items[0].base_price_money, usd(3500));
  assert.equal(calls[0].body.checkout_options.enable_coupon, false);
  await api.expire("link");
  await api.expire("link");
  assert.equal(calls[2].endpoint, "DELETE /online-checkout/payment-links/link");
});

test("payment confirmation checks Square order, merchant location, payment and money", async () => {
  const { api } = provider({ order }, { payment });
  assert.deepEqual(await api.verify(order.id, reference), {
    status: "COMPLETED", paymentId: "payment", paidAt: payment.updated_at
  });
  for (const invalid of [{ reference_id: "wrong" }, { location_id: "wrong" }, { total_money: usd(3499) }]) {
    const { api } = provider({ order: { ...order, ...invalid } });
    await assert.rejects(api.verify(order.id, reference), /order mismatch/);
  }
  for (const invalid of [{ id: "wrong" }, { order_id: "wrong" }, { location_id: "wrong" },
    { amount_money: usd(3400) }, { total_money: { amount: 3500, currency: "CAD" } }]) {
    const { api } = provider({ order }, { payment: { ...payment, ...invalid } });
    await assert.rejects(api.verify(order.id, reference), /mismatch/);
  }
});

test("no confirmation for unpaid, declined, pending, canceled or refunded deposits", async () => {
  const unpaid = { order: { ...order, tenders: [] } };
  assert.equal((await provider(unpaid).api.verify(order.id, reference)).status, "PENDING");
  for (const status of ["FAILED", "CANCELED", "APPROVED", "PENDING"]) {
    const { api } = provider(unpaid, { payment: { ...payment, status } });
    const result = await api.verify(order.id, reference, payment.id);
    assert.equal(result.status, status === "APPROVED" ? "PENDING" : status);
  }
  const { api } = provider({ order }, { payment: { ...payment, refunded_money: usd(3500) } });
  assert.equal((await api.verify(order.id, reference)).status, "REFUNDED");
});

test("refund retries target the original deposit with one stable key", async () => {
  const refund = { id: "refund", payment_id: "payment", amount_money: usd(3500), status: "PENDING" };
  const { calls, api } = provider({ refund }, { refund }, { refund: { ...refund, status: "COMPLETED" } });
  assert.equal((await api.refund("payment")).status, "PENDING");
  await api.refund("payment");
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[0].body.payment_id, "payment");
  assert.ok(calls[0].body.idempotency_key.length <= 45);
  assert.equal((await api.getRefund("refund")).status, "COMPLETED");
});

function booking(overrides = {}) {
  const data = {
    reference, revision: 2, firstName: "Sam", lastName: "Lee", address: "1 Example St, Cohoes, NY",
    email: "home@example.com", phone: "518-555-0123", bookedOn: "2026-12-19",
    date: "2026-12-31", time: "20:30", category: "Computers & Laptops",
    service: "New Windows Computer Setup", units: 1, miles: 20, taxBps: 800, promo: "HOLIDAY10",
    status: "confirmed", ...overrides
  };
  return { ...data, estimate: price(data) };
}

async function issueDraft(data) {
  const draft = { id: "draft", status: "DRAFT", location_id: locationId, version: 0,
    primary_recipient: { customer_id: "customer" }, order_id: "service" };
  const { calls, api } = provider({ customer: { id: "customer" } },
    { order: { id: "service", total_money: usd(data.estimate.balance) } }, { invoice: draft });
  const result = await api.syncInvoice(data);
  assert.equal(result.customerId, "customer");
  assert.deepEqual(calls.map(c => c.endpoint), ["POST /customers", "POST /orders", "POST /invoices"]);
  const invoice = { ...calls[2].body.invoice, ...draft };
  invoice.payment_requests[0].uid = "balance";
  const order = { ...calls[1].body.order, id: "service", total_money: usd(data.estimate.balance) };
  return { invoice, order };
}

test("draft itemizes charges, preserves pre-credit tax and credits the deposit exactly once", async () => {
  const data = booking({ date: "2026-12-19" });
  const { invoice, order } = await issueDraft(data);
  const amounts = order.line_items.map(i => i.base_price_money.amount * Number(i.quantity));
  assert.deepEqual(amounts, [12750, 4250, 2500, 3500, 2000, 500, 1904]);
  assert.deepEqual(order.discounts.map(d => d.amount_money.amount), [3500, 1700]);
  assert.equal(amounts.reduce((a, b) => a + b) - 3500 - 1700, data.estimate.balance);
  assert.equal(invoice.payment_requests[0].due_date, "2026-12-20");
  assert.ok(invoice.description.includes(data.address));
  assert.ok(invoice.description.includes(data.phone));
  assert.equal(invoice.delivery_method, "EMAIL");
  const { api } = provider();
  data.estimate.balance++;
  await assert.rejects(api.syncInvoice(data), /Inconsistent/);
});

test("date-only edits update in place, and completion publishes once across retries", async () => {
  const { invoice, order } = await issueDraft(booking());
  assert.equal(invoice.payment_requests[0].due_date, "2027-01-01");
  const moved = booking({ date: "2027-01-04", revision: 3 });
  const edit = provider({ invoice }, { order }, { invoice: { ...invoice, version: 1 } });
  await edit.api.syncInvoice(moved, invoice.id);
  assert.equal(edit.calls[2].endpoint, "PUT /invoices/draft");
  const update = edit.calls[2].body.invoice;
  assert.equal(update.payment_requests[0].uid, "balance");
  assert.equal(update.payment_requests[0].due_date, "2027-01-05");
  const current = { ...invoice, ...update, version: 1 };
  const published = { ...current, status: "UNPAID", version: 2 };
  const done = provider({ invoice: current }, { order }, { invoice: published }, { invoice: published }, { order });
  moved.status = "completed";
  await done.api.syncInvoice(moved, current.id);
  await done.api.syncInvoice(moved, current.id);
  assert.equal(done.calls.filter(c => c.endpoint === "POST /invoices/draft/publish").length, 1);
});

test("labor adjustment replaces a draft safely even after an interrupted delete", async () => {
  const { invoice, order } = await issueDraft(booking());
  const changed = booking({ customerId: "customer", units: 2, revision: 3 });
  const newOrder = { order: { id: "new", total_money: usd(changed.estimate.balance) } };
  const draft = { invoice: { ...invoice, id: "replacement", order_id: "new" } };
  const { calls, api } = provider({ invoice }, { order }, {}, newOrder, draft,
    new Response(null, { status: 404 }), newOrder, draft);
  assert.equal((await api.syncInvoice(changed, invoice.id)).invoiceId, "replacement");
  await api.syncInvoice(changed, invoice.id);
  assert.equal(calls[2].endpoint, "DELETE /invoices/draft?version=0");
  assert.deepEqual(calls.slice(3, 5), calls.slice(6, 8));
  assert.equal(calls[3].body.order.line_items[1].quantity, "2");
  const paid = provider({ invoice: { ...invoice, status: "PAID" } }, { order });
  await assert.rejects(paid.api.syncInvoice(changed, invoice.id), /requires review/);
});

test("canceling an unpaid published invoice is versioned and cannot void a payment", async () => {
  const { invoice } = await issueDraft(booking());
  const { calls, api } = provider({ invoice: { ...invoice, status: "UNPAID", version: 3 } }, {},
    { invoice: { ...invoice, status: "PAYMENT_PENDING" } });
  await api.cancelInvoice(invoice.id);
  assert.deepEqual(calls[1], { endpoint: "POST /invoices/draft/cancel", body: { version: 3 } });
  await assert.rejects(api.cancelInvoice(invoice.id), /payment review/);
});

test("protect a draft changed outside Tekpair from deletion or publication", async () => {
  const data = booking();
  const { invoice, order } = await issueDraft(data);
  const { api, calls } = provider({ invoice }, { order: { ...order, total_money: usd(10) } });
  await assert.rejects(api.syncInvoice({ ...data, status: "completed" }, invoice.id), /amount changed/);
  assert.ok(calls.every(call => call.endpoint.startsWith("GET ")));
});
