// Server only. Monetary values in this module are integer US cents.
const DEPOSIT = 3500;
const API_VERSION = "2026-12-16";
const money = amount => ({ amount, currency: "USD" });
const matches = (value, amount) => value?.currency === "USD" && value.amount === amount;
const line = (name, amount, quantity = 1) => ({
  name, quantity: String(quantity), base_price_money: money(amount)
});

// The refund endpoint limits idempotency keys to 45 characters.
async function key(...parts) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest, 0, 20), n => n.toString(16).padStart(2, "0")).join("");
}

function invoiceItems({ service, units, promo, estimate }) {
  const { base, labor, sameDay, weekend, afterHours, travel, discount, deposit, tax, total, balance } = estimate;
  const amounts = [base, labor, sameDay, weekend, afterHours, travel, discount, tax, balance, units];
  if (amounts.some(n => !Number.isSafeInteger(n) || n < 0) ||
      deposit !== DEPOSIT || labor !== units * 4250 || balance !== total - deposit ||
      total !== base + labor + sameDay + weekend + afterHours + travel + tax - discount ||
      base < deposit + discount || balance <= 0) {
    throw new Error("Inconsistent residential invoice amounts");
  }

  // Square computes percentage-based tax after discounts, which would reduce
  // the taxable amount by the deposit. Carry through the tax calculated by
  // Tekpair on the full price after promotions and before the deposit credit.
  const charges = [
    ["Same-day appointment", sameDay],
    ["After-hours appointment", afterHours],
    ["Weekend appointment", weekend],
    ["Travel beyond 15 driving miles", travel],
    ["Sales tax", tax]
  ];
  const discounts = [
    { uid: "deposit", name: "Booking deposit already paid", amount_money: money(deposit) }
  ];
  if (discount) discounts.push({ uid: "promo", name: promo, amount_money: money(discount) });
  const serviceLine = line(service, base);
  serviceLine.applied_discounts = discounts.map(d => ({ discount_uid: d.uid }));
  const items = [serviceLine];
  if (units) items.push(line("Approved additional labor (30 minutes)", 4250, units));
  for (const [name, amount] of charges) {
    if (amount) items.push(line(name, amount));
  }
  return {
    line_items: items,
    discounts: discounts.map(d => ({ ...d, scope: "LINE_ITEM", type: "FIXED_AMOUNT" }))
  };
}

function invoiceDetails(booking) {
  // Add a day to the local calendar date, even across a DST change.
  const nextDay = new Date(booking.date + "T00:00:00Z");
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const { total, balance } = booking.estimate;
  const usd = cents => "$" + (cents / 100).toFixed(2);
  return {
    sale_or_service_date: booking.date,
    description: [
      `${booking.date} at ${booking.time} Eastern · ${booking.address} · ${booking.phone}`,
      `${booking.category} · ${booking.service}`,
      `Service total ${usd(total)} including applicable tax. $35.00 deposit paid. Balance ${usd(balance)}.`,
      "Please pay upon completion of your visit. Payment is due the next calendar day."
    ].join("\n"),
    payment_requests: [{ request_type: "BALANCE", due_date: nextDay.toISOString().slice(0, 10) }]
  };
}

function invoiceState(invoice) {
  const paid = invoice.payment_requests?.[0]?.total_completed_amount_money;
  return {
    invoiceId: invoice.id,
    paid: paid?.currency === "USD" ? paid.amount : 0,
    customerId: invoice.primary_recipient?.customer_id,
    status: invoice.status,
    url: invoice.public_url ?? null
  };
}

function refundState(refund) {
  if (!refund?.id || !refund.status || !matches(refund.amount_money, DEPOSIT)) {
    throw new Error("Unexpected Square deposit refund");
  }
  return { refundId: refund.id, status: refund.status };
}

