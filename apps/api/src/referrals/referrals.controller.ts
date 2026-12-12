import { Body, Controller, Get, Header, HttpCode, Param, Post, Query } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { adminReferralListSchema, adminRevokeReferralSchema, type AdminReferralListDto, type AdminRevokeReferralDto } from "@oj/shared";
import { CurrentUser, Public, Roles, type RequestUser } from "../common/decorators";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ReferralsService } from "./referrals.service";

@Controller("referrals")
export class ReferralsController {
  constructor(private readonly referrals: ReferralsService) {}

  /** The caller's invite link, progress and rewards. Also re-checks unfinished invites. */
  @Get("me")
  @Header("Cache-Control", "no-store")
  overview(@CurrentUser() user: RequestUser) {
    return this.referrals.overview(user.id);
  }

  /** Who sent an invite link, for the landing and register pages. Throttled so codes cannot be
   * enumerated to harvest handles. */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get("codes/:code")
  inviter(@Param("code") code: string) {
    return this.referrals.inviter(code);
  }

  /** Rewards the inviter has not been shown yet (drives the one-time "you earned Pro" toast). */
  @Get("announcement")
  @Header("Cache-Control", "no-store")
  async announcement(@CurrentUser() user: RequestUser) {
    return { announcement: await this.referrals.announcement(user.id) };
  }

  @Post("announcement/ack")
  @HttpCode(200)
  acknowledge(@CurrentUser() user: RequestUser) {
    return this.referrals.acknowledge(user.id);
  }

  @Roles("ADMIN")
  @Get("admin")
  @Header("Cache-Control", "no-store")
  adminList(@Query(new ZodValidationPipe(adminReferralListSchema)) query: AdminReferralListDto) {
    return this.referrals.adminList(query);
  }

  @Roles("ADMIN")
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post("admin/:id/revoke")
  @HttpCode(200)
  revoke(@Param("id") id: string, @Body(new ZodValidationPipe(adminRevokeReferralSchema)) body: AdminRevokeReferralDto, @CurrentUser() user: RequestUser) {
    return this.referrals.revoke(id, user.id, body.reason);
  }
}
