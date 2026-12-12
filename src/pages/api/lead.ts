/**
 * POST /api/lead — receives configurator + form lead submissions.
 *
 * This endpoint stays server-rendered (prerender = false) even with the
 * rest of the site built as static. The Astro Node adapter serves it
 * at runtime.
 *
 * Validation: name, phone, consent are required; honeypot (`_honey`)
 * must be empty. Accepts either multipart/form-data (from <form fetch>)
 * or application/json (from programmatic clients).
 *
 * Delivery: e-mailed to the workshop over SMTP (lib/huba/mail.ts) when SMTP_* is set, and always
 * saved as a closed Huba conversation with one order, so Alfred's poller (hubaajto_poll.py) picks
 * it up and sends it to Telegram; an order whose e-mail did not go out is filed into the vault too.
 */

import type { APIRoute } from "astro";
import * as mail from "../../lib/huba/mail";
import { create, withConversation } from "../../lib/huba/store";

export const prerender = false;

const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const SOURCE_HU: Record<string, string> = {
  full: "ajánlatkérő űrlap",
  callback: "visszahívás-kérés",
  kapcsolat: "kapcsolat-űrlap",
  ajtotervezo: "ajtótervező",
};

type LeadPayload = {
  name?: string;
  phone?: string;
  email?: string;
  postcode?: string;
  message?: string;
  source?: string;
  consent?: string | boolean;
  marketing?: string | boolean;
  configuration?: string;
  _honey?: string;
};

function parseBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v !== "string") return false;
  const s = v.trim().toLowerCase();
  return s === "on" || s === "true" || s === "1" || s === "yes" || s === "igen";
}

async function readPayload(request: Request): Promise<LeadPayload> {
  const ct = request.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    return (await request.json()) as LeadPayload;
  }
  // multipart/form-data or x-www-form-urlencoded
  const fd = await request.formData();
  const out: Record<string, string> = {};
  for (const [k, v] of fd.entries()) {
    if (typeof v === "string") out[k] = v;
  }
  return out as LeadPayload;
}

export const POST: APIRoute = async ({ request }) => {
  let payload: LeadPayload;
  try {
    payload = await readPayload(request);
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "Érvénytelen kérés." }), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  // Honeypot — silently accept but discard
  if (payload._honey && payload._honey.trim().length > 0) {
    console.warn("[lead] honeypot tripped — discarding submission");
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const name = (payload.name || "").trim();
  const phone = (payload.phone || "").trim();
  const consent = parseBool(payload.consent);

  if (!name) {
    return new Response(JSON.stringify({ ok: false, error: "A név megadása kötelező." }), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  if (!phone) {
    return new Response(JSON.stringify({ ok: false, error: "A telefonszám megadása kötelező." }), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  if (!consent) {
    return new Response(JSON.stringify({ ok: false, error: "Kérjük, fogadja el az adatvédelmi tájékoztatót." }), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const email = (payload.email || "").trim();
  const source = (payload.source || "kapcsolat").trim().slice(0, 40);
  const fields: Record<string, string> = { name: name.slice(0, 200), phone: phone.slice(0, 60) };
  if (email) fields.email = email.slice(0, 200);
  const postcode = (payload.postcode || "").trim();
  if (postcode) fields.location = `irányítószám ${postcode.slice(0, 10)}`;
  const message = (payload.message || "").trim();
  fields.request = [SOURCE_HU[source] ?? source, message.slice(0, 4000)].filter(Boolean).join(": ");
  if (payload.configuration) fields.questions = `Ajtótervező konfiguráció: ${String(payload.configuration).slice(0, 4000)}`;
  const marketing = parseBool(payload.marketing);

  const rows: [string, string][] = [
    ["Név", fields.name],
    ["Telefon", fields.phone],
    ["E-mail", fields.email],
    ["Hely", fields.location],
    ["Kérés", fields.request],
    ["Konfiguráció", fields.questions],
    ["Hírlevél", marketing ? "kér" : undefined],
  ].filter((r): r is [string, string] => Boolean(r[1]));
  const text = [
    "Új ajánlatkérés érkezett a hubaajto.hu weboldal űrlapjáról.",
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    email ? "Erre a levélre válaszolva közvetlenül az érdeklődőnek ír." : "Az érdeklődő nem adott meg e-mail címet — telefonon érhető el.",
  ].join("\n");
  const html =
    `<p>Új ajánlatkérés érkezett a <b>hubaajto.hu</b> weboldal űrlapjáról.</p>` +
    `<table cellpadding="6" style="border-collapse:collapse;font-family:sans-serif;font-size:14px">` +
    rows.map(([k, v]) => `<tr><td style="color:#6B6F76;vertical-align:top;white-space:nowrap">${k}</td><td>${esc(v).replace(/\n/g, "<br>")}</td></tr>`).join("") +
    `</table><p style="color:#6B6F76;font-size:12px">${email ? "Erre a levélre válaszolva közvetlenül az érdeklődőnek ír." : "Az érdeklődő nem adott meg e-mail címet — telefonon érhető el."}</p>`;

  let emailStatus: string;
  try {
    emailStatus = await mail.send({
      to: mail.orderRecipient(),
      subject: `Új ajánlatkérés a weboldalról: ${fields.name}, ${fields.phone}`,
      text,
      html,
      replyTo: email || undefined,
    });
  } catch (e) {
    emailStatus = `failed: ${(e as Error).message}`.slice(0, 300);
    console.error("[lead] mail failed", e);
  }

  // Always kept, so a lead survives a missing or failing SMTP: Alfred collects it from the inbox.
  try {
    const { conversation } = await create("customer");
    await withConversation(conversation.id, async (c) => {
      const now = new Date().toISOString();
      c.status = "closed";
      c.closedAt = now;
      c.closeReason = "LEAD_FORM";
      c.title = `Weboldali ajánlatkérés: ${fields.name}`;
      c.category = "ORDER";
      c.summary = rows.map(([k, v]) => `${k}: ${v}`).join("\n") + `\nE-mail a műhelynek: ${emailStatus}`;
      c.messages.push({ role: "user", content: text, createdAt: now, attachments: [] });
      c.orders.push({ createdAt: now, fields, attachments: [], emailStatus });
      c.forDeveloper = emailStatus !== "sent";
    });
  } catch (e) {
    console.error("[lead] could not store", e);
    if (emailStatus !== "sent") {
      console.log("[lead]", JSON.stringify({ receivedAt: new Date().toISOString(), ...fields, marketing }));
      return new Response(JSON.stringify({ ok: false, error: "Most nem sikerült elküldeni. Kérjük, hívjon minket telefonon." }), {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
  }
  console.log("[lead] received", source, "email:", emailStatus);

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
};

// Optional GET — surface a tiny health check (useful for Railway HC).
export const GET: APIRoute = async () => {
  return new Response(JSON.stringify({ ok: true, endpoint: "lead", method: "POST only" }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
};
