import { administer, change, closed, isHold, iso, minute, requireValue, settle, starts } from "./visits.mjs";
import { notify } from "./providers.mjs";

function nextWake(visit, now = Date.now()) {
  if (visit.sync !== "ok") {
    const retry = now + Math.min(30, 2 ** (visit.attempts || 0)) * minute;
    const due = isHold(visit) ? Date.parse(visit.holdUntil) : starts(visit);
    return iso(isHold(visit) || visit.status === "pending" ? Math.min(retry, due) : retry);
  }
  if (visit.status === "invited") return visit.holdUntil;
  if (visit.status === "checkout" || visit.payment === "refunding" || visit.checkLatePayment) return iso(now + minute);
  if (visit.status === "pending") return iso(starts(visit));
  if (visit.status === "completed" && !["PAID", "CANCELED", "REFUNDED"].includes(visit.invoiceStatus)) {
    return iso(now + 60 * minute);
  }
  return null;
}

function recordInvoice(visit, invoice) {
  visit.invoiceId = invoice.invoiceId;
  visit.invoiceStatus = invoice.status;
  visit.invoiceUrl = invoice.url;
  visit.invoicePaid = invoice.paid ?? 0;
  visit.outstanding = ["PAID", "CANCELED", "REFUNDED"].includes(invoice.status)
    ? 0 : Math.max(0, visit.estimate.balance - visit.invoicePaid);
  if (invoice.customerId) visit.customerId = invoice.customerId;
}

async function sync(visit, square, config, mail) {
  if (visit.status === "checkout" && !visit.orderId) {
    const link = await square.checkout({
      reference: visit.reference, email: visit.email, redirectUrl: config.site + "/home-tech/?token=" + visit.token
    });
    Object.assign(visit, link);
  }
  if (closed(visit)) {
    if (visit.linkId && !visit.paidAt && !visit.linkClosed) {
      await square.expire(visit.linkId);
      visit.linkClosed = true;
      visit.checkLatePayment = true;
    }
    if (visit.invoiceId && visit.invoiceStatus !== "CANCELED") {
      recordInvoice(visit, await square.cancelInvoice(visit.invoiceId));
    }
    if (visit.payment === "refunding") {
      const refund = visit.refundId ? await square.getRefund(visit.refundId) : await square.refund(visit.paymentId);
      visit.refundId = refund.refundId;
      if (refund.status === "COMPLETED") visit.payment = "refunded";
      else if (refund.status !== "PENDING") throw new Error("Square refund requires review");
    }
  }
  if (["confirmed", "completed"].includes(visit.status) && visit.invoicedRevision !== visit.revision) {
    recordInvoice(visit, await square.syncInvoice(visit, visit.invoiceId));
    visit.invoicedRevision = visit.revision;
  }
  await mail(visit, config);
  visit.sync = "ok";
  visit.attempts = 0;
}

// Record financial state before sending receipts. A worker interrupted at any
// boundary replays the same operation instead of issuing a second charge.
export function operations(db, square, config, mail = notify) {
  async function locked(snapshot, operation) {
    const lease = crypto.randomUUID();
    const current = await db.claim(snapshot, lease);
    requireValue(current, "This booking is being updated. Refresh in a moment.", 409);
    try {
      const next = await operation(structuredClone(current));
      await db.save(next, current.revision, nextWake(next), lease);
      return next;
    } catch (error) {
      await db.save(current, current.revision, nextWake(current), lease);
      throw error;
    }
  }

  async function dispatch(snapshot) {
    return locked(snapshot, async visit => {
      if (visit.sync === "ok") return visit;
      try {
        await sync(visit, square, config, mail);
      } catch (error) {
        console.error("Residential sync", visit.reference, visit.event, error.name, error.message.slice(0, 90));
        visit.sync = "error";
        visit.attempts++;
      }
      return visit;
    });
  }

  async function edit(snapshot, input, actor) {
    const updated = await locked(snapshot, async visit => {
      const next = administer(visit, input, actor, config.hours);
      if (input.action === "approve") {
        const payment = await square.verify(visit.orderId, visit.reference, visit.paymentId);
        requireValue(payment.status === "COMPLETED" && payment.paymentId === visit.paymentId,
          "Square could not verify the booking deposit.", 409);
      }
      return next;
    });
    return dispatch(updated);
  }

  async function accept(snapshot) {
    const updated = await locked(snapshot, async visit => {
      requireValue(visit.status === "invited" && visit.sync === "ok" &&
        Date.parse(visit.holdUntil) > Date.now() && starts(visit) > Date.now(),
        "This invitation is unavailable or has expired.", 409);
      visit.acceptedAt = iso(Date.now());
      visit.status = "checkout";
      return change(visit, "checkout", "customer");
    });
    return dispatch(updated);
  }

  async function reconcile(snapshot, paymentId) {
    let visit = snapshot;
    const expired = isHold(visit) && Date.parse(visit.holdUntil) <= Date.now();
    const missed = visit.status === "pending" && starts(visit) <= Date.now();
    if (visit.sync !== "ok" && !expired && !missed) {
      visit = await dispatch(visit);
      if (visit.sync !== "ok") return visit;
    }
    const updated = await locked(visit, async current => {
      const now = Date.now();
      if (current.status === "pending" && starts(current) <= now) {
        current.status = "cancelled";
        current.cancellation = "tekpair";
        current.payment = "refunding";
        return change(current, "cancel", "system", "Approval deadline passed");
      }
      if (isHold(current)) {
        if (!current.orderId) {
          if (Date.parse(current.holdUntil) <= now) return settle(current, {status: "PENDING"}, now);
          return current;
        }
        let payment;
        try {
          payment = await square.verify(current.orderId, current.reference, paymentId);
        } catch (error) {
          if (Date.parse(current.holdUntil) > now) throw error;
          // A provider outage must not keep a slot locked indefinitely.
          current.checkLatePayment = true;
          return settle(current, {status: "PENDING"}, now);
        }
        return settle(current, payment, Date.now());
      }
      if (closed(current) && !current.paidAt && current.orderId && (paymentId || current.checkLatePayment)) {
        const result = await square.verify(current.orderId, current.reference, paymentId);
        current.checkLatePayment = false;
        if (result.status === "COMPLETED") return settle(current, result);
      }
      if (current.payment === "refunding" && current.refundId) {
        const refund = await square.getRefund(current.refundId);
        if (refund.status === "COMPLETED") {
          current.payment = "refunded";
          return change(current, "refund", "Square");
        }
        if (refund.status !== "PENDING") {
          current.sync = "error";
          current.attempts++;
        }
      }
      if (current.status === "completed" && current.invoiceId) {
        recordInvoice(current, await square.getInvoice(current.invoiceId));
      }
      return current;
    });
    return updated.sync === "pending" ? dispatch(updated) : updated;
  }
  return {dispatch, edit, accept, reconcile};
}
