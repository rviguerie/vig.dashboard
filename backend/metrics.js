/**
 * Server-side metrics — the single source of truth for both the dashboard
 * tiles (via the data the frontend computes) and the chat agent's tools.
 *
 * This is a faithful Node port of the dashboard's compute() logic: same
 * price rules, same Sale/Rebill classification, same active-sub and churn
 * definitions, same channel split. It operates on the in-memory charge
 * cache so the chat tools never re-read Firestore.
 *
 * IMPORTANT: keep PRICE_RULES and the active/churn logic in sync with
 * public/dashboard.html.
 */

import { getCachedCharges } from './cache.js';

const PRICE_RULES = {
  'Mr. Vigs Atomic Homework': [[29, 1], [33.5, 1], [39, 1], [49, 1], [71, 1], [261, 12], [268, 12], [300.5, 12], [351, 12], [441, 12]],
  'Vig Village': [[60, 1], [99, 1], [198, 3], [540, 12], [594, 12], [792, 12], [891, 12]],
  'Memory Machine': [[39, 1], [351, 12]],
  'Vitamin V EXTRA STRENGTH': [[29, 1]],
  'Speaking School': [[29, 1], [87, 3]],
  'Everything Bundle - Yearly (€891)': [[891, 12]],
  'Everything Bundle - Monthly': [[148, 1], [149, 1]],
};
const TRACKED = Object.keys(PRICE_RULES);

const DAY = 86400000;

const BUNDLE_MONTHLY_PRICES = [148, 149];
function isBundleMonthly(desc, amount) {
  const low = desc.toLowerCase();
  if (/everything bundle/.test(low)) return !/year|891/.test(low);
  const bundlePrice = BUNDLE_MONTHLY_PRICES.some((p) => Math.abs((amount || 0) - p) < 0.01);
  return bundlePrice && (desc === 'Mr. Vigs Atomic Homework' || desc === 'Vig Village');
}

function normalizeProduct(desc, amount) {
  desc = (desc || '').trim();
  if (!desc) return null;
  // Invoice label may be in the customer's language (Faktura, Számla:, Račun…) — keep in sync with public/dashboard.html.
  if (desc.startsWith('Invoice ') || desc === 'Subscription creation' || desc.startsWith('Payment for invoice ') || /^[^\s\d]+:?\s+[A-Z0-9]{8}-\d{4,}$/u.test(desc)) {
    return '__native_sub_unattributed__';
  }
  if (/memory\s*machine/i.test(desc)) return 'Memory Machine';
  // Everything Bundle monthly (€148, earlier €149). Its Stripe name also says
  // "Vig Village, Atomic Homework", so older rows may be stored under those names.
  if (isBundleMonthly(desc, amount)) return 'Everything Bundle - Monthly';
  // "AWD Upsell" at €39 is Atomic Homework sold as the dictionary one-click upsell.
  if (/awd upsell/i.test(desc) && Math.abs((amount || 0) - 39) < 0.01) return 'Mr. Vigs Atomic Homework';
  // ThriveCart "Atomic Homework Daily Email Offer" (the daily-email checkout) is Atomic Homework.
  if (/daily\s*email\s*offer/i.test(desc)) return 'Mr. Vigs Atomic Homework';
  return desc;
}

function monthsFor(product, amount) {
  const rules = PRICE_RULES[product];
  if (!rules) return null;
  for (const [amt, months] of rules) if (Math.abs(amt - amount) < 0.01) return months;
  return null;
}

