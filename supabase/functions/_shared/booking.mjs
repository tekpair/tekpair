import { today, startTime } from "./residential.mjs";
import { available, change, customer, estimate, iso, minute, photo, RequestError, requireValue, starts } from "./visits.mjs";
import { digest, sign, valid, route } from "./providers.mjs";
import { operations } from "./operations.mjs";

function uuid(value) {
  requireValue(typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value),
    "Invalid booking link.");
  return value;
}

function receipt(visit) {
  const {reference, status, payment, date, time, service, estimate, miles, holdUntil} = visit;
  return {reference, status, payment, date, time, service, estimate, miles, holdUntil,
    invoiceStatus: visit.invoiceStatus, outstanding: visit.outstanding};
}

function paymentLink(visit) {
  requireValue(visit.status === "checkout" && Date.now() < Date.parse(visit.holdUntil) && starts(visit) > Date.now(),
    "This checkout has closed. Check your email or contact Tekpair.", 409);
  requireValue(visit.url, "Square checkout is unavailable. Retry this payment in a moment.", 503);
  return {reference: visit.reference, token: visit.token, url: visit.url, holdUntil: visit.holdUntil};
}

export function booking({db, square, config, distance = route, mail = undefined}) {
  const jobs = operations(db, square, config, mail);

  async function slots(date, except) {
    requireValue(typeof date === "string" && Number.isFinite(startTime(date, "12:00")), "Choose a valid date.");
    const taken = await db.slots(date);
    return available(date, config.hours, taken.filter(v => v.reference !== except));
  }

  async function submit(input, actor) {
    const person = customer(input);
    const scope = await digest(JSON.stringify(person));
    if (input.action === "quote") {
      requireValue((await slots(person.date)).includes(person.time), "Select an available appointment.", 409);
      const address = await distance(person, config);
      if (person.promo) requireValue(!await db.used(address.household), "HOLIDAY10 has already been used or held for this household.", 409);
      const facts = {...address, bookedOn: today(), scope, until: Date.now() + 30 * minute};
      const encoded = btoa(JSON.stringify(facts));
      const quote = encoded + "." + await sign(config.signingKey, encoded);
      return {quote, miles: facts.miles, estimate: estimate({...person, ...facts})};
    }

    const invited = input.action === "invite";
    requireValue(invited || input.accepted === true, "Accept the Residential Service Visit Terms & Conditions.");
    const requestId = uuid(input.requestId);
    const existing = await db.find("request_id", requestId);
    if (existing) {
      requireValue(existing.scope === scope && Boolean(existing.invitedBy) === invited, "Use a new request for changed details.", 409);
      if (invited) return {reference: existing.reference};
      return paymentLink(existing.sync === "ok" ? existing : await jobs.dispatch(existing));
    }
    const [encoded, signature] = String(input.quote).split(".");
    const stale = "Return to review to refresh your estimate.";
    requireValue(signature && await valid(config.signingKey, encoded, signature), stale, 409);
    const facts = JSON.parse(atob(encoded));
    requireValue(facts.scope === scope && facts.until > Date.now() && facts.bookedOn === today(), stale, 409);
    requireValue((await slots(person.date)).includes(person.time), "That time was just taken. Select another appointment.", 409);
    const file = photo(input.attachment);
    const now = Date.now();
    const visit = {
      ...person, ...facts, requestId, reference: "TP-" + crypto.randomUUID().replaceAll("-", "").slice(0, 14).toUpperCase(),
      token: crypto.randomUUID(), revision: 0, history: [], createdAt: iso(now),
      status: invited ? "invited" : "checkout", payment: "unpaid", attachment: file.name,
      units: 0, scheduledOn: facts.bookedOn, termsVersion: "2026-12-18",
      holdUntil: iso(Math.min(starts(person), now + (invited ? 30 : 15) * minute))
    };
    if (invited) visit.approvedBy = visit.invitedBy = actor;
    else visit.acceptedAt = iso(now);
    visit.estimate = estimate(visit);
    change(visit, input.action, actor || "customer");
    await db.save(visit, 0, iso(now + minute), null, file.data);
    const saved = await jobs.dispatch(visit);
    return invited ? {reference: saved.reference} : paymentLink(saved);
  }

  async function handle(input, token) {
    const {action} = input;
    if (action === "login") {
      requireValue(typeof input.email === "string" && typeof input.password === "string", "Enter your email and password.");
      const accessToken = await db.login(input.email, input.password);
      await db.staff(accessToken);
      return {accessToken};
    }
    if (action === "availability") {
      if (input.reference) await db.staff(token);
      return {times: await slots(input.date, input.reference)};
    }
    if (["quote", "checkout", "invite"].includes(action)) {
      return submit(input, action === "invite" ? await db.staff(token) : null);
    }
    if (["status", "invitation", "accept"].includes(action)) {
      const visit = await db.find("token", uuid(input.token));
      requireValue(visit, "Booking link unavailable.", 404);
      if (action === "status") {
        if (visit.status === "checkout" && visit.orderId) {
          try {
            return receipt(await jobs.reconcile(visit));
          } catch (error) {
            if (error.status !== 409) throw error;
          }
        }
        return receipt(visit);
      }
      if (action === "invitation") {
        requireValue(visit.status === "invited" && Date.parse(visit.holdUntil) > Date.now(),
          "This invitation was used or has expired. Please contact Tekpair.", 409);
        return {...customer(visit), ...receipt(visit)};
      }
      requireValue(input.accepted === true && visit.invitedBy, "Please accept the visit terms.");
      if (visit.status === "checkout") return paymentLink(visit.sync === "ok" ? visit : await jobs.dispatch(visit));
      return paymentLink(await jobs.accept(visit));
    }
    const actor = await db.staff(token);
    if (action === "staffList") {
      return {bookings: (await db.list()).map(({url, token, scope, household, requestId, ...row}) => row)};
    }
    requireValue(/^TP-[A-F0-9]{14}$/.test(input.reference), "Invalid reference.");
    if (action === "attachment") {
      const url = await db.image(input.reference);
      requireValue(url, "Attachment unavailable.", 404);
      return {url};
    }
    const visit = await db.find("reference", input.reference);
    requireValue(visit && visit.revision === input.revision, "Refresh the booking list and try again.", 409);
    const updated = action === "retry" ? await jobs.reconcile(visit) : await jobs.edit(visit, input, actor);
    return {reference: updated.reference, sync: updated.sync};
  }

  async function webhook(event) {
    const object = event.data?.object;
    const payment = object?.payment;
    const invoice = object?.invoice;
    let visit;
    if (payment?.order_id) visit = await db.find("visit->>orderId", payment.order_id);
    if (invoice?.id) visit = await db.find("visit->>invoiceId", invoice.id);
    if (visit) await jobs.reconcile(visit, payment?.id);
  }

  async function tick() {
    const queue = await db.due(iso(Date.now()));
    for (let i = 0; i < queue.length; i += 5) {
      const results = await Promise.allSettled(queue.slice(i, i + 5).map(row => jobs.reconcile(row)));
      for (const result of results) {
        if (result.status === "rejected" && !(result.reason instanceof RequestError)) {
          console.error("Residential reconciliation failed", result.reason.name);
        }
      }
    }
    return {processed: queue.length};
  }
  return {handle, webhook, tick};
}
