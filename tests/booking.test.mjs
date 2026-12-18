import assert from "node:assert/strict";
import test from "node:test";
import { booking } from "../supabase/functions/_shared/booking.mjs";
import { price, catalog, startTime, today } from "../supabase/functions/_shared/residential.mjs";
import { administer, available, minute, photo, settle } from "../supabase/functions/_shared/visits.mjs";
import { message, sign, valid } from "../supabase/functions/_shared/providers.mjs";

const details = {
  firstName: "Alex", lastName: "Example", email: "alex@example.org", phone: "5185550123",
  address: "123 Example St, Cohoes, NY 12047", date: "2026-12-19", time: "20:30",
  category: "Computers & Laptops", service: "New Windows Computer Setup", promo: "HOLIDAY10"
};
const now = startTime("2026-12-19", "09:00");
const config = {hours: ["10:00", "12:00", "12:30", "20:30"], signingKey: "local test",
  site: "https://example.org", contact: "staff@example.org"};
const manual = {reference: "TP-123", revision: 1, history: [], sync: "ok",
  estimate: price({...details, bookedOn: details.date}),
  ...details, bookedOn: details.date, units: 0, payment: "paid", status: "confirmed"};

test("all 90 services use exact cents, cumulative surcharges and labor-only promotion", () => {
  assert.deepEqual(Object.values(catalog).map(items => Object.keys(items).length), [12, 11, 7, 11, 12, 12, 10, 8, 7]);
  const input = {...details, bookedOn: details.date, miles: 18.25, taxBps: 800};
  assert.deepEqual(price(input), {
    base: 12750, afterHours: 3500, weekend: 2000, sameDay: 2500, travel: 325, labor: 0,
    discount: 1275, tax: 1584, total: 21384, deposit: 3500, balance: 17884
  });
  assert.equal(price({...input, time: "20:00"}).afterHours, 0);
  assert.equal(price({...input, miles: 15}).travel, 0);
  assert.equal(price({...input, units: 4}).discount, 2500);
  assert.equal(price({...input, units: 1}).discount, 1700);
  for (const bookedOn of ["2026-12-17", "2026-12-31"]) {
    assert.equal(price({...input, bookedOn, date: "2027-01-15"}).discount, 1275);
  }
  for (const diff of [{bookedOn: "2026-12-16"}, {bookedOn: "2027-01-01", date: "2027-01-02"},
    {date: "2027-01-16"}, {promo: "HOLIDAY10+OTHER"}]) assert.throws(() => price({...input, ...diff}));
});

test("Eastern date rollover and DST, elapsed times, buffer in both directions and across days", () => {
  assert.equal(today(Date.parse("2026-12-20T04:59:59Z")), details.date);
  assert.equal(startTime("2027-06-01", "12:30"), Date.parse("2027-06-01T16:30Z"));
  assert.ok(Number.isNaN(startTime("2027-03-14", "02:30")));
  assert.ok(Number.isNaN(startTime("2027-02-29", "10:00")));
  assert.deepEqual(available(details.date, ["09:00", "09:01"], [], now), ["09:01"]);
  const visits = [{date: details.date, time: "10:00"}];
  assert.deepEqual(available(details.date, ["07:30", "07:31", "10:00", "12:29", "12:30"], visits, 0),
    ["07:30", "12:30"]);
  assert.deepEqual(available(details.date, ["00:30", "01:00"], [{date: "2026-12-18", time: "22:30"}], 0), ["01:00"]);
});

test("24-hour boundary, no-show window, staff exceptions and service permission", () => {
  const start = startTime(details.date, details.time);
  const cancel = {action: "cancel", kind: "customer", revision: 1, reason: "Customer request"};
  const day = 1440 * minute;
  const apply = (input, time) => administer(manual, input, "admin", config.hours, time);
  assert.equal(apply(cancel, start - day).payment, "refunding");
  assert.equal(apply(cancel, start - day + 1).payment, "retained");
  assert.equal(apply({...cancel, kind: "tekpair"}, start - 1).payment, "refunding");
  assert.throws(() => apply({...cancel, kind: "no-show"}, start + 14 * minute));
  assert.equal(apply({...cancel, kind: "no-show"}, start + 15 * minute).payment, "retained");
  const move = {action: "reschedule", revision: 1, date: "2026-12-24", time: "10:00", reason: "Requested"};
  assert.throws(() => apply(move, start - day));
  assert.throws(() => apply({...move, permission: true}, start - 1));
  assert.equal(apply({...move, permission: true, exception: true}, start - 1).payment, "paid");
});

