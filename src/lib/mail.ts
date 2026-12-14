import { promises as dns } from "node:dns";
import nodemailer, { type Transporter } from "nodemailer";
import type { PrismaClient } from "@/generated/prisma/client";
import { normalizeEmail } from "./contacts";
import { markOutreachSent } from "./leads";

/**
 * Sending a drafted email from the app, through any SMTP mailbox. Every send
 * passes the same checks, in this order: the draft exists and is an unsent
 * email, the lead has a usable address, the address is not on the
 * do-not-contact list, sending is configured (including the opt-out line),
 * and the daily limit isn't reached.
 *
 * Configuration (see .env.example):
 * - SMTP_URL: e.g. smtps://user:password@smtp.example.com:465
 * - MAIL_FROM: e.g. "Naser <naser@outreach.example.al>"
 * - MAIL_OPT_OUT: the line appended to every email, in its language, telling
 *   the reader how to stop further messages. Required: no email goes out
 *   without one.
 * - MAIL_DAILY_LIMIT: emails per 24 hours, default 20. Low volume protects
 *   the sending domain's reputation.
 * - MAIL_DRY_RUN=1: build the email exactly as it would be sent, but don't
 *   send it or mark it sent.
 * - MAIL_POSTAL_ADDRESS: optional. A postal address added under the opt-out
 *   line; some countries' rules (CAN-SPAM, for one) require it.
 * - MAIL_WARMUP=1: optional. A new mailbox that suddenly sends 20 a day looks
 *   like spam. With this on, the limit starts at 5 a day and grows by 3 each
 *   day since the first email the app sent, up to MAIL_DAILY_LIMIT.
 * - MAIL_BOUNCE_LIMIT: percent of the last 7 days' attempts the server may
 *   reject for good before sending pauses, default 5 (and at least 3
 *   rejections). Set 0 to turn the pause off.
 *
 * An address whose domain has no mail server is refused before sending.
 */

export interface MailConfig {
  smtpUrl: string | null;
  from: string | null;
  optOut: string | null;
  postalAddress: string | null;
  warmup: boolean;
  dailyLimit: number;
  dryRun: boolean;
  bouncePercent: number;
}

export function mailConfig(): MailConfig {
  const limit = Number(process.env.MAIL_DAILY_LIMIT);
  const bounce = Number(process.env.MAIL_BOUNCE_LIMIT ?? "5");
  return {
    smtpUrl: process.env.SMTP_URL?.trim() || null,
    from: process.env.MAIL_FROM?.trim() || null,
    optOut: process.env.MAIL_OPT_OUT?.trim() || null,
    postalAddress: process.env.MAIL_POSTAL_ADDRESS?.trim() || null,
    warmup: process.env.MAIL_WARMUP === "1",
    dailyLimit: Number.isInteger(limit) && limit > 0 ? limit : 20,
    dryRun: process.env.MAIL_DRY_RUN === "1",
    bouncePercent: Number.isFinite(bounce) && bounce >= 0 ? bounce : 5,
  };
}

/** What is still missing before the app may send, by setting name. */
function missingSettings(config: MailConfig): string[] {
  return [
    !config.dryRun && !config.smtpUrl && "SMTP_URL",
    !config.from && "MAIL_FROM",
    !config.optOut && "MAIL_OPT_OUT",
  ].filter((s): s is string => Boolean(s));
}

const DAY_MS = 24 * 60 * 60 * 1000;

function sentInLastDay(prisma: PrismaClient, now: Date) {
  return prisma.outreach.count({ where: { sentVia: "app_email", sentAt: { gt: new Date(now.getTime() - DAY_MS) } } });
}

const WEEK_MS = 7 * DAY_MS;
const MIN_REJECTIONS = 3;

/**
 * Whether too many recent sends were rejected for good. Only the server's
 * permanent answers count (a timeout says nothing about the address), and
 * never fewer than three, so one typo can't stop all sending.
 */
async function bounceHealth(prisma: PrismaClient, config: MailConfig, now: Date) {
  const since = new Date(now.getTime() - WEEK_MS);
  const [rejected, sent] = await Promise.all([
    prisma.sendFailure.count({ where: { createdAt: { gt: since } } }),
    prisma.outreach.count({ where: { sentVia: "app_email", sentAt: { gt: since } } }),
  ]);
  const paused =
    config.bouncePercent > 0 && rejected >= MIN_REJECTIONS && (rejected / (rejected + sent)) * 100 > config.bouncePercent;
  return { paused, rejected };
}

export type MxResolver = (domain: string) => Promise<unknown[]>;

async function resolveMailHosts(domain: string): Promise<unknown[]> {
  try {
    return await dns.resolveMx(domain);
  } catch (err) {
    // No MX record: a domain with only an address record still receives mail.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENODATA" && code !== "ENOTFOUND") throw err;
    return [...(await dns.resolve4(domain).catch(() => [])), ...(await dns.resolve6(domain).catch(() => []))];
  }
}

/**
 * Whether the address's domain can receive mail at all. Only a definite
 * "no such domain / no mail server" answer says no; a timeout or a failing
 * resolver lets the send go on, since it says nothing about the address.
 */
