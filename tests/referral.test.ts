import { describe, expect, it } from "vitest";
import { canonicalEmail, maskHandle, normalizeReferralCode, registerSchema, REFERRAL_CODE_PATTERN, REFERRAL_LIFETIME_CAP, REFERRAL_REWARD_DAYS } from "../packages/shared/src/index";

describe("invite helpers", () => {
  it("folds the usual ways of re-using one mailbox", () => {
    expect(canonicalEmail("Ab.C.D+promo@Gmail.com")).toBe("abcd@gmail.com");
    expect(canonicalEmail("abcd@googlemail.com")).toBe("abcd@gmail.com");
    expect(canonicalEmail(" Student+2@ntu.edu.tw ")).toBe("student@ntu.edu.tw");
    // Dots are significant outside Gmail.
    expect(canonicalEmail("a.b@outlook.com")).not.toBe(canonicalEmail("ab@outlook.com"));
    expect(canonicalEmail("+only@x.org")).toBe("+only@x.org");
  });

  it("accepts only well-formed codes, case-insensitively", () => {
    expect(normalizeReferralCode(" abcd2345 ")).toBe("ABCD2345");
    for (const bad of ["ABCD1234", "ABCDO234", "ABC2345", "ABCD23456", "", null, 12345678, { code: "ABCD2345" }]) expect(normalizeReferralCode(bad)).toBeNull();
    expect(REFERRAL_CODE_PATTERN.test("23456789")).toBe(true);
  });

  it("never fails a signup because of a bad invite code", () => {
    const base = { handle: "new_user", email: "new@example.test", password: "Password123!" };
    expect(registerSchema.parse({ ...base, ref: "abcd2345" }).ref).toBe("ABCD2345");
    expect(registerSchema.parse({ ...base, ref: "<script>" }).ref).toBeUndefined();
    expect(registerSchema.parse({ ...base, ref: 7 }).ref).toBeUndefined();
    expect(registerSchema.parse(base).ref).toBeUndefined();
  });

  it("masks handles without hiding who they are entirely", () => {
    expect(maskHandle("alice_wang")).toBe("al•••g");
    expect(maskHandle("bob")).toBe("b•••b");
    expect(maskHandle("x")).toBe("x•••");
    expect(maskHandle("alice_wang")).not.toContain("ice");
  });

  it("pays one month per side and caps the inviter at three", () => {
    expect(REFERRAL_REWARD_DAYS).toBe(30);
    expect(REFERRAL_LIFETIME_CAP).toBe(3);
  });
});
