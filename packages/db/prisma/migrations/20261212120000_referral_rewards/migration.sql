-- Invite rewards (邀請好友送 Pro). An inviter earns 30 days of Pro once an invited account verifies
-- its email and gets its first AC. Unlike the ended new-member gift (20261112130000), nothing here
-- grants Pro to the new account and nothing runs on INSERT: the API grants rewards.

-- CreateEnum
CREATE TYPE "ReferralStatus" AS ENUM ('PENDING', 'REWARDED', 'NOT_ELIGIBLE', 'REVOKED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "referralCode" TEXT;

-- CreateTable
CREATE TABLE "referrals" (
    "id" TEXT NOT NULL,
    "inviterId" TEXT,
    "inviteeId" TEXT,
    "inviteeEmailHash" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" "ReferralStatus" NOT NULL DEFAULT 'PENDING',
    "ineligibleReason" TEXT,
    "qualifiedAt" TIMESTAMP(3),
    "rewardedAt" TIMESTAMP(3),
    "rewardDays" INTEGER,
    "rewardedEmailHash" TEXT,
    "rewardAppliedAt" TIMESTAMP(3),
    "rewardStartsAt" TIMESTAMP(3),
    "rewardEndsAt" TIMESTAMP(3),
    "announcedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "revokeReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "referrals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "referrals_inviteeId_key" ON "referrals"("inviteeId");

-- CreateIndex
CREATE UNIQUE INDEX "referrals_rewardedEmailHash_key" ON "referrals"("rewardedEmailHash");

-- CreateIndex
CREATE INDEX "referrals_inviterId_status_idx" ON "referrals"("inviterId", "status");

-- CreateIndex
CREATE INDEX "referrals_status_qualifiedAt_idx" ON "referrals"("status", "qualifiedAt");

-- CreateIndex
CREATE INDEX "referrals_inviteeEmailHash_idx" ON "referrals"("inviteeEmailHash");

-- CreateIndex
CREATE UNIQUE INDEX "users_referralCode_key" ON "users"("referralCode");

-- AddForeignKey
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_inviterId_fkey" FOREIGN KEY ("inviterId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_inviteeId_fkey" FOREIGN KEY ("inviteeId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- An account cannot invite itself, and a granted reward always records its duration and the
-- mailbox it was paid for.
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_not_self_check"
  CHECK ("inviterId" IS NULL OR "inviteeId" IS NULL OR "inviterId" <> "inviteeId");
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_reward_check"
  CHECK ("rewardedAt" IS NULL OR ("rewardDays" > 0 AND "rewardedEmailHash" IS NOT NULL));

-- The mailbox an address delivers to: lower case, no "+tag", and for Gmail no dots, with
-- googlemail.com folded into gmail.com. Mirrors canonicalEmail() in packages/shared/src/referral.ts.
CREATE FUNCTION canonical_email(address TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  WITH parts AS (
    SELECT email,
      substring(email FROM '^(.*)@[^@]*$') AS local_part,
      substring(email FROM '@([^@]*)$') AS domain
    FROM (SELECT lower(btrim(address)) AS email) raw
  ), base AS (
    SELECT email, domain,
      CASE WHEN strpos(local_part, '+') > 1 THEN split_part(local_part, '+', 1) ELSE local_part END AS local_part
    FROM parts
  )
  SELECT CASE
    WHEN local_part IS NULL OR local_part = '' OR domain IS NULL THEN email
    WHEN domain IN ('gmail.com', 'googlemail.com') THEN COALESCE(NULLIF(replace(local_part, '.', ''), ''), local_part) || '@gmail.com'
    ELSE local_part || '@' || domain
  END
  FROM base
$$;

-- Lets signup find an existing account behind a dotted or +tagged variant of the same mailbox.
CREATE INDEX "users_canonical_email_idx" ON "users" (canonical_email("email"));