export async function domainAcceptsMail(email: string, resolve: MxResolver = resolveMailHosts): Promise<boolean> {
  const domain = email.split("@")[1]?.toLowerCase();
  if (!domain) return false;
  try {
    return (await resolve(domain)).length > 0;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENODATA" && code !== "ENOTFOUND";
  }
}

/** A permanent rejection by the mail server: SMTP 5xx. */
function permanentCode(err: unknown): number | null {
  const code = (err as { responseCode?: unknown })?.responseCode;
  return typeof code === "number" && code >= 500 && code < 600 ? code : null;
}

const WARMUP_START = 5;
const WARMUP_STEP = 3;

/** How many emails may go out per 24 hours today: the daily limit, or less while a new mailbox warms up. */
export async function effectiveDailyLimit(prisma: PrismaClient, config: MailConfig, now: Date): Promise<number> {
  if (!config.warmup) return config.dailyLimit;
  const first = await prisma.outreach.findFirst({
    where: { sentVia: "app_email", sentAt: { not: null } },
    orderBy: { sentAt: "asc" },
    select: { sentAt: true },
  });
  const days = first?.sentAt ? Math.max(0, Math.floor((now.getTime() - first.sentAt.getTime()) / DAY_MS)) : 0;
  return Math.min(config.dailyLimit, WARMUP_START + WARMUP_STEP * days);
}

export interface MailStatus {
  ready: boolean;
  dryRun: boolean;
  from: string | null;
  missing: string[];
  dailyLimit: number;
  /** MAIL_WARMUP is on, so dailyLimit may be lower than MAIL_DAILY_LIMIT. */
  warmingUp: boolean;
  sentLastDay: number;
  /** Sending is paused because too many recent addresses were rejected for good. */
  paused: boolean;
  rejectedLastWeek: number;
}

/** Whether the app can send right now, and why not if it can't. */
export async function mailStatus(prisma: PrismaClient, now = new Date()): Promise<MailStatus> {
  const config = mailConfig();
  const missing = missingSettings(config);
  const health = await bounceHealth(prisma, config, now);
  return {
    ready: missing.length === 0 && !health.paused,
    paused: health.paused,
    rejectedLastWeek: health.rejected,
    dryRun: config.dryRun,
    from: config.from,
    missing,
    dailyLimit: await effectiveDailyLimit(prisma, config, now),
    warmingUp: config.warmup,
    sentLastDay: await sentInLastDay(prisma, now),
  };
}

export type MailErrorKind =
  | "not_found"
  | "already_sent"
  | "in_progress"
  | "not_email"
  | "no_address"
  | "do_not_contact"
  | "not_configured"
  | "daily_limit"
  | "no_mail_server"
  | "paused"
  | "outdated"
  | "send_failed"
  | "sent_not_recorded";

export class MailError extends Error {
  constructor(
    readonly kind: MailErrorKind,
    message: string
  ) {
    super(message);
    this.name = "MailError";
  }
}

/** A do-not-contact entry: an email address, or a whole domain. */
export function normalizeBlockValue(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  const email = normalizeEmail(value);
  if (email) return email.toLowerCase();
  const domain = value.replace(/^@/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(domain) ? domain : null;
}

/**
 * Every do-not-contact entry that covers an address: the address itself, its
 * domain, and the domains above it (blocking klinika.al blocks info@mail.klinika.al).
 */
export function blockCandidates(email: string): string[] {
  const address = email.toLowerCase();
  const labels = (address.split("@")[1] ?? "").split(".").filter(Boolean);
  const domains = labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
  return [address, ...domains];
}

/** Whether an address, or its domain, is on the do-not-contact list. */
export async function isDoNotContact(prisma: PrismaClient, email: string): Promise<boolean> {
  return (await prisma.doNotContact.count({ where: { value: { in: blockCandidates(email) } } })) > 0;
}

// Drafts being sent right now, for the whole process: a double click or a
// second tab must not send the same email twice.
const globalForMail = globalThis as unknown as { sendingDrafts?: Set<string> };
const sending = () => (globalForMail.sendingDrafts ??= new Set<string>());

// One send at a time for the whole process, from the daily-limit check to the
// record of the send. Two different drafts sent at once (two tabs) would
// otherwise both read a count below the limit, and both go out.
const globalForQueue = globalThis as unknown as { sendQueue?: Promise<unknown> };
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = (globalForQueue.sendQueue ?? Promise.resolve()).then(task, task);
  globalForQueue.sendQueue = run.catch(() => undefined);
  return run;
}

export interface SendOutcome {
  dryRun: boolean;
  to: string;
  from: string;
  subject: string;
  text: string;
  messageId: string | null;
}

/** The address part of "Name <a@b>", for the unsubscribe header. */
function addressOf(from: string): string {
  return /<([^>]+)>/.exec(from)?.[1] ?? from;
}

/**
 * Sends one drafted email and records it as sent. A failed send leaves the
 * draft unsent and says why; a dry run builds the email and records nothing.
 */
