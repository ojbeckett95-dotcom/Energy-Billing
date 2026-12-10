import { describe, it, expect } from "vitest";
import { shouldBillCustomer } from "@/lib/billing";
import type { Customer, SchedulerSettings } from "@/lib/types";

const customer: Customer = {
  id: "c1", name: "Acme", email: "a@example.com", address: "1 Road", accountNumber: "ACC-1",
  tariffPlanId: "t1", createdAt: "2026-01-01T00:00:00.000Z",
};
const settings = { autoBillingDayOfMonth: 1 } as SchedulerSettings;

describe("shouldBillCustomer", () => {
  it("counts interval days between server dates, not from UTC midnight", () => {
    const daily: Customer = { ...customer, billingMode: "interval-days", billingIntervalDays: 1, lastAutoBilledAt: "2026-12-10" };
    expect(shouldBillCustomer(daily, settings, new Date(2026, 11, 10, 23, 59), "2026-12-10")).toBe(false);
    expect(shouldBillCustomer(daily, settings, new Date(2026, 11, 11, 0, 1), "2026-12-11")).toBe(true);
  });

  it("bills weekly once a week on the chosen day", () => {
    const weekly: Customer = { ...customer, billingMode: "weekly", billingDayOfWeek: 4, lastAutoBilledAt: "2026-12-03" };
    expect(shouldBillCustomer(weekly, settings, new Date(2026, 11, 10, 9), "2026-12-10")).toBe(true);
    expect(shouldBillCustomer({ ...weekly, lastAutoBilledAt: "2026-12-10" }, settings, new Date(2026, 11, 10, 21), "2026-12-10")).toBe(false);
  });
});
