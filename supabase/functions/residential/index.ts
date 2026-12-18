import { booking } from "../_shared/booking.mjs";
import { database, digest, valid } from "../_shared/providers.mjs";
import { square } from "../_shared/square.mjs";
import { RequestError, requireValue } from "../_shared/visits.mjs";

function setting(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error("Missing " + name);
  return value;
}

const site = Deno.env.get("SITE_URL") || "https://tekpair.com";
const cors = {
  "Access-Control-Allow-Origin": site,
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store"
};

function configure() {
  const url = setting("SUPABASE_URL");
  const db = database(url, setting("SUPABASE_SERVICE_ROLE_KEY"));
  const processor = square({
    token: setting("SQUARE_ACCESS_TOKEN"), locationId: setting("SQUARE_LOCATION_ID"),
    environment: Deno.env.get("SQUARE_ENVIRONMENT") || "sandbox"
  });
  const hours = setting("VISIT_TIMES").split(",").map(t => t.trim());
  if (hours.some(t => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error("Invalid VISIT_TIMES");
  const config = {
    site, hours: [...new Set(hours)].sort(), origin: Deno.env.get("TRAVEL_ORIGIN") || "Cohoes, NY",
    maps: setting("GOOGLE_MAPS_KEY"), taxes: JSON.parse(setting("TAX_BPS_BY_ZIP")),
    resend: setting("RESEND_API_KEY"), contact: Deno.env.get("STAFF_EMAIL") || "connor@tekpair.com",
    from: Deno.env.get("BOOKING_FROM") || "Tekpair <connor@tekpair.com>",
    signingKey: setting("QUOTE_SECRET")
  };
  return {db, app: booking({db, square: processor, config})};
}

function json(data: unknown, status = 200) {
  return Response.json(data, {status, headers: cors});
}

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError("A request body is required.");
  let size = 0;
  let raw = "";
  const decoder = new TextDecoder();
  while (true) {
    const part = await reader.read();
    if (part.done) return raw + decoder.decode();
    size += part.value.byteLength;
    if (size > 4250000) {
      await reader.cancel();
      throw new RequestError("Choose an image up to 3 MB.", 413);
    }
    raw += decoder.decode(part.value, {stream: true});
  }
}

// Public function, with explicit verification for staff, Square and the scheduler.
Deno.serve(async request => {
  if (request.method === "OPTIONS") return new Response(null, {headers: cors});
  if (request.method !== "POST") return json({error: "Use POST."}, 405);
  try {
    const {db, app} = configure();
    const mode = new URL(request.url).searchParams.get("mode");
    if (mode === "tick") {
      requireValue(request.headers.get("x-booking-secret") === setting("BOOKING_CRON_SECRET"), "Unauthorized.", 401);
      return json(await app.tick());
    }
    const raw = await readBody(request);
    if (mode === "square") {
      const signature = request.headers.get("x-square-hmacsha256-signature");
      const target = setting("SUPABASE_URL") + "/functions/v1/residential?mode=square";
      requireValue(signature && await valid(setting("SQUARE_SIGNATURE_KEY"), target + raw, signature), "Unauthorized.", 401);
      await app.webhook(JSON.parse(raw));
      return json({received: true});
    }
    const origin = request.headers.get("origin");
    requireValue(!origin || origin === site, "Invalid request origin.", 403);
    const input = JSON.parse(raw);
    requireValue(typeof input?.action === "string", "Select a booking action.");
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
    const limits: Record<string, number> = {login: 12, quote: 30, checkout: 10, accept: 10};
    const limited = Object.hasOwn(limits, input.action);
    const bucket = (limited ? input.action : "general") + ":" + await digest(ip);
    await db.rate(bucket, limited ? limits[input.action] : 180);
    const token = request.headers.get("authorization")?.replace(/^Bearer /i, "");
    return json(await app.handle(input, token));
  } catch (error) {
    if (error instanceof RequestError) return json({error: error.message}, error.status);
    if (error instanceof SyntaxError) return json({error: "Invalid request data."}, 400);
    console.error("Residential request failed", error instanceof Error ? error.name : "Unknown");
    return json({error: "We could not process this request. Try again or call (518) 279-6823."}, 503);
  }
});
