import { RequestError, requireValue } from "./visits.mjs";

const encoder = new TextEncoder();
const bytes = text => encoder.encode(text);
const hex = buffer => Array.from(new Uint8Array(buffer), n => n.toString(16).padStart(2, "0")).join("");
export async function digest(text) {
  return hex(await crypto.subtle.digest("SHA-256", bytes(text)));
}

async function key(secret) {
  return crypto.subtle.importKey("raw", bytes(secret), {name: "HMAC", hash: "SHA-256"}, false, ["sign", "verify"]);
}

export async function sign(secret, text) {
  const signature = await crypto.subtle.sign("HMAC", await key(secret), bytes(text));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

export async function valid(secret, text, signature) {
  try {
    const raw = Uint8Array.from(atob(signature), c => c.charCodeAt(0));
    return await crypto.subtle.verify("HMAC", await key(secret), raw, bytes(text));
  } catch {
    return false;
  }
}

export function database(url, secret) {
  const headers = {apikey: secret, Authorization: "Bearer " + secret, "Content-Type": "application/json"};
  async function request(path, body) {
    const response = await fetch(url + "/rest/v1/" + path, {
      headers, method: body ? "POST" : "GET", body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
    });
    if (response.status === 204) return null;
    const result = await response.json();
    if (response.ok) return result;
    if (result.code === "23P01" || result.message === "PAST_VISIT") {
      throw new RequestError("That appointment is no longer available. Select a different time.", 409);
    }
    if (result.code === "23505" && result.message.includes("residential_promotion")) {
      throw new RequestError("HOLIDAY10 has already been used or held for this household.", 409);
    }
    if (result.code === "23505" || result.message === "STALE_VISIT") {
      throw new RequestError("The visit changed. Refresh and try again.", 409);
    }
    throw new Error("Database request failed " + result.code);
  }
  function visits(params) {
    return request("residential_visits?" + new URLSearchParams(params));
  }
  return {
    async find(column, value) {
      const rows = await visits({select: "visit", [column]: "eq." + value, limit: 1});
      return rows[0]?.visit;
    },
    async list() {
      const all = [];
      for (;;) {
        const rows = await visits({select: "visit", order: "reference", limit: 200, offset: all.length});
        all.push(...rows.map(row => row.visit));
        if (rows.length < 200) return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      }
    },
    async slots(date) {
      const noon = Date.parse(date + "T12:00:00Z");
      const dates = [-1, 0, 1].map(day => new Date(noon + day * 86400000).toISOString().slice(0, 10));
      return await visits({select: "reference,date:visit->>date,time:visit->>time",
        "visit->>date": "in.(" + dates.join(",") + ")", state: "not.in.(cancelled,expired)"});
    },
    async used(household) {
      const rows = await visits({select: "reference", "visit->>household": "eq." + household,
        "visit->>promo": "eq.HOLIDAY10", state: "not.in.(cancelled,expired)", limit: 1});
      return rows.length > 0;
    },
    async image(reference) {
      const rows = await request("residential_files?select=image&reference=eq." + encodeURIComponent(reference));
      return rows[0]?.image;
    },
    due(now) {
      return visits({select: "reference,revision,status:visit->>status,sync:visit->>sync,holdUntil:visit->>holdUntil,date:visit->>date,time:visit->>time",
        wake_at: "lte." + now, order: "wake_at", limit: 30});
    },
    claim(visit, lease) {
      return request("rpc/residential_claim", {p_ref: visit.reference, p_revision: visit.revision, p_lease: lease});
    },
    save(visit, previous, wake, lease = null, image = null) {
      return request("rpc/residential_save", {p_visit: visit, p_expected: previous, p_wake: wake, p_lease: lease, p_image: image});
    },
    async rate(bucket, limit) {
      const allowed = await request("rpc/residential_limit", {p_bucket: bucket, p_limit: limit});
      requireValue(allowed, "Please wait a few minutes and try again.", 429);
    },
    async login(email, password) {
      const response = await fetch(url + "/auth/v1/token?grant_type=password", {
        method: "POST", headers, body: JSON.stringify({email, password})
      });
      requireValue(response.ok, "Check your email and password.", 401);
      const {access_token} = await response.json();
      return access_token;
    },
    async staff(token) {
      requireValue(token, "Sign in to manage visits.", 401);
      const response = await fetch(url + "/auth/v1/user", {
        headers: {apikey: secret, Authorization: "Bearer " + token}
      });
      requireValue(response.ok, "Your session expired. Sign in again.", 401);
      const user = await response.json();
      requireValue(user.email_confirmed_at && user.app_metadata?.residential_admin === true,
        "Residential administrator access is required.", 403);
      return user.email + " (" + user.id + ")";
    }
  };
}

// Resolve the street and ZIP first. Use a provider place ID so spelling
// variants of the same address cannot claim multiple household discounts.
export async function route(visit, config) {
  const params = new URLSearchParams({address: visit.address, components: "country:US", key: config.maps});
  const geo = await fetch("https://maps.googleapis.com/maps/api/geocode/json?" + params,
    {signal: AbortSignal.timeout(8000)});
  const {status, results} = await geo.json();
  const point = results?.[0];
  if (status !== "OK" && status !== "ZERO_RESULTS") throw new Error("Geocoding unavailable");
  const component = type => point?.address_components?.find(item => item.types.includes(type))?.short_name;
  const zip = component("postal_code");
  requireValue(point?.place_id && !point.partial_match && component("street_number") && zip && visit.address.includes(zip),
    "We could not verify that address. Check the street number, city, state and ZIP code.");
  const rate = config.taxes[zip] ?? config.taxes.default;
  const taxBps = typeof rate === "object" && rate ? rate[visit.service] ?? rate[visit.category] ?? rate.default : rate;
  requireValue(Number.isInteger(taxBps) && taxBps >= 0 && taxBps <= 10000,
    "Please contact Tekpair to confirm pricing for this address.");
  const response = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST", signal: AbortSignal.timeout(8000),
    headers: {"Content-Type": "application/json", "X-Goog-Api-Key": config.maps, "X-Goog-FieldMask": "routes.distanceMeters"},
    body: JSON.stringify({origin: {address: config.origin}, destination: {placeId: point.place_id}, travelMode: "DRIVE"})
  });
  const meters = (await response.json()).routes?.[0]?.distanceMeters;
  requireValue(response.ok && Number.isFinite(meters) && meters >= 0,
    "Driving distance is unavailable. Check your address or contact Tekpair.");
  return {miles: Math.round(meters / 1609.344 * 100) / 100, taxBps, household: await digest(point.place_id)};
}

