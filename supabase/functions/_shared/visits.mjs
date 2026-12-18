import { catalog, price, startTime, today } from "./residential.mjs";

export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function requireValue(condition, message, status) {
  if (!condition) throw new RequestError(message, status);
}

export const minute = 60000;
export const iso = timestamp => new Date(timestamp).toISOString();
export const starts = visit => startTime(visit.date, visit.time);
export const closed = visit => ["expired", "cancelled"].includes(visit.status);
export const isHold = visit => ["invited", "checkout"].includes(visit.status);

function field(value, max, label, required = true) {
  if (value == null && !required) return "";
  requireValue(typeof value === "string" && value.trim().length <= max &&
    (!required || value.trim()) && !value.includes("\0"), "Please check " + label + ".");
  return value.trim();
}

export function customer(input) {
  const email = field(input.email, 254, "your email");
  const phone = field(input.phone, 30, "your phone number");
  const address = field(input.address, 300, "your address");
  const digits = phone.replace(/\D/g, "");
  requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter a valid email address.");
  requireValue(/^1?\d{10}$/.test(digits) && /^[+()\d .-]+$/.test(phone), "Enter a 10-digit phone number.");
  requireValue(address.length >= 8 && /\b\d{5}(-\d{4})?\b/.test(address),
    "Include your street, city, state and ZIP code.");
  requireValue(typeof input.category === "string" && Object.hasOwn(catalog, input.category) && typeof input.service === "string" &&
    Object.hasOwn(catalog[input.category], input.service), "Choose a category and a service.");
  const devices = input.devices == null || input.devices === "" ? null : input.devices;
  requireValue(devices === null || (Number.isInteger(devices) && devices >= 1 && devices <= 99),
    "Enter a device count from 1 to 99.");
  return {
    firstName: field(input.firstName, 80, "your first name"),
    lastName: field(input.lastName, 80, "your last name"),
    email, phone: "+1" + digits.slice(-10), address,
    date: field(input.date, 10, "the appointment date"),
    time: field(input.time, 5, "the appointment time"),
    category: input.category, service: input.service,
    brand: field(input.brand, 160, "the device model", false), devices,
    description: field(input.description, 3000, "the issue description", false),
    promo: field(input.promo, 30, "the promotional code", false).toUpperCase()
  };
}

export function photo(attachment) {
  if (!attachment) return {name: "", data: null};
  const name = field(attachment.name, 255, "the file name");
  const data = attachment.data;
  const error = "Choose a JPEG, PNG or WebP file up to 3 MB.";
  requireValue(typeof data === "string" && data.length <= 4194400, error);
  const match = /^data:image\/(jpeg|png|webp);base64,/.exec(data);
  requireValue(match, error);
  let bytes;
  try {
    bytes = atob(data.slice(match[0].length));
  } catch {
    throw new RequestError(error);
  }
  const formats = {
    jpeg: bytes.startsWith("\xff\xd8\xff"),
    png: bytes.startsWith("\x89PNG\r\n\x1a\n"),
    webp: bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP"
  };
  requireValue(formats[match[1]] && bytes.length <= 3 * 1024 * 1024, error);
  return {name, data};
}

export function available(date, hours, reservations, now = Date.now()) {
  requireValue(typeof date === "string" && Number.isFinite(startTime(date, "12:00")), "Choose a valid date.");
  const blocked = reservations.map(starts);
  return hours.filter(time => {
    const at = startTime(date, time);
    return at > now && blocked.every(other => Math.abs(at - other) >= 150 * minute);
  });
}

export function estimate(visit) {
  try {
    return price(visit);
  } catch (error) {
    if (error instanceof RangeError) throw new RequestError(error.message);
    throw error;
  }
}

