import dns from "node:dns";
import type { Transporter } from "nodemailer";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDoNotContact, domainAcceptsMail, isDoNotContact, mailStatus, normalizeBlockValue, sendDraftEmail } from "@/lib/mail";
import { createTestDb } from "./helpers/db";

const db = createTestDb();
const { prisma } = db;
afterAll(() => db.cleanup());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function configure(extra: Record<string, string> = {}) {
  vi.stubEnv("SMTP_URL", "smtp://unused.example");
  vi.stubEnv("MAIL_FROM", "Naser <naser@outreach.example>");
  vi.stubEnv("MAIL_OPT_OUT", "[opt-out line]");
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
}

/** A mail server stand-in that records what it was asked to send. */
function fakeTransport(fail?: string) {
  const sent: Record<string, unknown>[] = [];
  const transport = {
    sendMail: vi.fn(async (message: Record<string, unknown>) => {
      if (fail) throw new Error(fail);
      sent.push(message);
      return { messageId: "<abc@outreach.example>" };
    }),
  } as unknown as Transporter;
  return { transport, sent };
}

let campaignId: string;
beforeEach(async () => {
  // No real DNS in tests: every domain has a mail server unless a test says otherwise.
  vi.spyOn(dns.promises, "resolveMx").mockResolvedValue([{ exchange: "mx.example", priority: 10 }]);
  await prisma.sendFailure.deleteMany();
  await prisma.doNotContact.deleteMany();
  await prisma.outreach.deleteMany();
  campaignId = (await prisma.campaign.create({ data: { name: "c", region: "r", niche: "n" } })).id;
});

async function emailDraft(data: { email?: string | null; channel?: string; sentAt?: Date } = {}) {
  const lead = await prisma.business.create({
    data: { campaignId, name: "Klinika", dedupeKey: `k${Math.random()}`, email: data.email === undefined ? "info@klinika.al" : data.email },
  });
  return prisma.outreach.create({
    data: { businessId: lead.id, channel: data.channel ?? "email", subject: "Faqe", openLine: "o", body: "Përshëndetje", sentAt: data.sentAt },
  });
}

