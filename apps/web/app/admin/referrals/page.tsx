"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminReferralRow, ReferralStatus } from "@oj/shared";
import { apiFetch, ApiError } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { useFocusTrap } from "@/lib/useFocusTrap";

type ListResponse = { summary: { rewarded: number; banked: number; revoked: number; overCap: number }; items: AdminReferralRow[] };

const STATUS_LABEL: Record<ReferralStatus, string> = { PENDING: "進行中", REWARDED: "已發放", NOT_ELIGIBLE: "不符資格", REVOKED: "已撤銷" };
const REASON_LABEL: Record<string, string> = {
  SELF_REFERRAL: "自我邀請（同一信箱）", DUPLICATE_IDENTITY: "信箱已註冊或已領過", ACCOUNT_DELETED: "受邀帳號已刪除",
};

/** One side of a granted pair: days, and whether they are applied or still banked. */
function Side({ days, appliedAt, status }: { days: number | null; appliedAt: string | null; status: ReferralStatus }) {
  if (status !== "REWARDED" && status !== "REVOKED") return <span className="text-ink-500">—</span>;
  if (days === null) return <span className="text-[11px] text-ink-500">已達上限</span>;
  return (
    <span className="whitespace-nowrap">
      {days} 天{status === "REWARDED" && !appliedAt && <span className="ml-1 text-[11px] text-brand">存入中</span>}
    </span>
  );
}
const time = (value: string | null) => value ? new Date(value).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

