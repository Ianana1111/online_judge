import type { Metadata } from "next";
import { normalizeReferralCode } from "@oj/shared";
import { serverFetch } from "@/lib/serverApi";
import { SITE_URL } from "@/lib/site";
import type { InviterPreview } from "@/lib/referral";
import InviteLanding from "./InviteLanding";

const DESCRIPTION = "在 judge. 練習 CPE、GPE 與 UVa 題目，線上即時評測、虛擬模擬考與繁中詳解。免費註冊就能開始。";

// Previews in LINE, Discord and Facebook come from these tags, so a shared invite shows who sent
// it. Personal links stay out of search results.
export async function generateMetadata({ params }: { params: Promise<{ code: string }> }): Promise<Metadata> {
  const { code } = await params;
  const normalized = normalizeReferralCode(code);
  const inviter = normalized ? await serverFetch<InviterPreview>(`/referrals/codes/${normalized}`) : null;
  const title = inviter ? `${inviter.handle} 邀請你加入 judge.，送你 1 個月 Pro` : "加入 judge. 一起練程式";
  const description = inviter ? `透過 ${inviter.handle} 的邀請註冊，驗證信箱並解出第一題後，你們各獲得 1 個月 Pro。${DESCRIPTION}` : DESCRIPTION;
  const url = `${SITE_URL}/i/${normalized ?? code}`;
  return {
    title,
    description,
    robots: { index: false, follow: false },
    openGraph: { type: "website", title, description, url, siteName: "judge.", locale: "zh_TW" },
    twitter: { card: "summary_large_image", title, description },
  };
}

export default async function InvitePage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <InviteLanding code={normalizeReferralCode(code)} />;
}
