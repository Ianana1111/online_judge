import { BadRequestException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { AdminReferralListDto } from "@oj/shared";
import {
  acknowledgeReferralAnnouncement,
  adminListReferrals,
  findInviter,
  referralAnnouncement,
  referralOverview,
  revokeReferralReward,
  sweepReferrals,
} from "./referral-engine";

// Rewards are granted the moment an invite completes (AC / verification hooks); the sweep only
// catches missed hooks, interrupted grants and subscriptions that ended, so every few minutes
// is plenty.
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

@Injectable()
export class ReferralsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReferralsService.name);
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;

  onModuleInit(): void {
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try { await sweepReferrals(); } catch (error) {
      this.logger.error({ event: "referral_sweep_failed", error: error instanceof Error ? error.message : String(error) });
    } finally { this.sweeping = false; }
  }

  overview(userId: string) { return referralOverview(userId); }

  async inviter(code: string) {
    const inviter = await findInviter(code);
    if (!inviter) throw new NotFoundException("Invite link not found");
    return { handle: inviter.handle, avatarUrl: inviter.avatarUrl };
  }

  announcement(userId: string) { return referralAnnouncement(userId); }
  acknowledge(userId: string) { return acknowledgeReferralAnnouncement(userId); }
  adminList(query: AdminReferralListDto) { return adminListReferrals(query); }

  async revoke(id: string, adminId: string, reason: string) {
    const result = await revokeReferralReward(id, adminId, reason);
    if (!result.ok && result.error === "NOT_FOUND") throw new NotFoundException("Referral not found");
    if (!result.ok) throw new BadRequestException("Only a granted reward can be revoked");
    return { ok: true, inviterPlanExpiresAt: result.inviterPlanExpiresAt, inviteePlanExpiresAt: result.inviteePlanExpiresAt };
  }
}