export async function sendDraftEmail(
  prisma: PrismaClient,
  outreachId: string,
  options: { today?: string; now?: Date; transport?: Transporter; resolveMx?: MxResolver } = {}
): Promise<SendOutcome> {
  const lock = sending();
  if (lock.has(outreachId)) throw new MailError("in_progress", "This email is already being sent.");
  lock.add(outreachId);
  try {
    const now = options.now ?? new Date();
    const draft = await prisma.outreach.findUnique({ where: { id: outreachId }, include: { business: true } });
    if (!draft) throw new MailError("not_found", "Draft not found");
    if (draft.sentAt) throw new MailError("already_sent", "This draft has already been sent.");
    if (draft.channel !== "email") throw new MailError("not_email", "Only an email draft can be sent from the app.");
    // The web check found a site after this was written: "you have no website" is no longer true.
    const lead = draft.business;
    if (lead.onlineCheck === "found" && lead.onlineCheckedAt && draft.createdAt < lead.onlineCheckedAt) {
      throw new MailError("outdated", "A website was found for this business after this draft was written. Write a new draft first.");
    }
    const to = normalizeEmail(draft.business.email);
    if (!to) throw new MailError("no_address", "This lead has no usable email address.");
    if (await isDoNotContact(prisma, to)) {
      throw new MailError("do_not_contact", `${to} is on the do-not-contact list.`);
    }

    const config = mailConfig();
    const missing = missingSettings(config);
    if (missing.length) {
      throw new MailError("not_configured", `Sending isn't set up. Set ${missing.join(", ")} in .env.`);
    }
    if (!(await domainAcceptsMail(to, options.resolveMx))) {
      throw new MailError("no_mail_server", `${to.split("@")[1]} has no mail server, so ${to} can't receive email.`);
    }
    const subject = draft.subject ?? "";
    const text = [draft.body, config.optOut, config.postalAddress].filter(Boolean).join("\n\n");
    const message = {
      from: config.from!,
      to,
      subject,
      text,
      headers: { "List-Unsubscribe": `<mailto:${addressOf(config.from!)}?subject=unsubscribe>` },
    };
    const outcome = { to, from: config.from!, subject, text };

    const transport =
      options.transport ?? nodemailer.createTransport(config.dryRun ? { jsonTransport: true } : config.smtpUrl!);
    return oneAtATime(async () => {
      if (!config.dryRun && (await bounceHealth(prisma, config, now)).paused) {
        throw new MailError(
          "paused",
          "Sending is paused: too many recent addresses were rejected by their mail servers. Check the addresses, or raise MAIL_BOUNCE_LIMIT."
        );
      }
      const limit = await effectiveDailyLimit(prisma, config, now);
      if ((await sentInLastDay(prisma, now)) >= limit) {
        throw new MailError(
          "daily_limit",
          config.warmup && limit < config.dailyLimit
            ? `The warm-up limit of ${limit} emails per 24 hours is reached; it grows each day. Try again later.`
            : `The limit of ${limit} emails per 24 hours is reached. Try again later, or raise MAIL_DAILY_LIMIT.`
        );
      }
      let messageId: string | null;
      try {
        messageId = (await transport.sendMail(message)).messageId ?? null;
      } catch (err) {
        const code = permanentCode(err);
        if (code && !config.dryRun) {
          await prisma.sendFailure
            .create({ data: { address: to, code, message: (err instanceof Error ? err.message : "").slice(0, 300) } })
            .catch(() => undefined);
        }
        throw new MailError("send_failed", `The mail server refused it: ${err instanceof Error ? err.message : "unknown error"}`);
      }
      if (config.dryRun) return { dryRun: true, ...outcome, messageId: null };

      // Sent and recorded in one write. If the record fails after a real send, say so:
      // a plain error would invite a retry, and the business would get the email twice.
      try {
        await markOutreachSent(prisma, outreachId, { now, today: options.today, sentVia: "app_email", emailMessageId: messageId });
      } catch {
        throw new MailError(
          "sent_not_recorded",
          `The email to ${to} WAS sent, but could not be saved as sent. Don't send it again: mark the draft as sent by hand.`
        );
      }
      return { dryRun: false, ...outcome, messageId };
    });
  } finally {
    lock.delete(outreachId);
  }
}

export function listDoNotContact(prisma: PrismaClient) {
  return prisma.doNotContact.findMany({ orderBy: { createdAt: "desc" } });
}

/** Adds an address or domain; adding one that is already listed just keeps it. */
export async function addDoNotContact(prisma: PrismaClient, raw: string, reason?: string | null) {
  const value = normalizeBlockValue(raw);
  if (!value) throw new MailError("no_address", `"${raw}" is not an email address or a domain.`);
  return prisma.doNotContact.upsert({ where: { value }, create: { value, reason: reason?.trim() || null }, update: {} });
}

export async function removeDoNotContact(prisma: PrismaClient, id: string) {
  const result = await prisma.doNotContact.deleteMany({ where: { id } });
  if (result.count === 0) throw new MailError("not_found", "Not on the list");
}
