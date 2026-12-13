# Pro pricing

Owner decision, 2026-12-13: every new subscription costs **NT$200/month or NT$2,000/year**, with no offer and no end date.

## Rules

- The amounts are in `PLAN_PRICING` (`packages/shared/src/billing.ts`). No environment variable or date affects them, so changing a price is a code change. Update the FAQ and the refund policy page in the same change.
- The browser sends the price and `pricingVersion` the customer agreed to. If either is not current, checkout answers `409 PRICE_CHANGED` and creates no order.
- A subscription keeps the amount saved when it was created, for every renewal. Renewals never read the price list.
- Subscriptions created between 2026-11-01 and this change were sold at NT$400/month or NT$4,000/year, and **keep renewing at that amount**. ECPay's API cannot change the amount of a recurring order: the customer has to cancel and subscribe again.

## Ways to get Pro

| Source | Notes |
| --- | --- |
| Subscription | ECPay recurring card payment |
| Invite | One month for the friend after they verify their email and get a first AC, and one month for the inviter, up to `REFERRAL_LIFETIME_CAP` months in total |
| Student account | Set by an administrator |
| Admin grant | Recorded as an `ADMIN_GRANT` payment |

Signing up or logging in gives no Pro. The new-member gift ended on 2026-11-12 (migration `20261112130000_end_signup_pro_gift`); its tables remain as a record.

## Removed launch campaign

`LAUNCH_PROMO_STARTS_AT`, `LAUNCH_PROMO_ENDS_AT` and `PRO_REGULAR_YEARLY_PRICE_NTD` are no longer read. Delete them from Railway only after the API version without them is live: the previous version stops checkout with 503 when only some of them are set.