// Which lapses are NOT real cancellations. Keep in sync with whyNotCancelled()
// in public/dashboard.html. Returns 'switched' | 'still paying' | 'refunded' | null.
function whyNotCancelled(product, ident, best, byIdent) {
  const mine = byIdent.get(ident) || [];
  const from = best.date.getTime() - 15 * DAY;
  const to = best.activeUntil.getTime() + 30 * DAY;
  if (mine.some((c) => c.product === product && c.status === 'Paid' && c.net > 0 && c.date > best.date && monthsFor(product, c.amount) === null)) return 'still paying';
  for (const q of TRACKED) {
    if (q === product) continue;
    const paid = mine.filter((c) => c.product === q && c.status === 'Paid' && c.net > 0 && monthsFor(q, c.amount) !== null);
    if (!paid.length) continue;
    const wasActive = paid.some((c) => { const t = c.date.getTime(); return t < from && t + (monthsFor(q, c.amount) * 30 + 7) * DAY >= from; });
    const started = paid.some((c) => { const t = c.date.getTime(); return t >= from && t <= to; });
    if (started && !wasActive) return 'switched';
  }
  if (mine.some((c) => c.product === product && (c.status === 'Refunded' || c.refunded > 0) && c.date.getTime() >= best.date.getTime() - 3 * DAY)) return 'refunded';
  return null;
}

// Days are counted in Prague time (Europe/Prague), not UTC.
const TZ = 'Europe/Prague';
const _dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const _partsFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const ymd = d => _dayFmt.format(d);
const ym = d => _dayFmt.format(d).slice(0, 7);
function tzOffsetMs(date) {
  const p = _partsFmt.formatToParts(date);
  const g = t => +p.find(x => x.type === t).value;
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(date.getTime() / 1000) * 1000;
}
// 'YYYY-MM-DD' -> Date at 00:00 Prague time on that day
function dayStart(ymdStr) {
  const guess = new Date(ymdStr + 'T00:00:00Z');
  const first = new Date(guess.getTime() - tzOffsetMs(guess));
  return new Date(guess.getTime() - tzOffsetMs(first));
}
// 'YYYY-MM-DD' -> last millisecond of that day in Prague time
function dayEnd(ymdStr) {
  const next = new Date(new Date(ymdStr + 'T00:00:00Z').getTime() + 86400000).toISOString().slice(0, 10);
  return new Date(dayStart(next).getTime() - 1);
}

/** Build the normalized charge list from cache (date objects, net, etc.). */
function loadCharges() {
  const out = [];
  for (const r of getCachedCharges()) {
    const ts = parseInt(r.created, 10);
    if (!ts) continue;
    const date = new Date(ts * 1000);
    if (isNaN(date)) continue;
    const status = r.status || '';
    if (status !== 'Paid' && status !== 'Refunded') continue;
    const amount = parseFloat(r.amount || 0);
    const refunded = parseFloat(r.amount_refunded || 0);
    out.push({
      date,
      amount,
      refunded,
      net: amount - refunded,
      currency: (r.currency || '').toLowerCase(),
      email: (r.customer_email || '').toLowerCase(),
      customerId: r.customer_id || '',
      invoiceId: r.invoice_id || '',
      product: normalizeProduct(r.description, amount),
      channel: r.channel || (r.invoice_id ? 'native_stripe_sub' : 'kartra_orchestrated'),
      status,
    });
  }
  return out;
}

/** Schema for the agent: what products/channels/date range exist. */
export function getSchema() {
  const charges = loadCharges();
  let min = Infinity, max = -Infinity;
  for (const c of charges) {
    const t = c.date.getTime();
    if (t < min) min = t;
    if (t > max) max = t;
  }
  return {
    tracked_products: TRACKED,
    channels: ['kartra_orchestrated', 'native_stripe_sub', 'paypal', 'thrivecart'],
    channel_meaning: {
      kartra_orchestrated: 'Legacy subs where Kartra triggers a Stripe charge',
      native_stripe_sub: 'New direct-link customers paying via native Stripe subscriptions',
      paypal: 'All PayPal payments (mostly Kartra-orchestrated, small direct-button share)',
      thrivecart: 'ThriveCart Stripe account: the Atomic Homework one-click upsell after the Atomic Word Dictionary ad, and the Memory Machine',
    },
    primary_currency: 'EUR',
    data_min_date: isFinite(min) ? ymd(new Date(min)) : null,
    data_max_date: isFinite(max) ? ymd(new Date(max)) : null,
    total_charges: charges.length,
    notes: 'Amounts are EUR unless noted. "active" = had a paid charge whose covered period (by price→cadence rule) has not lapsed. Sale = a customer\'s first ever paid charge for a product; Rebill = any subsequent. Churn% = cancelled-in-window / cohort-active-at-window-start. Cancelled leaves out members who switched to another main product, were refunded, or kept paying at an unknown price.',
  };
}