export function square({ token, locationId, environment = "sandbox", fetch = globalThis.fetch }) {
  if (!token || !locationId || !["sandbox", "production"].includes(environment)) {
    throw new Error("Missing or invalid Square configuration");
  }
  const base = environment === "production" ? "https://connect.squareup.com/v2" : "https://connect.squareupsandbox.com/v2";
  const headers = {
    "Authorization": "Bearer " + token,
    "Square-Version": API_VERSION,
    "Content-Type": "application/json"
  };
  async function request(path, method = "GET", body, allowMissing = false) {
    const response = await fetch(base + path, {
      headers, method, body: JSON.stringify(body), signal: AbortSignal.timeout(12000)
    });
    if (allowMissing && response.status === 404) return null;
    const result = response.status === 204 ? {} : await response.json();
    if (!response.ok || result.errors?.length) {
      // Square error details can include user input. Report only the code.
      throw new Error(`Square ${method} ${response.status} ${result.errors?.[0]?.code ?? "API_ERROR"}`);
    }
    return result;
  }

  async function checkout({ reference, email, redirectUrl }) {
    const { payment_link: link } = await request("/online-checkout/payment-links", "POST", {
      idempotency_key: await key("checkout", reference),
      order: {
        location_id: locationId, reference_id: reference,
        line_items: [line("Tekpair Home Tech Support deposit · " + reference, DEPOSIT)]
      },
      pre_populated_data: { buyer_email: email },
      checkout_options: {
        redirect_url: redirectUrl, allow_tipping: false, enable_coupon: false, enable_loyalty: false
      }
    });
    if (!link?.id || !link.order_id || !link.url?.startsWith("https://")) {
      throw new Error("Incomplete Square checkout response");
    }
    return { linkId: link.id, orderId: link.order_id, url: link.url };
  }

  async function expire(linkId) {
    await request("/online-checkout/payment-links/" + encodeURIComponent(linkId), "DELETE", undefined, true);
  }

  async function verify(orderId, reference, paymentId) {
    const { order } = await request("/orders/" + encodeURIComponent(orderId));
    if (order.id !== orderId || order.location_id !== locationId || order.reference_id !== reference ||
        !matches(order.total_money, DEPOSIT)) {
      throw new Error("Square deposit order mismatch");
    }
    // Failed attempts may appear only on a payment webhook. Always retrieve
    // the payment from Square, including when an event supplies its ID.
    const ids = new Set((order.tenders ?? []).map(tender => tender.payment_id || tender.id));
    if (paymentId) ids.add(paymentId);
    let result = { status: order.state === "CANCELED" ? "CANCELED" : "PENDING" };
    for (const id of ids) {
      const { payment } = await request("/payments/" + encodeURIComponent(id));
      if (!id || payment.id !== id || payment.order_id !== orderId || payment.location_id !== locationId) {
        throw new Error("Square deposit payment mismatch");
      }
      if (payment.status === "COMPLETED") {
        if (!matches(payment.amount_money, DEPOSIT) || !matches(payment.total_money, DEPOSIT)) {
          throw new Error("Square deposit amount mismatch");
        }
        if (payment.refunded_money?.amount > 0) return { status: "REFUNDED", paymentId: id };
        const paidAt = payment.updated_at ?? payment.created_at;
        if (!Number.isFinite(Date.parse(paidAt))) throw new Error("Missing Square payment timestamp");
        return { status: "COMPLETED", paymentId: id, paidAt };
      }
      if (["FAILED", "CANCELED"].includes(payment.status)) {
        result = { status: payment.status, paymentId: id };
      }
    }
    return result;
  }

  async function refund(paymentId) {
    const result = await request("/refunds", "POST", {
      idempotency_key: await key("refund", paymentId), payment_id: paymentId,
      amount_money: money(DEPOSIT), reason: "Tekpair residential booking deposit"
    });
    if (result.refund?.payment_id !== paymentId) throw new Error("Square refund payment mismatch");
    return refundState(result.refund);
  }

  async function getRefund(refundId) {
    const result = await request("/refunds/" + encodeURIComponent(refundId));
    if (result.refund?.id !== refundId) throw new Error("Square refund ID mismatch");
    return refundState(result.refund);
  }

  const invoicePath = id => "/invoices/" + encodeURIComponent(id);
  async function readInvoice(id, allowMissing = false) {
    const result = await request(invoicePath(id), "GET", undefined, allowMissing);
    if (!result) return null;
    if (result.invoice?.id !== id || result.invoice.location_id !== locationId) {
      throw new Error("Square invoice mismatch");
    }
    return result.invoice;
  }

  async function getInvoice(id) {
    return invoiceState(await readInvoice(id));
  }

  async function removeInvoice(invoice) {
    if (!invoice || invoice.status === "CANCELED") return;
    const path = invoicePath(invoice.id);
    if (invoice.status === "DRAFT") {
      await request(path + "?version=" + invoice.version, "DELETE", undefined, true);
    } else if (["UNPAID", "SCHEDULED"].includes(invoice.status)) {
      await request(path + "/cancel", "POST", { version: invoice.version });
    } else {
      throw new Error("Square invoice requires payment review before cancellation");
    }
  }

  async function cancelInvoice(id) {
    await removeInvoice(await readInvoice(id, true));
    return { invoiceId: id, status: "CANCELED", url: null };
  }

  async function createDraft(booking, items, fingerprint, details) {
    const { reference, revision } = booking;
    let customerId = booking.customerId;
    if (!customerId) {
      const { customer } = await request("/customers", "POST", {
        idempotency_key: await key("customer", reference),
        given_name: booking.firstName, family_name: booking.lastName,
        // Service location and phone belong to this visit. Square validates
        // directory phone numbers separately and can reject a local number.
        email_address: booking.email
      });
      customerId = customer.id;
    }
    const { order } = await request("/orders", "POST", {
      idempotency_key: await key("order", reference, revision),
      order: {
        location_id: locationId, reference_id: reference, customer_id: customerId,
        metadata: { tekpair_items: fingerprint }, ...items
      }
    });
    if (!order.id || !matches(order.total_money, booking.estimate.balance)) {
      throw new Error("Square order does not match the remaining balance");
    }
    const { invoice } = await request("/invoices", "POST", {
      idempotency_key: await key("invoice", reference, revision),
      invoice: {
        location_id: locationId, order_id: order.id, invoice_number: reference + "-" + revision,
        title: "Tekpair Home Tech Support · " + reference,
        primary_recipient: { customer_id: customerId },
        delivery_method: "EMAIL", accepted_payment_methods: { card: true }, ...details
      }
    });
    return invoice;
  }

  async function syncInvoice(booking, previousInvoiceId) {
    const items = invoiceItems(booking);
    const fingerprint = await key(items);
    const details = invoiceDetails(booking);
    let invoice = previousInvoiceId ? await readInvoice(previousInvoiceId, true) : null;
    if (invoice) {
      const { order } = await request("/orders/" + encodeURIComponent(invoice.order_id));
      if (order.id !== invoice.order_id || order.reference_id !== booking.reference || order.location_id !== locationId ||
          (booking.customerId && invoice.primary_recipient.customer_id !== booking.customerId)) {
        throw new Error("Square invoice belongs to another booking");
      }
      const sameItems = order.metadata?.tekpair_items === fingerprint;
      if (sameItems && !matches(order.total_money, booking.estimate.balance)) {
        throw new Error("Square invoice amount changed outside Tekpair");
      }
      const payment = invoice.payment_requests[0];
      const sameDate = invoice.description === details.description &&
        invoice.sale_or_service_date === booking.date && payment.due_date === details.payment_requests[0].due_date;
      if (invoice.status !== "DRAFT") {
        // A previous publish call may have succeeded before a timeout.
        if (booking.status === "completed" && sameItems && sameDate &&
            ["UNPAID", "PAYMENT_PENDING", "PAID", "PARTIALLY_PAID"].includes(invoice.status)) {
          return invoiceState(invoice);
        }
        throw new Error("Published or retired Square invoice requires review");
      }
      if (!sameItems) {
        // The Orders API freezes financial fields once an invoice references
        // an order. Delete only the draft and replace it once per revision.
        await removeInvoice(invoice);
        invoice = null;
      } else if (!sameDate) {
        details.payment_requests[0].uid = payment.uid;
        const updated = await request(invoicePath(invoice.id), "PUT", {
          idempotency_key: await key("reschedule", booking.reference, booking.revision),
          invoice: { version: invoice.version, ...details }
        });
        invoice = updated.invoice;
      }
    }
    if (!invoice) invoice = await createDraft(booking, items, fingerprint, details);
    if (booking.status === "completed" && invoice.status === "DRAFT") {
      const published = await request(invoicePath(invoice.id) + "/publish", "POST", {
        idempotency_key: await key("publish", invoice.id, booking.revision), version: invoice.version
      });
      invoice = published.invoice;
    }
    return invoiceState(invoice);
  }

  return { checkout, expire, verify, refund, getRefund, syncInvoice, cancelInvoice, getInvoice };
}