test("the raw Square signature binds the notification URL and body, uploads reject disguised content", async () => {
  const body = "https://example.org/?mode=square{}";
  const signature = await sign("secret", body);
  assert.equal(await valid("secret", body, signature), true);
  assert.equal(await valid("secret", body + " ", signature), false);
  assert.equal(await valid("secret", body, "not base64"), false);
  assert.throws(() => photo({name: "x.png", data: "data:image/png;base64," + btoa("<html>")}));
});

function fixture(t) {
  let time = now;
  t.mock.method(Date, "now", () => time);
  const records = new Map();
  const events = [];
  const calls = [];
  const db = {
    async find(key, value) {
      const prop = key === "request_id" ? "requestId" : key.replace("visit->>", "");
      return structuredClone([...records.values()].find(row => row[prop] === value));
    },
    async save(visit, previous) {
      assert.equal(records.get(visit.reference)?.revision || 0, previous);
      records.set(visit.reference, structuredClone(visit));
    },
    async claim({reference}) { return structuredClone(records.get(reference)); },
    async slots() { return [...records.values()].filter(v => !["cancelled", "expired"].includes(v.status)); },
    async due() { return [...records.values()]; },
    async staff(token) { assert.equal(token, "staff"); return "admin"; },
    async used() { return false; }
  };
  const square = {
    async checkout() {
      calls.push("checkout");
      return {orderId: "order", linkId: "link", url: "https://checkout.example.org/"};
    },
    async verify() { return {status: "PENDING"}; },
    async syncInvoice(visit) {
      calls.push("invoice-" + visit.revision);
      return {invoiceId: "invoice", status: visit.status === "completed" ? "UNPAID" : "DRAFT"};
    },
    async expire() { calls.push("expire"); },
    async cancelInvoice() { calls.push("cancel"); return {invoiceId: "invoice", status: "CANCELED"}; },
    async refund() { calls.push("refund"); return {refundId: "refund", status: "PENDING"}; },
    async getRefund() { return {refundId: "refund", status: "COMPLETED"}; }
  };
  const distance = async () => ({miles: 18, household: "home", taxBps: 800});
  const app = booking({db, square, config, distance, mail: async visit => {
    if (visit.event === "approve" && square.failMail) throw new Error("Simulated failure");
    events.push(visit.event);
  }});
  const current = () => [...records.values()][0];
  const input = async () => {
    const {quote} = await app.handle({...details, action: "quote"});
    return {...details, quote, requestId: crypto.randomUUID(), action: "checkout", accepted: true};
  };
  const pay = () => {
    square.verify = async () => ({status: "COMPLETED", paymentId: "p", paidAt: new Date(time).toISOString()});
    return app.webhook({data: {object: {payment: {id: "p", order_id: "order"}}}});
  };
  const edit = (action, changes) => app.handle({
    reference: current().reference, revision: current().revision, action, ...changes
  }, "staff");
  return {app, input, current, calls, events, square, pay, edit, advance: ms => time += ms};
}