/**
 * Core metrics for a window + optional product/channel filter.
 * Mirrors the dashboard's compute() exactly.
 */
export function queryMetrics({ start_date, end_date, product, channel } = {}) {
  const all = loadCharges();
  const asOf = end_date ? dayEnd(end_date) : new Date(Math.max(...all.map((c) => c.date.getTime())));
  const cutoff = start_date ? dayStart(start_date) : new Date(asOf.getTime() - 30 * DAY);

  const charges = all.filter((c) => {
    if (c.date > asOf) return false;
    if (channel && c.channel !== channel) return false;
    if (product) {
      if (product === 'Other') {
        if (!c.product || c.product === '__native_sub_unattributed__' || TRACKED.includes(c.product)) return false;
      } else if (c.product !== product) return false;
    }
    return true;
  });

  // first-charge map for Sale/Rebill
  const firstDate = new Map();
  for (const c of charges) {
    if (c.status !== 'Paid' || c.net <= 0 || !c.product) continue;
    const id = c.email || c.customerId || c.invoiceId;
    if (!id) continue;
    const k = c.product + '||' + id;
    const cur = firstDate.get(k);
    if (!cur || c.date < cur) firstDate.set(k, c.date);
  }

  const totals = { eur: 0, usd: 0 };
  let sales = 0, rebills = 0, salesCount = 0, rebillsCount = 0, refunds = 0;
  const channels = {};
  const perProductRev = {};

  for (const c of charges) {
    const inWin = c.date >= cutoff && c.date <= asOf;
    if (c.net > 0 && inWin) {
      totals[c.currency] = (totals[c.currency] || 0) + c.net;
      channels[c.channel] = (channels[c.channel] || 0) + (c.currency === 'eur' ? c.net : 0);
      if (c.product) perProductRev[c.product] = (perProductRev[c.product] || 0) + (c.currency === 'eur' ? c.net : 0);
      let isSale = false;
      if (c.status === 'Paid' && c.product) {
        const id = c.email || c.customerId || c.invoiceId;
        if (id) {
          const f = firstDate.get(c.product + '||' + id);
          if (f && c.date.getTime() === f.getTime()) isSale = true;
        }
      }
      if (c.currency === 'eur') {
        if (isSale) { sales += c.net; salesCount++; } else { rebills += c.net; rebillsCount++; }
      }
    }
    if (c.refunded > 0 && inWin && c.currency === 'eur') refunds += c.refunded;
  }

  // active subs + churn
  const histories = new Map();
  for (const c of charges) {
    if (c.status !== 'Paid' || c.net <= 0 || !c.product) continue;
    const id = c.email || c.customerId || c.invoiceId;
    if (!id) continue;
    const k = c.product + '||' + id;
    if (!histories.has(k)) histories.set(k, []);
    histories.get(k).push(c);
  }
  const byIdent = new Map();
  for (const c of all) {
    if (c.date > asOf) continue;
    const id = c.email || c.customerId || c.invoiceId;
    if (!id) continue;
    if (!byIdent.has(id)) byIdent.set(id, []);
    byIdent.get(id).push(c);
  }
  let activeCount = 0, mrr = 0, cancelled = 0, notCancelled = 0;
  const cohortStart = new Set();
  const activeIdents = new Set();
  const cancelledIdents = new Set();
  const perProductActive = {};
  for (const [k, hist] of histories) {
    hist.sort((a, b) => a.date - b.date);
    const prod = k.split('||')[0];
    const id = k.split('||')[1];
    let best = null;
    for (const c of hist) {
      const m = monthsFor(prod, c.amount);
      if (m === null) continue;
      if (!best || c.date > best.date) {
        best = { date: c.date, amount: c.amount, months: m, activeUntil: new Date(c.date.getTime() + (m * 30 + 7) * DAY), mrr: c.amount / m };
      }
    }
    if (!best) continue;
    if (best.activeUntil >= cutoff) cohortStart.add(id);
    if (best.activeUntil >= asOf) {
      activeCount++; mrr += best.mrr; activeIdents.add(id);
      perProductActive[prod] = (perProductActive[prod] || 0) + 1;
    } else if (best.activeUntil >= cutoff && best.activeUntil < asOf) {
      if (whyNotCancelled(prod, id, best, byIdent)) { notCancelled++; continue; }
      cancelled++; cancelledIdents.add(id);
    }
  }
  const churnPct = cohortStart.size > 0 ? (100 * cancelledIdents.size / cohortStart.size) : 0;

  return {
    window: { start: ymd(cutoff), end: ymd(asOf) },
    filter: { product: product || 'all', channel: channel || 'all' },
    revenue_eur: round(totals.eur),
    revenue_usd: round(totals.usd),
    sales_eur: round(sales),
    sales_count: salesCount,
    rebills_eur: round(rebills),
    rebills_count: rebillsCount,
    refunds_eur: round(refunds),
    active_subscribers: activeIdents.size,
    mrr_eur: round(mrr),
    cancelled_in_window: cancelledIdents.size,
    lapsed_but_not_cancelled: notCancelled, // switched product, refunded, or still paying at an unknown price
    cohort_at_window_start: cohortStart.size,
    churn_pct: Math.round(churnPct * 10) / 10,
    channel_revenue_eur: Object.fromEntries(Object.entries(channels).map(([k, v]) => [k, round(v)])),
    per_product: TRACKED.map((p) => ({
      product: p,
      active: perProductActive[p] || 0,
      revenue_eur: round(perProductRev[p] || 0),
    })),
  };
}