// Every new revision represents one durable operation, replayed with the same
// Square and Resend idempotency keys until both providers acknowledge it.
export function change(visit, action, actor, reason = "", now = Date.now()) {
  visit.revision++;
  visit.sync = "pending";
  visit.attempts = 0;
  visit.event = action;
  visit.history.push({
    at: iso(now), actor, action, reason, units: visit.units, date: visit.date,
    time: visit.time, total: visit.estimate.total, payment: visit.payment
  });
  return visit;
}

export function administer(original, input, actor, hours, now = Date.now()) {
  const visit = structuredClone(original);
  const {action} = input;
  requireValue(visit.revision === input.revision && visit.sync === "ok", "Refresh this visit before editing.", 409);
  const start = starts(visit);
  const early = start - now >= 24 * 60 * minute;
  const confirmed = visit.status === "confirmed";
  const reason = field(input.reason, 500, "the reason", ["labor", "reschedule", "cancel"].includes(action));
  switch (action) {
    case "approve":
      requireValue(visit.status === "pending" && visit.payment === "paid" && start > now,
        "Only future requests with a verified deposit can be approved.", 409);
      visit.approvedBy = actor;
      visit.status = "confirmed";
      break;
    case "reschedule":
      requireValue(confirmed && start > now && input.permission === true && (early || input.exception === true),
        "Confirm customer permission and any late rescheduling exception.");
      requireValue(typeof input.date === "string" && hours.includes(input.time) && startTime(input.date, input.time) > now &&
        (input.date !== visit.date || input.time !== visit.time), "Select a new future time.");
      visit.date = input.date;
      visit.time = input.time;
      visit.scheduledOn = today(now);
      if (visit.date > "2027-01-15") visit.promo = "";
      visit.estimate = estimate(visit);
      visit.permissionAt = iso(now);
      visit.lateException = !early;
      break;
    case "cancel":
      requireValue(!closed(visit) && visit.status !== "completed" &&
        ["customer", "no-show", "tekpair"].includes(input.kind), "Check the cancellation type.");
      if (input.kind === "no-show") {
        requireValue(confirmed && now >= start + 15 * minute, "Wait at least 15 minutes before marking a no-show.");
      }
      visit.status = "cancelled";
      visit.cancellation = input.kind;
      if (visit.payment === "paid") {
        visit.payment = input.kind === "tekpair" || early || input.exception === true ? "refunding" : "retained";
      }
      break;
    case "labor":
      requireValue(confirmed && input.approved === true && Number.isInteger(input.units) &&
        input.units >= 0 && input.units <= 48 && input.units !== visit.units,
        "Confirm verbal approval and set the new number of half hours.");
      visit.units = input.units;
      visit.estimate = estimate(visit);
      visit.verbalApprovalAt = iso(now);
      break;
    case "complete":
      requireValue(confirmed && start <= now, "Complete this visit after it starts.");
      visit.status = "completed";
      break;
    default:
      throw new RequestError("Unknown staff action.");
  }
  return change(visit, action, actor, reason, now);
}

export function settle(visit, result, now = Date.now()) {
  if (result.status === "COMPLETED") {
    visit.paymentId = result.paymentId;
    visit.paidAt = result.paidAt;
    if (closed(visit) || starts(visit) <= now || Date.parse(result.paidAt) >= Date.parse(visit.holdUntil)) {
      if (!closed(visit)) visit.status = "expired";
      visit.payment = "refunding";
      return change(visit, "late-payment", "Square", "Payment after the reservation closed", now);
    }
    visit.payment = "paid";
    visit.status = visit.approvedBy ? "confirmed" : "pending";
    return change(visit, visit.approvedBy ? "approve" : "payment", "Square", "", now);
  }
  if (result.status !== "PENDING" || Date.parse(visit.holdUntil) <= now || starts(visit) <= now) {
    visit.status = "expired";
    visit.payment = result.status === "REFUNDED" ? "refunded" : "failed";
    visit.paymentId = result.paymentId;
    return change(visit, "expire", "Square", result.status, now);
  }
  return visit;
}