function RevokeDialog({ row, onClose, onDone }: { row: AdminReferralRow; onClose: () => void; onDone: () => void }) {
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await apiFetch(`/referrals/admin/${row.id}/revoke`, { method: "POST", body: { reason } });
      onDone();
    } catch (err) { setError(err instanceof ApiError ? err.message : "撤銷失敗，請稍後再試"); } finally { setBusy(false); }
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="revoke-title" onClick={() => !busy && onClose()}>
      <div ref={trapRef} tabIndex={-1} className="oj-card w-full max-w-md p-5 outline-none" onClick={(e) => e.stopPropagation()}>
        <h2 id="revoke-title" className="font-display text-base font-semibold text-ink-50">撤銷這筆邀請的雙方獎勵？</h2>
        <p className="mt-2 text-sm leading-6 text-ink-300">
          受邀者 <span className="font-mono text-ink-100">{row.invitee?.handle ?? "已刪除"}</span> 的 {row.inviteeRewardDays ?? 30} 天
          {row.inviterRewardDays !== null && <>與邀請人 <span className="font-mono text-ink-100">{row.inviter?.handle ?? "已刪除"}</span> 的 {row.inviterRewardDays} 天</>}
          Pro 中，尚未使用的部分都會被收回；此信箱之後也不能再領獎勵，這筆仍計入邀請人的上限。系統會通知雙方。
        </p>
        <p className="mt-2 text-xs leading-5 text-ink-400">雙方一起撤銷：這組獎勵是同一次發放的，濫用通常是同一人操作兩個帳號，只撤一邊會讓另一半留在濫用者手上。</p>
        <form onSubmit={submit} className="mt-4 space-y-3">
          <label htmlFor="revoke-reason" className="block text-xs font-medium text-ink-300">撤銷原因（內部紀錄，至少 2 個字）</label>
          <textarea id="revoke-reason" value={reason} onChange={(e) => setReason(e.target.value)} required minLength={2} maxLength={300} rows={3} className="oj-input w-full text-sm" />
          {error && <p role="alert" className="text-sm text-verdict-wa">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={busy} className="oj-btn-secondary px-4 py-2 text-sm">取消</button>
            <button type="submit" disabled={busy || reason.trim().length < 2} className="oj-btn-primary px-4 py-2 text-sm">{busy ? "處理中…" : "確認撤銷"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default function AdminReferralsPage() {
  const { user } = useAuthStore();
  const qc = useQueryClient();
  const [status, setStatus] = useState<ReferralStatus | "">("");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [revoking, setRevoking] = useState<AdminReferralRow | null>(null);
  const params = new URLSearchParams({ ...(status ? { status } : {}), ...(search ? { q: search } : {}) }).toString();
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: ["referrals", "admin", params],
    queryFn: () => apiFetch<ListResponse>(`/referrals/admin${params ? `?${params}` : ""}`),
    enabled: user?.role === "ADMIN",
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold text-ink-50">邀請獎勵</h1>
        <p className="mt-1 text-sm text-ink-400">受邀者驗證信箱並首次 AC 後，受邀者與邀請人各獲得 30 天 Pro；邀請人終身最多 3 次（受邀者的獎勵不受此限）。發放與撤銷皆會寫入 API 日誌。</p>
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[["已發放", data?.summary.rewarded], ["邀請人已達上限", data?.summary.overCap], ["存入待生效", data?.summary.banked], ["已撤銷", data?.summary.revoked]].map(([label, value]) => (
          <div key={label as string} className="oj-card p-4"><p className="text-xs text-ink-400">{label}</p><p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-ink-50">{value ?? "—"}</p></div>
        ))}
      </div>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
        <div>
          <label htmlFor="referral-status" className="mb-1 block text-xs text-ink-400">狀態</label>
          <select id="referral-status" value={status} onChange={(e) => setStatus(e.target.value as ReferralStatus | "")} className="oj-input text-sm">
            <option value="">全部</option>
            {(Object.keys(STATUS_LABEL) as ReferralStatus[]).map((key) => <option key={key} value={key}>{STATUS_LABEL[key]}</option>)}
          </select>
        </div>
        <div className="min-w-0 flex-1">
          <label htmlFor="referral-search" className="mb-1 block text-xs text-ink-400">搜尋邀請人或受邀者帳號</label>
          <input id="referral-search" value={q} onChange={(e) => setQ(e.target.value)} className="oj-input w-full text-sm" placeholder="handle" />
        </div>
        <button type="submit" className="oj-btn-secondary px-4 py-2 text-sm">搜尋</button>
      </form>
      {isPending ? <p className="text-sm text-ink-400">載入中…</p> : isError ? (
        <div role="alert" className="text-sm text-verdict-wa">無法載入邀請紀錄。 <button type="button" onClick={() => void refetch()} className="underline">重試</button></div>
      ) : data.items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-ink-700 p-6 text-center text-sm text-ink-400">沒有符合條件的邀請紀錄。</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-ink-700">
          <table className="oj-table w-full min-w-[1000px] text-sm">
            <thead><tr><th scope="col">邀請人</th><th scope="col">受邀者</th><th scope="col">管道</th><th scope="col">狀態</th><th scope="col">受邀者獎勵</th><th scope="col">邀請人獎勵</th><th scope="col">建立</th><th scope="col">發放</th><th scope="col">風險訊號</th><th scope="col"><span className="sr-only">操作</span></th></tr></thead>
            <tbody>
              {data.items.map((row) => (
                <tr key={row.id}>
                  <td className="font-mono">{row.inviter?.handle ?? "（已刪除）"}</td>
                  <td className="font-mono">{row.invitee?.handle ?? "（已刪除）"}{row.invitee && !row.invitee.emailVerified && <span className="ml-1 text-[11px] text-ink-500">未驗證</span>}</td>
                  <td>{row.channel === "GOOGLE" ? "Google" : "Email"}</td>
                  <td>
                    {STATUS_LABEL[row.status]}
                    {row.status === "PENDING" && row.qualifiedAt && <span className="ml-1 text-[11px] text-brand">發放中</span>}
                    {row.ineligibleReason && <span className="block text-[11px] text-ink-500">{REASON_LABEL[row.ineligibleReason] ?? row.ineligibleReason}</span>}
                    {row.revokeReason && <span className="block text-[11px] text-ink-500">{row.revokeReason}</span>}
                  </td>
                  <td className="text-xs"><Side days={row.inviteeRewardDays} appliedAt={row.inviteeRewardAppliedAt} status={row.status} /></td>
                  <td className="text-xs"><Side days={row.inviterRewardDays} appliedAt={row.inviterRewardAppliedAt} status={row.status} /></td>
                  <td className="whitespace-nowrap text-xs text-ink-400">{time(row.createdAt)}</td>
                  <td className="whitespace-nowrap text-xs text-ink-400">{time(row.rewardedAt)}</td>
                  <td className="text-xs">{row.inviterBurst >= 2 ? <span className="text-verdict-wa">1 小時內另有 {row.inviterBurst} 筆</span> : <span className="text-ink-500">—</span>}</td>
                  <td className="text-right">{row.status === "REWARDED" && <button type="button" onClick={() => setRevoking(row)} className="rounded px-2 py-1 text-xs text-verdict-wa hover:bg-verdict-wa/10">撤銷</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {revoking && <RevokeDialog row={revoking} onClose={() => setRevoking(null)} onDone={() => { setRevoking(null); void qc.invalidateQueries({ queryKey: ["referrals", "admin"] }); }} />}
    </div>
  );
}
