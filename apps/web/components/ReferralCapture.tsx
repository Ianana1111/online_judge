"use client";

import { useEffect } from "react";
import { useAuthStore } from "@/store/auth";
import { clearReferralCode, storeReferralCode } from "@/lib/referral";

/** Remembers `?ref=CODE` from any landing URL (judge.tw/problems/x?ref=CODE works as well as
 * /i/CODE), so a visitor can browse first and sign up later. Once a session exists the code has
 * nothing left to do: attribution only ever happens when an account is created. */
export default function ReferralCapture() {
  const { user, status } = useAuthStore();

  useEffect(() => {
    if (status !== "ready") return;
    if (user) { clearReferralCode(); return; }
    const ref = new URLSearchParams(window.location.search).get("ref");
    if (ref) storeReferralCode(ref);
  }, [user, status]);

  return null;
}
