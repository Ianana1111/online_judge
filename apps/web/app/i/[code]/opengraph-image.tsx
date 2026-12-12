import { ImageResponse } from "next/og";
import { normalizeReferralCode } from "@oj/shared";
import { serverFetch } from "@/lib/serverApi";
import type { InviterPreview } from "@/lib/referral";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "judge. 邀請連結";

// Same brand card as the site-wide image (app/opengraph-image.tsx), with who sent the invite.
export default async function InviteOpengraphImage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const normalized = normalizeReferralCode(code);
  const inviter = normalized ? await serverFetch<InviterPreview>(`/referrals/codes/${normalized}`) : null;
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "center", padding: "0 96px", background: "#0a0d12", position: "relative" }}>
        <div style={{ position: "absolute", inset: 0, background: "radial-gradient(circle at 85% 15%, rgba(232,163,61,0.20) 0%, transparent 55%)", display: "flex" }} />
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <svg width="72" height="72" viewBox="0 0 64 64">
            <rect width="64" height="64" rx="14" fill="#12161d" />
            <path d="M20 20 L32 32 L20 44" fill="none" stroke="#e8a33d" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
            <line x1="36" y1="44" x2="48" y2="44" stroke="#f0b660" strokeWidth="6" strokeLinecap="round" />
          </svg>
          <div style={{ display: "flex", fontSize: 56, fontWeight: 700, color: "#f5f2ea" }}>judge.</div>
        </div>
        <div style={{ display: "flex", marginTop: 56, fontSize: 30, color: "#e8a33d", letterSpacing: 4 }}>INVITE</div>
        <div style={{ display: "flex", marginTop: 12, fontSize: 64, fontWeight: 700, color: "#f5f2ea", maxWidth: 1000 }}>
          {inviter ? `${inviter.handle} 邀請你一起練程式` : "一起來練程式"}
        </div>
        <div style={{ display: "flex", marginTop: 28, alignSelf: "flex-start", padding: "14px 28px", borderRadius: 999, background: "#e8a33d", color: "#12161d", fontSize: 40, fontWeight: 700 }}>
          {inviter ? "加入就送你 1 個月 Pro" : "免費註冊"}
        </div>
        <div style={{ display: "flex", marginTop: 24, fontSize: 30, color: "#9ba3af" }}>CPE / GPE / UVa 線上評測 · 虛擬模考 · 繁中詳解</div>
      </div>
    ),
    { ...size },
  );
}