describe("sendDraftEmail", () => {
  it("sends with the opt-out line and an unsubscribe header, then records it as sent", async () => {
    configure();
    const draft = await emailDraft();
    const { transport, sent } = fakeTransport();
    const outcome = await sendDraftEmail(prisma, draft.id, { transport, today: "2026-10-15" });

    expect(sent).toEqual([
      {
        from: "Naser <naser@outreach.example>",
        to: "info@klinika.al",
        subject: "Faqe",
        text: "Përshëndetje\n\n[opt-out line]",
        headers: { "List-Unsubscribe": "<mailto:naser@outreach.example?subject=unsubscribe>" },
      },
    ]);
    expect(outcome).toMatchObject({ dryRun: false, messageId: "<abc@outreach.example>" });
    const saved = await prisma.outreach.findUniqueOrThrow({ where: { id: draft.id }, include: { business: true } });
    expect(saved).toMatchObject({ sentVia: "app_email", emailMessageId: "<abc@outreach.example>" });
    expect(saved.sentAt).not.toBeNull();
    expect(saved.business.crmStage).toBe("CONTACTED");
  });

  it.each([
    ["a draft for another channel", { channel: "phone" }, "not_email"],
    ["a lead without an address", { email: null }, "no_address"],
    ["a draft already sent", { sentAt: new Date() }, "already_sent"],
  ])("refuses %s without sending", async (_name, data, kind) => {
    configure();
    const draft = await emailDraft(data);
    const { transport, sent } = fakeTransport();
    await expect(sendDraftEmail(prisma, draft.id, { transport })).rejects.toMatchObject({ kind });
    expect(sent).toEqual([]);
  });

  it("refuses an address, or a whole domain, on the do-not-contact list", async () => {
    configure();
    const { transport, sent } = fakeTransport();
    await addDoNotContact(prisma, "INFO@klinika.al");
    await expect(sendDraftEmail(prisma, (await emailDraft()).id, { transport })).rejects.toMatchObject({ kind: "do_not_contact" });
    await addDoNotContact(prisma, "other.al");
    await expect(sendDraftEmail(prisma, (await emailDraft({ email: "x@other.al" })).id, { transport })).rejects.toMatchObject({
      kind: "do_not_contact",
    });
    expect(sent).toEqual([]);
  });

  it("refuses to send without an opt-out line, naming what's missing", async () => {
    configure({ MAIL_OPT_OUT: "" });
    const { transport } = fakeTransport();
    await expect(sendDraftEmail(prisma, (await emailDraft()).id, { transport })).rejects.toMatchObject({
      kind: "not_configured",
      message: expect.stringContaining("MAIL_OPT_OUT"),
    });
  });

  it("stops at the daily limit", async () => {
    configure({ MAIL_DAILY_LIMIT: "1" });
    const { transport } = fakeTransport();
    await sendDraftEmail(prisma, (await emailDraft()).id, { transport });
    await expect(sendDraftEmail(prisma, (await emailDraft()).id, { transport })).rejects.toMatchObject({ kind: "daily_limit" });
  });

  it("leaves the draft unsent when the mail server refuses it", async () => {
    configure();
    const draft = await emailDraft();
    const { transport } = fakeTransport("550 relay denied");
    await expect(sendDraftEmail(prisma, draft.id, { transport })).rejects.toMatchObject({
      kind: "send_failed",
      message: expect.stringContaining("550 relay denied"),
    });
    expect((await prisma.outreach.findUniqueOrThrow({ where: { id: draft.id } })).sentAt).toBeNull();
  });

  it("builds a dry run exactly, and records nothing", async () => {
    configure({ MAIL_DRY_RUN: "1", SMTP_URL: "" });
    const draft = await emailDraft();
    const outcome = await sendDraftEmail(prisma, draft.id);
    expect(outcome).toMatchObject({ dryRun: true, to: "info@klinika.al", text: "Përshëndetje\n\n[opt-out line]" });
    expect((await prisma.outreach.findUniqueOrThrow({ where: { id: draft.id } })).sentAt).toBeNull();
  });

  it("sends once when asked twice at the same moment", async () => {
    configure();
    const draft = await emailDraft();
    const { transport, sent } = fakeTransport();
    const results = await Promise.allSettled([
      sendDraftEmail(prisma, draft.id, { transport }),
      sendDraftEmail(prisma, draft.id, { transport }),
    ]);
    expect(sent).toHaveLength(1);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});

describe("mailStatus and the do-not-contact list", () => {
  it("says what is missing, and never the SMTP URL", async () => {
    vi.stubEnv("SMTP_URL", "smtps://user:secret@smtp.example");
    const status = await mailStatus(prisma);
    expect(status).toMatchObject({ ready: false, missing: ["MAIL_FROM", "MAIL_OPT_OUT"], dailyLimit: 20 });
    expect(JSON.stringify(status)).not.toContain("secret");
  });

  it("accepts an address or a domain, and nothing else", () => {
    expect(normalizeBlockValue(" Info@Klinika.AL ")).toBe("info@klinika.al");
    expect(normalizeBlockValue("@klinika.al")).toBe("klinika.al");
    expect(normalizeBlockValue("not a thing")).toBeNull();
  });

  it("matches the list without regard to case", async () => {
    await addDoNotContact(prisma, "klinika.al");
    expect(await isDoNotContact(prisma, "Dr@KLINIKA.al")).toBe(true);
    expect(await isDoNotContact(prisma, "dr@klinika.com")).toBe(false);
  });
});

describe("sending: problems found in review", () => {
  it("keeps to the daily limit when two different drafts are sent at the same moment", async () => {
    configure({ MAIL_DAILY_LIMIT: "1" });
    const { transport, sent } = fakeTransport();
    const results = await Promise.allSettled([
      sendDraftEmail(prisma, (await emailDraft()).id, { transport }),
      sendDraftEmail(prisma, (await emailDraft()).id, { transport }),
    ]);
    expect(sent).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("says plainly when an email went out but couldn't be recorded, instead of inviting a retry", async () => {
    configure();
    const draft = await emailDraft();
    const transport = {
      sendMail: vi.fn(async () => {
        await prisma.outreach.delete({ where: { id: draft.id } }); // the record is gone by the time it is saved
        return { messageId: "<x@outreach.example>" };
      }),
    } as unknown as Transporter;
    await expect(sendDraftEmail(prisma, draft.id, { transport })).rejects.toMatchObject({
      kind: "sent_not_recorded",
      message: expect.stringMatching(/WAS sent.*Don't send it again/),
    });
  });

  it("records how it was sent in the same write as the send itself", async () => {
    configure();
    const draft = await emailDraft();
    await sendDraftEmail(prisma, draft.id, { transport: fakeTransport().transport });
    expect(await prisma.outreach.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({
      sentVia: "app_email",
      emailMessageId: "<abc@outreach.example>",
    });
  });

  it("blocks the subdomains of a blocked domain", async () => {
    await addDoNotContact(prisma, "klinika.al");
    expect(await isDoNotContact(prisma, "info@klinika.al")).toBe(true);
    expect(await isDoNotContact(prisma, "info@mail.klinika.al")).toBe(true);
    expect(await isDoNotContact(prisma, "x@a.b.klinika.al")).toBe(true);
    expect(await isDoNotContact(prisma, "info@notklinika.al")).toBe(false);
    expect(await isDoNotContact(prisma, "info@al")).toBe(false);
  });

  it("won't send a draft written before the web check found the business a website", async () => {
    configure();
    const draft = await emailDraft();
    await prisma.business.update({ where: { id: draft.businessId }, data: { onlineCheck: "found", onlineCheckedAt: new Date(Date.now() + 1000) } });
    const { transport, sent } = fakeTransport();
    await expect(sendDraftEmail(prisma, draft.id, { transport })).rejects.toMatchObject({ kind: "outdated" });
    expect(sent).toHaveLength(0);
  });
});


describe("domainAcceptsMail", () => {
  it("accepts a domain with mail servers and refuses one with none", async () => {
    expect(await domainAcceptsMail("a@x.al", async () => [{}])).toBe(true);
    expect(await domainAcceptsMail("a@x.al", async () => [])).toBe(false);
  });
  it("refuses on a definite 'no such domain' but lets a timeout through", async () => {
    const fail = (code: string) => async () => {
      throw Object.assign(new Error(code), { code });
    };
    expect(await domainAcceptsMail("a@x.al", fail("ENOTFOUND"))).toBe(false);
    expect(await domainAcceptsMail("a@x.al", fail("ETIMEOUT"))).toBe(true);
  });
});

describe("mail safety", () => {
  it("refuses an address whose domain has no mail server, and sends nothing", async () => {
    configure();
    const draft = await emailDraft();
    const { transport, sent } = fakeTransport();
    await expect(sendDraftEmail(prisma, draft.id, { transport, resolveMx: async () => [] })).rejects.toMatchObject({
      kind: "no_mail_server",
    });
    expect(sent).toHaveLength(0);
  });

  it("records a permanent rejection, and a timeout is not recorded", async () => {
    configure();
    const draft = await emailDraft();
    const rejecting = {
      sendMail: vi.fn(async () => {
        throw Object.assign(new Error("550 no such user"), { responseCode: 550 });
      }),
    } as unknown as Transporter;
    await expect(sendDraftEmail(prisma, draft.id, { transport: rejecting })).rejects.toMatchObject({ kind: "send_failed" });
    expect(await prisma.sendFailure.count()).toBe(1);

    const { transport } = fakeTransport("connect ETIMEDOUT");
    await expect(sendDraftEmail(prisma, draft.id, { transport })).rejects.toMatchObject({ kind: "send_failed" });
    expect(await prisma.sendFailure.count()).toBe(1);
  });

  it("pauses sending after 3 rejections above the limit, and not before", async () => {
    configure();
    for (let i = 0; i < 2; i++) await prisma.sendFailure.create({ data: { address: `a${i}@x.al`, code: 550, message: "m" } });
    expect((await mailStatus(prisma)).paused).toBe(false);
    await prisma.sendFailure.create({ data: { address: "a3@x.al", code: 550, message: "m" } });
    const status = await mailStatus(prisma);
    expect(status).toMatchObject({ paused: true, ready: false, rejectedLastWeek: 3 });

    const draft = await emailDraft();
    const { transport, sent } = fakeTransport();
    await expect(sendDraftEmail(prisma, draft.id, { transport })).rejects.toMatchObject({ kind: "paused" });
    expect(sent).toHaveLength(0);
  });

  it("does not pause when the rejections are a small share of what was sent, or the limit is 0", async () => {
    configure();
    for (let i = 0; i < 3; i++) await prisma.sendFailure.create({ data: { address: `a${i}@x.al`, code: 550, message: "m" } });
    const lead = await prisma.business.create({ data: { campaignId, name: "L", dedupeKey: "l1" } });
    for (let i = 0; i < 100; i++) {
      await prisma.outreach.create({
        data: { businessId: lead.id, channel: "email", openLine: "o", body: "b", sentAt: new Date(), sentVia: "app_email" },
      });
    }
    expect((await mailStatus(prisma)).paused).toBe(false); // 3 of 103 is under 5%
    vi.stubEnv("MAIL_BOUNCE_LIMIT", "0");
    expect((await mailStatus(prisma)).paused).toBe(false);
  });

  it("ignores rejections older than a week", async () => {
    configure();
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 3; i++) await prisma.sendFailure.create({ data: { address: `a${i}@x.al`, code: 550, message: "m", createdAt: old } });
    expect((await mailStatus(prisma)).paused).toBe(false);
  });
});


describe("footer and warm-up", () => {
  it("adds the postal address under the opt-out line when set", async () => {
    configure({ MAIL_POSTAL_ADDRESS: "Rruga 1, Prishtinë" });
    const draft = await emailDraft();
    const { transport, sent } = fakeTransport();
    await sendDraftEmail(prisma, draft.id, { transport });
    expect(sent[0].text).toBe("Përshëndetje\n\n[opt-out line]\n\nRruga 1, Prishtinë");
  });

  it("starts at 5 a day and grows by 3 a day, capped at the daily limit", async () => {
    configure({ MAIL_WARMUP: "1", MAIL_DAILY_LIMIT: "20" });
    expect((await mailStatus(prisma)).dailyLimit).toBe(5);
    const lead = await prisma.business.create({ data: { campaignId, name: "L", dedupeKey: "w1" } });
    const first = new Date("2026-12-01T10:00:00Z");
    await prisma.outreach.create({
      data: { businessId: lead.id, channel: "email", openLine: "o", body: "b", sentAt: first, sentVia: "app_email" },
    });
    const at = (day: number) => mailStatus(prisma, new Date(first.getTime() + day * 86_400_000 + 1000));
    expect((await at(0)).dailyLimit).toBe(5);
    expect((await at(2)).dailyLimit).toBe(11);
    expect((await at(10)).dailyLimit).toBe(20);
    expect((await at(2)).warmingUp).toBe(true);
  });

  it("refuses the sixth email on day one of a warm-up", async () => {
    configure({ MAIL_WARMUP: "1" });
    const lead = await prisma.business.create({ data: { campaignId, name: "L", dedupeKey: "w2" } });
    for (let i = 0; i < 5; i++) {
      await prisma.outreach.create({
        data: { businessId: lead.id, channel: "email", openLine: "o", body: "b", sentAt: new Date(), sentVia: "app_email" },
      });
    }
    const draft = await emailDraft();
    const { transport } = fakeTransport();
    await expect(sendDraftEmail(prisma, draft.id, { transport })).rejects.toMatchObject({ kind: "daily_limit" });
  });

  it("has no warm-up unless MAIL_WARMUP=1", async () => {
    configure({ MAIL_DAILY_LIMIT: "20" });
    expect((await mailStatus(prisma)).dailyLimit).toBe(20);
  });
});