test("signed quote, mandatory acknowledgment, idempotent checkout and staff approval", async t => {
  const f = fixture(t);
  const input = await f.input();
  await assert.rejects(f.app.handle({...input, accepted: false}));
  await assert.rejects(f.app.handle({...input, time: "12:30"}));
  await assert.rejects(f.app.handle({...input, quote: "tampered.bad"}));
  const link = await f.app.handle({...input, estimate: {balance: 1}, approvedBy: "spoof"});
  assert.deepEqual(await f.app.handle(input), link);
  assert.deepEqual(f.calls, ["checkout"]);
  await assert.rejects(f.edit("approve"));
  await f.pay();
  await f.pay();
  assert.equal(f.current().status, "pending");
  assert.equal(f.current().estimate.balance, 17857);
  await f.edit("approve");
  assert.equal(f.current().invoiceStatus, "DRAFT");
  const confirmation = message(f.current(), config, false).text;
  for (const text of ["Alex Example", details.service, details.address, "HOLIDAY10", "35.00", "178.57",
    "24 hours", "home-tech/terms/", f.current().reference]) assert.ok(confirmation.includes(text));
  const result = await f.app.handle({action: "status", token: link.token});
  assert.equal(result.status, "confirmed");
  assert.equal(result.address, undefined);
  assert.deepEqual(f.events, ["checkout", "payment", "approve"]);
});

test("incomplete deposits expire, late completed payments refund once", async t => {
  const f = fixture(t);
  await f.app.handle(await f.input());
  f.advance(16 * minute);
  await f.app.tick();
  assert.equal(f.current().status, "expired");
  await f.pay();
  assert.equal(f.current().payment, "refunding");
  await f.app.tick();
  assert.equal(f.current().payment, "refunded");
  assert.deepEqual(f.calls, ["checkout", "expire", "refund"]);
});

test("staff invitations still require acceptance and payment, then confirm automatically", async t => {
  const f = fixture(t);
  await f.app.handle({...await f.input(), action: "invite", accepted: false}, "staff");
  const {token} = f.current();
  assert.equal(f.current().status, "invited");
  assert.equal((await f.app.handle({action: "invitation", token})).email, details.email);
  await assert.rejects(f.app.handle({action: "accept", token}));
  await f.app.handle({action: "accept", token, accepted: true});
  assert.equal(f.current().status, "checkout");
  await f.pay();
  assert.equal(f.current().status, "confirmed");
  const labor = {units: 2, reason: "Troubleshooting"};
  await assert.rejects(f.edit("labor", labor));
  await f.edit("labor", {...labor, approved: true});
  assert.equal(f.current().estimate.labor, 8500);
  assert.equal(f.current().history.at(-1).actor, "admin");
  await f.edit("labor", {...labor, units: 0, approved: true});
  assert.equal(f.current().estimate.labor, 0);
  await f.edit("reschedule", {permission: true, exception: true, reason: "Requested",
    date: "2027-01-18", time: "10:00"});
  assert.equal(f.current().estimate.discount, 0);
  assert.equal(f.current().estimate.deposit, 3500);
  await f.edit("cancel", {kind: "customer", reason: "Requested"});
  assert.equal(f.current().invoiceStatus, "CANCELED");
  assert.equal(f.current().payment, "refunding");
});

test("failed email retries preserve the invoice, and a stale staff update cannot replay", async t => {
  const f = fixture(t);
  await f.app.handle(await f.input());
  await f.pay();
  f.square.failMail = true;
  t.mock.method(console, "error", () => {});
  await f.edit("approve");
  assert.equal(f.current().sync, "error");
  f.square.failMail = false;
  await f.edit("retry");
  assert.equal(f.current().sync, "ok");
  assert.deepEqual(f.calls, ["checkout", "invoice-3"]);
  await assert.rejects(f.edit("cancel", {revision: 1, reason: "Stale", kind: "tekpair"}));
  f.advance(12 * 60 * minute);
  await f.edit("complete");
  assert.equal(f.current().invoiceStatus, "UNPAID");
});

test("pending approval past the start triggers automatic refund, declined payments never confirm", async t => {
  const f = fixture(t);
  await f.app.handle(await f.input());
  const declined = settle(structuredClone(f.current()), {status: "FAILED"});
  assert.equal(declined.status, "expired");
  assert.equal(declined.payment, "failed");
  await f.pay();
  f.advance(12 * 60 * minute);
  await f.app.tick();
  assert.equal(f.current().status, "cancelled");
  assert.equal(f.current().payment, "refunding");
});
