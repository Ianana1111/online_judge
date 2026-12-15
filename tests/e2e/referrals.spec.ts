import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
test.skip(process.env.RUN_FULL_SITE_E2E !== "1", "Requires the managed local API and disposable database");

const API = "http://127.0.0.1:55440";
// Matches scripts/serve-test-api.mjs: the managed test API's local judge-callback token.
const INTERNAL_TOKEN = "local-e2e-judge-callback";

async function expectAccessible(page: Page, label: string) {
  // Next streams <title> separately, so it can arrive after the content; axe reports a page without one.
  await expect(page).toHaveTitle(/\S/);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  expect.soft(axe.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })), label).toEqual([]);
  expect.soft(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 2), `${label}: no horizontal overflow`).toBe(false);
}

test("an invite link turns a friend's signup, verification and first AC into a month of Pro for both of them", async ({ browser, page }, info) => {
  test.setTimeout(300_000);
  const dbUrl = new URL(process.env.DATABASE_URL ?? "invalid:");
  if (dbUrl.hostname !== "127.0.0.1" || dbUrl.port !== "55432" || dbUrl.pathname !== "/oj_test") throw new Error("Disposable test database required");
  const requireApi = createRequire(resolve(__dirname, "../../apps/api/package.json"));
  const { PrismaClient } = requireApi("@prisma/client"), argon2 = requireApi("argon2");
  const db = new PrismaClient({ errorFormat: "minimal" });
  const suffix = randomUUID().replaceAll("-", "").slice(0, 10), password = `Local_${randomUUID()}!`;
  const ids: string[] = [];
  let problemId: string | undefined;
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  try {
    const inviter = await db.user.create({ data: { handle: `inviter_${suffix}`, email: `inviter_${suffix}@example.test`, passwordHash: await argon2.hash(password),
      emailVerifiedAt: new Date(), settings: { uiLocale: "zh-TW", profileSetupDismissed: true, onboardingDismissed: true } } });
    ids.push(inviter.id);
    const problem = await db.problem.create({ data: { slug: `invite-sum-${suffix}`, title: "兩數相加", statementMd: "輸出 a + b。", testCases: { create: { ord: 0, input: "1 2\n", output: "3\n" } } } });
    problemId = problem.id;

    // A: open the invite page and copy the personal link.
    await page.addInitScript(() => { localStorage.setItem("locale", "zh-TW"); });
    expect((await page.context().request.post(`${API}/auth/login`, { data: { handle: inviter.handle, password } })).ok()).toBe(true);
    await page.goto("/invite");
    await expect(page.getByRole("heading", { name: "邀請好友，你們都能獲得 Pro" })).toBeVisible();
    await expect(page.getByText("還沒有朋友透過你的連結加入")).toBeVisible();
    const linkInput = page.getByRole("textbox", { name: "邀請連結" });
    await expect(linkInput).toHaveValue(/\/i\/[23456789A-HJKMNP-Z]{8}$/);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "複製連結" }).click();
    await expect(page.getByRole("status").filter({ hasText: "已複製" })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(await linkInput.inputValue());
    await expectAccessible(page, "invite page (empty)");
    await shot("01-invite-empty");

    // B: a fresh browser opens the link, browses first, then signs up with email.
    const { viewport, isMobile, hasTouch, userAgent, deviceScaleFactor } = info.project.use;
    const friend = await browser.newContext({ baseURL: "http://127.0.0.1:55430", viewport, isMobile, hasTouch, userAgent, deviceScaleFactor, locale: "zh-TW" });
    const b = await friend.newPage();
    await b.addInitScript(() => { localStorage.setItem("locale", "zh-TW"); });
    await b.goto(new URL(copied).pathname);
    await expect(b.getByRole("heading", { name: `${inviter.handle} 邀請你一起在 judge. 練程式` })).toBeVisible();
    await expect(b.locator('meta[property="og:title"]')).toHaveAttribute("content", `${inviter.handle} 邀請你加入 judge.，送你 1 個月 Pro`);
    await expect(b.getByText("現在加入，免費送你 1 個月 Pro")).toBeVisible();
    await expect(b.getByRole("link", { name: "接受邀請，領取 1 個月 Pro" })).toBeVisible();
    await expect(b.locator('meta[property="og:image"]')).toHaveAttribute("content", /\/i\/[A-Z0-9]{8}\/opengraph-image/);
    await expectAccessible(b, "invite landing");
    await b.screenshot({ path: info.outputPath("02-invite-landing.png"), fullPage: true });
    await b.getByRole("link", { name: "先逛逛題目" }).click();
    await expect(b).toHaveURL(/\/problems/);
    await b.goto("/register");
    await expect(b.getByText(`${inviter.handle} 邀請你加入 judge.`)).toBeVisible();
    await expect(b.getByText("你的歡迎禮：1 個月 Pro")).toBeVisible();
    await expectAccessible(b, "register with invite");
    await b.screenshot({ path: info.outputPath("03-register-invited.png"), fullPage: true });
    const friendHandle = `friend_${suffix}`;
    await b.locator("#handle").fill(friendHandle);
    await b.locator("#email").fill(`friend.${suffix}@example.test`);
    await b.locator("#password").fill(password);
    await b.getByRole("checkbox").check();
    await b.getByRole("button", { name: /建立帳號|Create account/ }).click();
    await expect(b).toHaveURL(/127\.0\.0\.1:55430\/$/);
    const invitee = await db.user.findUniqueOrThrow({ where: { handle: friendHandle } });
    ids.push(invitee.id);
    expect(await db.referral.findUnique({ where: { inviteeId: invitee.id } })).toMatchObject({ inviterId: inviter.id, status: "PENDING", channel: "PASSWORD" });
    expect(invitee.plan).toBe("FREE");

    // A sees the friend, masked, waiting for verification.
    await page.reload();
    await expect(page.getByText("等待驗證信箱")).toBeVisible();
    await expect(page.getByText(friendHandle)).toHaveCount(0);

    // B verifies the email through the real confirmation page (the link a mail would carry).
    const token = randomBytes(32).toString("base64url");
    await db.authChallenge.create({ data: { userId: invitee.id, purpose: "VERIFY_EMAIL", tokenHash: createHash("sha256").update(token).digest("hex"),
      targetEmail: invitee.email, authVersion: invitee.authVersion, expiresAt: new Date(Date.now() + 3600_000) } });
    await b.goto(`/verify-email#token=${token}`);
    await b.getByRole("button", { name: "確認驗證信箱" }).click();
    await expect(b.getByRole("status")).toContainText("信箱驗證完成");

    // B's first AC arrives through the same callback the judge worker uses.
    const submission = await db.submission.create({ data: { userId: invitee.id, problemId, sourceCode: "int main(){}", languageKey: "cpp17", status: "JUDGING", verdict: "JUDGING", judgedOn: "SELF" } });
    const judged = await page.context().request.post(`${API}/internal/submissions/${submission.id}/result`, {
      headers: { "x-internal-token": INTERNAL_TOKEN }, data: { submissionId: submission.id, status: "AC", judgedOn: "SELF", timeMs: 3, memoryKb: 1024 },
    });
    expect(judged.ok()).toBe(true);

    // B: the welcome month arrives at the same moment, with its own toast and status card.
    await b.goto("/problems");
    const welcome = b.getByRole("status").filter({ hasText: "歡迎禮：送你 1 個月 Pro" });
    await expect(welcome).toBeVisible();
    await expect(welcome).toContainText(`感謝你透過 ${inviter.handle} 的邀請加入，你們各獲得了 1 個月 Pro。`);
    await expect(welcome).toContainText("Pro 可使用至");
    await expectAccessible(b, "welcome toast");
    await b.screenshot({ path: info.outputPath("04-welcome-toast.png"), fullPage: true });
    await welcome.getByRole("link", { name: "也邀請你的朋友 →" }).press("Enter");
    await expect(b).toHaveURL(/\/invite$/);
    await expect(b.getByRole("heading", { name: `${inviter.handle} 邀請你加入，送你 1 個月 Pro` })).toBeVisible();
    await expect(b.getByText("已領取，已加進你的 Pro 使用期限。")).toBeVisible();
    await expect(b.getByText(/Pro · 可使用至/)).toBeVisible();
    const welcomed = await db.user.findUniqueOrThrow({ where: { id: invitee.id } });
    expect(welcomed.plan).toBe("PRO");
    expect(Math.abs(+welcomed.planExpiresAt - (Date.now() + 30 * 86_400_000))).toBeLessThan(10 * 60_000);
    await friend.close();

    // A: the reward toast appears on the next visit, then the invite page shows Pro.
    await page.goto("/problems");
    const toast = page.getByRole("status").filter({ hasText: "邀請成功！" });
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("你透過邀請獲得了 1 個月 Pro");
    await expectAccessible(page, "reward toast");
    await shot("04-reward-toast");
    // Keyboard activation: also proves the toast is reachable without a pointer (and is not blocked by
    // the Next.js dev badge that sits in the same corner on phones).
    await toast.getByRole("link", { name: "查看邀請進度 →" }).press("Enter");
    await expect(page).toHaveURL(/\/invite$/);
    await expect(page.getByText("你們各獲得 1 個月 Pro", { exact: true })).toBeVisible();
    await expect(page.getByText(/Pro · 可使用至/)).toBeVisible();
    await expect(page.getByText("1 / 3")).toBeVisible();
    await expect(page.getByText("再成功邀請 2 位朋友，你還能獲得 Pro。")).toBeVisible();
    await expectAccessible(page, "invite page (rewarded)");
    await shot("05-invite-rewarded");
    const rewarded = await db.user.findUniqueOrThrow({ where: { id: inviter.id } });
    expect(rewarded.plan).toBe("PRO");
    expect(Math.abs(+rewarded.planExpiresAt - (Date.now() + 30 * 86_400_000))).toBeLessThan(10 * 60_000);
    // The toast was acknowledged and does not return.
    await page.goto("/problems");
    await expect(page.getByRole("status").filter({ hasText: "邀請成功！" })).toHaveCount(0);

    // Entry point on the upgrade page.
    await page.goto("/upgrade");
    await expect(page.getByRole("link", { name: /取得邀請連結/ })).toBeVisible();
    await shot("06-upgrade-entry");

    // Admin view of the record.
    const admin = await db.user.create({ data: { handle: `refadmin_${suffix}`, email: `refadmin_${suffix}@example.test`, passwordHash: await argon2.hash(password), role: "ADMIN",
      settings: { uiLocale: "zh-TW", profileSetupDismissed: true, onboardingDismissed: true } } });
    ids.push(admin.id);
    await page.context().clearCookies();
    expect((await page.context().request.post(`${API}/auth/login`, { data: { handle: admin.handle, password } })).ok()).toBe(true);
    await page.goto(`/admin/referrals`);
    await page.getByLabel("搜尋邀請人或受邀者帳號").fill(inviter.handle);
    await page.getByRole("button", { name: "搜尋" }).click();
    await expect(page.getByRole("cell", { name: friendHandle })).toBeVisible();
    await expect(page.getByRole("button", { name: "撤銷" })).toBeVisible();
    await expectAccessible(page, "admin referrals");
    await shot("07-admin-referrals");
  } finally {
    await db.referral.deleteMany({ where: { OR: [{ inviterId: { in: ids } }, { inviteeId: { in: ids } }] } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    if (problemId) await db.problem.deleteMany({ where: { id: problemId } });
    await db.$disconnect();
  }
});

test("a bad or own invite code never blocks signing up", async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem("locale", "zh-TW"); });
  await page.goto("/i/NOTACODE");
  await expect(page.getByText("這個邀請連結無效或已失效，不過你仍然可以免費註冊。")).toBeVisible();
  await page.getByRole("link", { name: "免費註冊" }).click();
  await expect(page).toHaveURL(/\/register$/);
  await expect(page.getByText(/邀請你加入/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /建立帳號|Create account/ })).toBeVisible();
});
