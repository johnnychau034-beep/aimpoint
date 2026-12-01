import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Relay from an Aimpoint webhook bot to a Claude Code scheduled task (routine).
 *
 * Aimpoint's webhook backend (bot-dispatch.ts `webhook`) POSTs a signed JSON event and can't add an
 * Authorization header, while Claude's `/fire` endpoint needs the routine's bearer token. The route at
 * /api/relay/claude/[slot] sits between them: it checks the Aimpoint signature, drops repeats, and fires
 * the routine configured for that slot. Pure helpers live here so they can be tested without a server.
 *
 * Config per slot (letters, digits, `-` or `_`; `game-engine` reads RELAY_GAME_ENGINE_*):
 *   RELAY_<SLOT>_WEBHOOK_SECRET  the signing secret Aimpoint shows for the webhook bot
 *   RELAY_<SLOT>_TRIGGER_ID      the routine's id (trig_...)
 *   RELAY_<SLOT>_TOKEN           the routine's API trigger token (sk-ant-oat01-...)
 * A slot with any of the three unset answers 404, so the route is off until it is configured.
 */

/** Events that start a run. ping answers 200 (Aimpoint's connection test); task.stopped and others are acknowledged and ignored. */
export const FIRE_EVENTS = new Set([
  "task.assigned",
  "task.handoff",
  "task.resumed",
  "task.ready",
  "task.triage",
  "task.mentioned",
  "task.closeout",
]);

/** How far the signed timestamp may be from now. Aimpoint signs each attempt afresh, so retries pass. */
export const MAX_SKEW_SECONDS = 300;
/** /fire accepts at most 65,536 characters of text. */
export const MAX_FIRE_TEXT = 65_536;
/** Default quiet period for the same slot, task and event, so a burst of events starts one run. */
export const DEFAULT_COOLDOWN_SECONDS = 600;

export type SlotConfig = { slot: string; secret: string; triggerId: string; token: string };

export function slotEnvName(slot: string): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(slot)) return null;
  return slot.toUpperCase().replace(/-/g, "_");
}

export function slotConfig(slot: string, env: Record<string, string | undefined>): SlotConfig | null {
  const name = slotEnvName(slot);
  if (!name) return null;
  const secret = env[`RELAY_${name}_WEBHOOK_SECRET`]?.trim();
  const triggerId = env[`RELAY_${name}_TRIGGER_ID`]?.trim();
  const token = env[`RELAY_${name}_TOKEN`]?.trim();
  if (!secret || !triggerId || !token) return null;
  if (!/^trig_[A-Za-z0-9]+$/.test(triggerId)) return null;
  return { slot: name, secret, triggerId, token };
}

export function cooldownSeconds(env: Record<string, string | undefined>): number {
  const n = Number(env.RELAY_COOLDOWN_SECONDS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_COOLDOWN_SECONDS;
}

/** Checks `X-Aimpoint-Signature: sha256=HMAC(secret, "<timestamp>.<body>")` and the timestamp's age. */
export function verifySignature(
  secret: string,
  timestamp: string | null,
  body: string,
  signature: string | null,
  nowSeconds: number,
): { ok: true } | { ok: false; error: string } {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) return { ok: false, error: "Missing or bad timestamp." };
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return { ok: false, error: "Timestamp too old." };
  const m = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "");
  if (!m) return { ok: false, error: "Missing or bad signature." };
  const want = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  const got = Buffer.from(m[1], "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, error: "Signature does not match." };
  return { ok: true };
}

export type AimpointEvent = {
  type?: string;
  id?: string;
  bot?: { id?: string; name?: string };
  org?: { slug?: string; name?: string };
  task?: { key?: string; title?: string } | null;
  prompt?: string;
  followUp?: boolean;
  retry?: boolean;
};

export function taskKeyOf(ev: AimpointEvent): string | null {
  const k = ev.task && typeof ev.task === "object" ? ev.task.key : undefined;
  return typeof k === "string" && k ? k : null;
}

/**
 * The text sent to /fire. Claude wraps it as untrusted data; the routine's own prompt says to read the
 * task key from it and work that task through Aimpoint, so the task itself (read with get_task) is the source.
 */
export function fireText(ev: AimpointEvent, event: string): string {
  const key = taskKeyOf(ev) ?? "(none)";
  const title = ev.task && typeof ev.task === "object" && typeof ev.task.title === "string" ? ev.task.title : "";
  const lines = [
    `Aimpoint event: ${event}`,
    `Task: ${key}${title ? ` "${title}"` : ""}`,
    `Bot: ${ev.bot?.name ?? "(unknown)"}`,
    ev.org?.name ? `Workspace: ${ev.org.name}` : null,
    ev.followUp ? "Follow-up: the earlier run on this task ended without complete_task." : null,
    ev.retry ? "Retry: a person asked for this hand-off again." : null,
  ].filter((l): l is string => l !== null);
  const head = `${lines.join("\n")}\n\nAimpoint's message to the bot:\n\n`;
  const prompt = typeof ev.prompt === "string" ? ev.prompt : "";
  const room = MAX_FIRE_TEXT - head.length - 40;
  return head + (prompt.length > room ? `${prompt.slice(0, room)}\n\n[cut: read the task with get_task]` : prompt);
}
