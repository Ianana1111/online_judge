import type { Metadata } from "next";

// page.tsx is a client component (personal data, clipboard, share sheet), so metadata lives here
// — same pattern as upgrade/layout.tsx. Personal dashboards stay out of search results.
export const metadata: Metadata = {
  title: "邀請好友｜免費獲得 Pro",
  description: "分享你的專屬邀請連結，每位朋友完成註冊、驗證信箱並解出第一題，你就獲得 1 個月 Pro。",
  robots: { index: false, follow: false },
};

export default function InviteLayout({ children }: { children: React.ReactNode }) {
  return children;
}