/** Monthly series of one metric across a window. For charts/trends. */
export function monthlySeries({ metric = 'revenue', start_date, end_date, product, channel } = {}) {
  const all = loadCharges();
  const asOf = end_date ? dayEnd(end_date) : new Date(Math.max(...all.map((c) => c.date.getTime())));
  const cutoff = start_date ? dayStart(start_date) : new Date(asOf.getTime() - 365 * DAY);

  const buckets = {};
  const ensure = (mk) => (buckets[mk] = buckets[mk] || 0);

  // For revenue/sales/rebills we sum EUR by month. For churn we count lapses.
  const charges = all.filter((c) => {
    if (c.date > asOf || c.date < cutoff) return false;
    if (channel && c.channel !== channel) return false;
    if (product && product !== 'Other' && c.product !== product) return false;
    if (product === 'Other' && (!c.product || c.product === '__native_sub_unattributed__' || TRACKED.includes(c.product))) return false;
    return true;
  });

  if (metric === 'churn') {
    // Monthly churn RATE (%). Uses FULL history up to asOf (no cutoff
    // truncation) so subs that lapse early in the window are still counted.
    // rate(M) = (subs active at start of M but NOT at start of M+1) / (subs active at start of M).
    const subs = new Map(); // product||ident -> charges (asc)
    for (const c of all) {
      if (c.date > asOf) continue;
      if (channel && c.channel !== channel) continue;
      if (product && product !== 'Other' && c.product !== product) continue;
      if (product === 'Other' && (!c.product || c.product === '__native_sub_unattributed__' || TRACKED.includes(c.product))) continue;
      if (c.status !== 'Paid' || c.net <= 0 || !c.product) continue;
      const id = c.email || c.customerId || c.invoiceId;
      if (!id) continue;
      const k = c.product + '||' + id;
      if (!subs.has(k)) subs.set(k, []);
      subs.get(k).push(c);
    }
    for (const arr of subs.values()) arr.sort((a, b) => a.date - b.date);

    const activeSet = (T) => {
      const t = T.getTime();
      const s = new Set();
      for (const [k, arr] of subs) {
        let bestDate = -1, bestUntil = -1;
        for (const c of arr) {
          const cd = c.date.getTime();
          if (cd > t) break;
          const m = monthsFor(c.product, c.amount);
          if (m === null) continue;
          if (cd > bestDate) { bestDate = cd; bestUntil = cd + (m * 30 + 7) * DAY; }
        }
        if (bestUntil >= t) s.add(k);
      }
      return s;
    };

    const points = [];
    const m0 = new Date(ym(cutoff) + '-01T12:00:00Z');
    const mZ = new Date(ym(asOf) + '-01T12:00:00Z');
    for (let d = new Date(m0); d <= mZ; d.setUTCMonth(d.getUTCMonth() + 1)) {
      const startM = new Date(d);
      const nextM = new Date(d); nextM.setUTCMonth(nextM.getUTCMonth() + 1);
      const evalNext = nextM > asOf ? asOf : nextM;
      const aStart = activeSet(startM);
      const aNext = activeSet(evalNext);
      let lapsed = 0;
      for (const k of aStart) if (!aNext.has(k)) lapsed++;
      const rate = aStart.size > 0 ? (100 * lapsed / aStart.size) : 0;
      points.push({ month: ym(startM), value: Math.round(rate * 10) / 10, lapsed, base: aStart.size });
    }
    return { metric: 'churn', unit: 'percent', window: { start: ymd(cutoff), end: ymd(asOf) }, filter: { product: product || 'all', channel: channel || 'all' }, points };
  } else {
    // revenue | sales | rebills
    const firstDate = new Map();
    if (metric === 'sales' || metric === 'rebills') {
      for (const c of charges) {
        if (c.status !== 'Paid' || c.net <= 0 || !c.product) continue;
        const id = c.email || c.customerId || c.invoiceId;
        if (!id) continue;
        const kk = c.product + '||' + id;
        const cur = firstDate.get(kk);
        if (!cur || c.date < cur) firstDate.set(kk, c.date);
      }
    }
    for (const c of charges) {
      if (c.net <= 0 || c.currency !== 'eur') continue;
      const mk = ym(c.date);
      if (metric === 'revenue') { ensure(mk); buckets[mk] += c.net; }
      else {
        const id = c.email || c.customerId || c.invoiceId;
        const f = c.product && id ? firstDate.get(c.product + '||' + id) : null;
        const isSale = f && c.date.getTime() === f.getTime();
        if ((metric === 'sales' && isSale) || (metric === 'rebills' && !isSale)) { ensure(mk); buckets[mk] += c.net; }
      }
    }
  }

  // fill gaps
  const m0 = new Date(ym(cutoff) + '-01T12:00:00Z');
  const mZ = new Date(ym(asOf) + '-01T12:00:00Z');
  for (let d = new Date(m0); d <= mZ; d.setUTCMonth(d.getUTCMonth() + 1)) ensure(ym(d));
  const points = Object.keys(buckets).sort().map((m) => ({ month: m, value: round(buckets[m]) }));
  return { metric, window: { start: ymd(cutoff), end: ymd(asOf) }, filter: { product: product || 'all', channel: channel || 'all' }, points };
}

/** Exact period-vs-period comparison for one metric. */
export function comparePeriods({ metric = 'revenue_eur', a_start, a_end, b_start, b_end, product, channel } = {}) {
  const a = queryMetrics({ start_date: a_start, end_date: a_end, product, channel });
  const b = queryMetrics({ start_date: b_start, end_date: b_end, product, channel });
  const av = a[metric], bv = b[metric];
  const delta = round((av || 0) - (bv || 0));
  const pct = bv ? Math.round((delta / bv) * 1000) / 10 : null;
  return {
    metric,
    period_a: { window: a.window, value: av },
    period_b: { window: b.window, value: bv },
    delta,
    pct_change: pct,
  };
}

function round(n) { return Math.round((n || 0) * 100) / 100; }

export { TRACKED };