const usd = amount => "$" + (amount / 100).toFixed(2);
const titles = {
  invite: "Review your visit and pay the deposit",
  payment: "Deposit received · awaiting staff approval",
  approve: "Your home tech visit is confirmed",
  reschedule: "Your home tech visit has been rescheduled",
  labor: "Updated service estimate",
  cancel: "Your home tech visit was cancelled",
  "late-payment": "Appointment unavailable · deposit refund",
  refund: "Your booking deposit has been refunded"
};

export function message(visit, config, staff) {
  const {event, reference, estimate: cost, date, time, payment} = visit;
  const title = staff ? "Home Tech Support · " + visit.status + " · " + payment : titles[event];
  if (!title) return;
  const when = new Date(date + "T" + time + "Z").toLocaleString("en-US",
    {timeZone: "UTC", dateStyle: "full", timeStyle: "short"}) + " Eastern";
  const cancelled = ["cancelled", "expired"].includes(visit.status);
  const lines = [
    title, "Booking reference " + reference, "",
    visit.firstName + " " + visit.lastName, visit.email, visit.phone, visit.address, when,
    visit.category, visit.service,
    visit.brand, visit.devices && "Devices · " + visit.devices,
    visit.description, visit.attachment && "Attachment · " + visit.attachment, "",
    "Starting service price · " + usd(cost.base),
    cost.sameDay && "Same-day appointment · " + usd(cost.sameDay),
    cost.weekend && "Weekend appointment · " + usd(cost.weekend),
    cost.afterHours && "After-hours appointment · " + usd(cost.afterHours),
    "Travel · " + usd(cost.travel),
    cost.labor && "Approved extra labor · " + usd(cost.labor),
    cost.discount && visit.promo + " · −" + usd(cost.discount),
    "Estimated sales tax · " + usd(cost.tax), "Estimated total · " + usd(cost.total),
    "Booking deposit · " + usd(cost.deposit) + " (" + payment + ")",
    !cancelled && "Estimated balance after deposit · " + usd(cost.balance), "",
    event === "invite" && "Accept the terms and pay within 30 minutes or before the visit, whichever comes first.\n" +
      config.site + "/home-tech/?invite=" + visit.token,
    event === "payment" && "Tekpair will review availability and email you once your appointment is approved.",
    !cancelled && "Please back up your files, have your devices and cables ready, secure pets and arrange for an adult to be present. Enter passwords yourself during the visit.",
    !cancelled && "Please pay through Square at completion. The invoice is due the following calendar day.",
    "Contact us at least 24 hours before the visit for a deposit refund or a transfer to a new time. Late cancellations and no-shows may forfeit the deposit where permitted. If Tekpair cancels and you decline to reschedule, we refund the full deposit.",
    "Tekpair · (518) 279-6823 · " + config.contact,
    "Residential Service Visit Terms & Conditions · " + config.site + "/home-tech/terms/",
    staff && "Manage this request · " + config.site + "/admin/"
  ];
  return {
    from: config.from, to: [staff ? config.contact : visit.email],
    subject: "Tekpair · " + reference + " · " + title,
    text: lines.filter(line => line === "" || line).join("\n")
  };
}

export async function notify(visit, config) {
  const recipients = ["approve", "payment", "late-payment"].includes(visit.event) ? ["staff", "customer"] : ["customer"];
  for (const recipient of recipients) {
    const body = message(visit, config, recipient === "staff");
    if (!body || visit.receipts?.[recipient] === visit.revision) continue;
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST", signal: AbortSignal.timeout(10000),
      headers: {"Authorization": "Bearer " + config.resend, "Content-Type": "application/json",
        "Idempotency-Key": [visit.reference, visit.revision, recipient].join("/")},
      body: JSON.stringify(body)
    });
    if (!response.ok) throw new Error("Email delivery failed " + response.status);
    visit.receipts ??= {};
    visit.receipts[recipient] = visit.revision;
  }
}
