import { getDb } from "@/lib/db";
import {
  FIRE_EVENTS,
  slotConfig,
  cooldownSeconds,
  verifySignature,
  taskKeyOf,
  fireText,
  type AimpointEvent,
} from "@/lib/claude-relay-core";

/**
 * POST /api/relay/claude/<slot>: point an Aimpoint webhook bot here to start a Claude Code scheduled task
 * when the bot gets work. See lib/claude-relay-core.ts for the config. Off (404) until the slot's three
 * RELAY_<SLOT>_* variables are set.
 *
 * - Checks the Aimpoint signature, then drops a delivery id it has already handled (Aimpoint retries share one).
 * - Starts at most one run per slot, task and event within RELAY_COOLDOWN_SECONDS (default 600).
 * - If /fire fails, it forgets the delivery and answers 502, so Aimpoint's own retry tries again.
 */
export const dynamic = "force-dynamic";

const FIRE_TIMEOUT_MS = 10_000;

type RelayDoc = { _id: string; slot: string; event: string; taskKey: string | null; at: Date; session?: string };

let indexed: Promise<unknown> | null = null;

async function relays() {
  const col = (await getDb()).collection<RelayDoc>("claudeRelays");
  indexed ??= Promise.all([
    col.createIndex({ at: 1 }, { expireAfterSeconds: 7 * 86_400 }),
    col.createIndex({ slot: 1, taskKey: 1, event: 1, at: -1 }),
  ]).catch(() => (indexed = null));
  await indexed;
  return col;
}

export async function POST(req: Request, ctx: { params: Promise<{ slot: string }> }) {
  const { slot } = await ctx.params;
  const cfg = slotConfig(slot, process.env);
  if (!cfg) return Response.json({ error: "Not found" }, { status: 404 });

  const body = await req.text();
  const check = verifySignature(
    cfg.secret,
    req.headers.get("x-aimpoint-timestamp"),
    body,
    req.headers.get("x-aimpoint-signature"),
    Math.floor(Date.now() / 1000),
  );
  if (!check.ok) return Response.json({ error: check.error }, { status: 401 });

  let ev: AimpointEvent;
  try {
    ev = JSON.parse(body) as AimpointEvent;
  } catch {
    return Response.json({ error: "Body is not JSON." }, { status: 400 });
  }
  const event = req.headers.get("x-aimpoint-event") ?? ev.type ?? "";
  if (event === "ping") return Response.json({ ok: true, ping: true });
  if (!FIRE_EVENTS.has(event)) return Response.json({ ok: true, ignored: event });

  const delivery = req.headers.get("x-aimpoint-delivery") ?? ev.id;
  if (!delivery) return Response.json({ error: "Missing delivery id." }, { status: 400 });
  const id = `${cfg.slot}:${delivery}`;
  const taskKey = taskKeyOf(ev);
  const col = await relays();

  const cool = cooldownSeconds(process.env);
  if (cool > 0 && taskKey) {
    const recent = await col.findOne({ slot: cfg.slot, taskKey, event, at: { $gt: new Date(Date.now() - cool * 1000) } });
    if (recent && recent._id !== id) return Response.json({ ok: true, skipped: "cooldown", session: recent.session ?? null });
  }

  try {
    await col.insertOne({ _id: id, slot: cfg.slot, event, taskKey, at: new Date() });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return Response.json({ ok: true, skipped: "duplicate" });
    throw e;
  }

  let res: Response;
  try {
    res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${cfg.triggerId}/fire`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: fireText(ev, event) }),
      signal: AbortSignal.timeout(FIRE_TIMEOUT_MS),
    });
  } catch {
    await col.deleteOne({ _id: id });
    return Response.json({ error: "Claude did not answer." }, { status: 502 });
  }
  if (!res.ok) {
    await col.deleteOne({ _id: id });
    // Never echo the token; pass Claude's status and error type only.
    let type = "";
    try {
      type = ((await res.json()) as { error?: { type?: string } }).error?.type ?? "";
    } catch {}
    return Response.json({ error: `Claude answered ${res.status}${type ? ` (${type})` : ""}.` }, { status: 502 });
  }
  const out = (await res.json().catch(() => ({}))) as { claude_code_session_url?: string };
  const session = out.claude_code_session_url ?? null;
  if (session) await col.updateOne({ _id: id }, { $set: { session } });
  return Response.json({ ok: true, fired: true, session });
}
