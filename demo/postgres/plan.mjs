export const queries = [
  "SELECT status, count(*) AS orders, sum(amount_usd) AS total_usd FROM public.orders GROUP BY status ORDER BY status",
  "SELECT region, sum(amount_usd) AS paid_usd FROM public.orders WHERE status = 'paid' GROUP BY region ORDER BY region",
  "SELECT round(100.0 * count(*) FILTER (WHERE status = 'refunded') / count(*), 2) AS refund_pct FROM public.orders",
];
export const calls = queries.map((sql) => ({
  name: "execute_sql",
  arguments: { sql },
}));
