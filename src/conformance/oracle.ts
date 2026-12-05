// The oracle: values of the seeded shop that the conformance suite checks, derived once from examples/seed.mjs's
// generate(). The kit carries them, so that it needs only a connection to a seeded database. A unit test
// recomputes each value from generate(), so that a change to the generator cannot leave them stale.

/** Rows in each table of the shop. */
export const COUNTS = {
  regions: 5,
  customers: 2000,
  orders: 20000,
  order_lines: 60000,
} as const;

/** Revenue of each region in 2025, from the revenue script: the sum of each month's revenue, rounded to cents. */
export const REVENUE_2025: Record<string, string> = {
  Central: "1463915.10",
  East: "1619740.69",
  North: "1300494.52",
  South: "1530335.57",
  West: "1587669.66",
};
/** Region-months with orders in 2025, and the first of them. */
export const REGION_MONTHS_2025 = 60;
export const FIRST_MONTH_2025 = {
  region: "Central",
  month: "2025-01",
  orders: 148,
  revenue: "111447.48",
} as const;

/** Orders with status 'open' and an order date in 2025. */
export const OPEN_ORDERS_2025 = 1979;
/** The first order line: its amount is DECIMAL(12,2). */
export const ORDER_LINE_1 = {
  id: 1,
  order_id: 6077,
  sku: "SKU-0174",
  quantity: 9,
  amount: "158.16",
} as const;
/** The first order: its order_date is a DATE. */
export const ORDER_1 = {
  id: 1,
  customer_id: 70,
  order_date: "2024-09-01",
  status: "shipped",
} as const;
export const CUSTOMER_42 = { id: 42, name: "Customer 0042" } as const;
/** The orders the change cases write to, with the status the seed gives them. Each case restores it. */
export const CHANGE_ORDER = { id: 7, status: "shipped" } as const;
export const LEDGER_ORDER = { id: 8, status: "open" } as const;
