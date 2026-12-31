/**
 * Stripe → Firestore incremental refresh.
 *
 * Reads the latest `created` timestamp from the cache, calls Stripe's
 * /v1/charges?created[gt]=<ts> in paginated batches, writes new docs to
 * Firestore in batches of 500, and merges them into the in-memory cache.
 *
 * Pulls from the main account (STRIPE_KEY) and, when STRIPE_THRIVECART_KEY is
 * set, the ThriveCart account too. Every ThriveCart sale is the Atomic
 * Homework one-click upsell, so ThriveCart charges are stored under that
 * product unless their description names another product (e.g. Memory Machine).
 *
 * Each run also re-reads the last REFUND_LOOKBACK_DAYS of charges so refunds
 * and reversals made after a charge was first synced are picked up. For charges
 * already in the cache only the refund fields (status, amount_refunded) are
 * updated, so enriched product names are kept.
 *
 * Idempotent: dedupes by charge ID. Safe to call repeatedly.
 */

import { getDb } from './firebase.js';
import { getCachedCharges, appendToCache, updateCachedCharges, recordRefresh, ensureWarm } from './cache.js';
import { enrichCharges } from './stripe-enrich.js';

const COLLECTION = 'charges';
const STRIPE_BASE = 'https://api.stripe.com/v1';
const PAGE_SIZE = 100;
const FIRESTORE_BATCH = 500;
const MAX_PAGES = 1000; // safety stop; 100k charges max per refresh
const REFUND_LOOKBACK_DAYS = 45;

const ATOMIC = 'Mr. Vigs Atomic Homework';

function getStripeKey() {
  const key = process.env.STRIPE_KEY;
  if (!key) throw new Error('STRIPE_KEY env var is not set.');
  return key;
}

// ThriveCart descriptions vary; anything not naming a tracked product or the
// dictionary is the Atomic Homework upsell (the only thing sold there).
function thrivecartProduct(desc) {
  const low = (desc || '').toLowerCase();
  // The Memory Machine costs the same as Atomic Homework (€39 / €351), so it is told apart by name.
  if (/memory\s*machine/.test(low)) return 'Memory Machine';
  if (low.includes('everything bundle')) return desc.trim();
  if (low.includes('atomic homework')) return ATOMIC;
  if (low.includes('dictionary')) return desc.trim();
  if (low.includes('vig village') || low.includes('vitamin v') || low.includes('speaking school')) return desc.trim();
  return ATOMIC;
}

/** Map a Stripe charge object into the shape we store in Firestore. */
function mapStripeCharge(c, account = 'main') {
  if (!c.paid && !c.refunded && c.status !== 'succeeded') return null;
  const amount = (c.amount || 0) / 100;
  const amountRefunded = (c.amount_refunded || 0) / 100;
  let status;
  if (c.refunded || amountRefunded > 0) status = 'Refunded';
  else if (c.status === 'succeeded' && c.paid) status = 'Paid';
  else return null;

  let customerId = '';
  let customerEmail = '';
  if (c.customer) {
    if (typeof c.customer === 'object') {
      customerId = c.customer.id || '';
      customerEmail = (c.customer.email || '').toLowerCase();
    } else {
      customerId = c.customer;
    }
  }
  if (!customerEmail && c.billing_details?.email) customerEmail = c.billing_details.email.toLowerCase();
  if (!customerEmail && c.receipt_email) customerEmail = c.receipt_email.toLowerCase();

  const invoice = c.invoice || '';
  if (account === 'thrivecart') {
    return {
      id: c.id,
      created: c.created,
      amount,
      amount_refunded: amountRefunded,
      currency: c.currency || '',
      status,
      description: thrivecartProduct(c.description),
      raw_description: c.description || '',
      customer_id: customerId,
      customer_email: customerEmail,
      invoice_id: invoice,
      channel: 'thrivecart',
      account: 'thrivecart',
      source: 'stripe_api',
    };
  }
  return {
    id: c.id,
    created: c.created,
    amount,
    amount_refunded: amountRefunded,
    currency: c.currency || '',
    status,
    description: c.description || '',
    customer_id: customerId,
    customer_email: customerEmail,
    invoice_id: invoice,
    channel: invoice ? 'native_stripe_sub' : 'kartra_orchestrated',
    source: 'stripe_api',
  };
}

async function fetchStripePage({ key, sinceTs, startingAfter }) {
  const params = new URLSearchParams();
  params.set('limit', String(PAGE_SIZE));
  params.append('expand[]', 'data.customer');
  if (sinceTs > 0) params.set('created[gt]', String(sinceTs));
  if (startingAfter) params.set('starting_after', startingAfter);
  const url = `${STRIPE_BASE}/charges?${params.toString()}`;
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + key } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Stripe ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

function getLatestTimestamp(account) {
  const charges = getCachedCharges();
  let max = 0;
  for (const c of charges) {
    if (c.channel === 'paypal') continue;
    if ((c.account || 'main') !== account) continue;
    const v = parseInt(c.created, 10);
    if (v > max) max = v;
  }
  return max;
}

async function writeBatchToFirestore(rows) {
  if (!rows.length) return;
  const db = getDb();
  for (let i = 0; i < rows.length; i += FIRESTORE_BATCH) {
    const chunk = rows.slice(i, i + FIRESTORE_BATCH);
    const batch = db.batch();
    for (const r of chunk) {
      const ref = db.collection(COLLECTION).doc(r.id);
      batch.set(ref, r, { merge: true });
    }
    await batch.commit();
  }
}

/**
 * Public entry: pull charges from Stripe since cache's max timestamp,
 * persist them, update the cache. Returns a summary.
 */
async function pullAccount(account, key) {
  const latestTs = getLatestTimestamp(account);
  const sinceTs = latestTs > 0 ? Math.max(0, latestTs - REFUND_LOOKBACK_DAYS * 86400) : 0;
  const cachedById = new Map();
  if (sinceTs > 0) {
    for (const c of getCachedCharges()) {
      if (c.channel === 'paypal') continue;
      if (parseInt(c.created, 10) > sinceTs) cachedById.set(c.id, c);
    }
  }
  const refundChanges = [];
  console.log(`[refresh] ${account}: sinceTs=${sinceTs} (${sinceTs ? new Date(sinceTs * 1000).toISOString() : 'epoch'})`);
  const fresh = [];
  let scanned = 0;
  let startingAfter = null;
  let pages = 0;
  while (pages < MAX_PAGES) {
    pages++;
    const data = await fetchStripePage({ key, sinceTs, startingAfter });
    const page = data?.data || [];
    if (!page.length) break;
    for (const c of page) {
      scanned++;
      const row = mapStripeCharge(c, account);
      if (!row) continue;
      const cached = cachedById.get(row.id);
      if (!cached) { fresh.push(row); continue; }
      if (cached.status !== row.status || Number(cached.amount_refunded || 0) !== row.amount_refunded) {
        refundChanges.push({ id: row.id, status: row.status, amount_refunded: row.amount_refunded });
      }
    }
    if (!data.has_more) break;
    startingAfter = page[page.length - 1].id;
  }
  return { sinceTs, pages, scanned, fresh, refundChanges };
}

let running = null; // in-flight refresh, so clicks and the cron don't overlap

export function refreshFromStripe() {
  if (!running) {
    running = runRefresh().finally(() => { running = null; });
  }
  return running;
}

async function runRefresh() {
  const t0 = Date.now();
  try {
    return await doRefresh(t0);
  } catch (err) {
    recordRefresh({ error: err.message, durationMs: Date.now() - t0, finishedAt: new Date().toISOString() });
    console.error(`[refresh] failed: ${err.message}`);
    throw err;
  }
}

async function doRefresh(t0) {
  // The cache tells us where the last sync stopped. Without it we'd pull every
  // charge ever made and write them all again, so load it first.
  try {
    await ensureWarm();
  } catch (err) {
    throw new Error('Could not load saved charges from Firestore: ' + err.message);
  }
  const main = await pullAccount('main', getStripeKey());
  const { sinceTs } = main;
  let { pages, scanned } = main;
  const fresh = main.fresh;
  const refundChanges = main.refundChanges;

  // ThriveCart account: failures here must not block the main account.
  let thrivecart = null;
  if (process.env.STRIPE_THRIVECART_KEY) {
    try {
      const tc = await pullAccount('thrivecart', process.env.STRIPE_THRIVECART_KEY);
      fresh.push(...tc.fresh);
      refundChanges.push(...tc.refundChanges);
      pages += tc.pages;
      scanned += tc.scanned;
      thrivecart = { scanned: tc.scanned, fetched: tc.fresh.length };
    } catch (err) {
      console.error('[refresh] ThriveCart account failed (non-fatal):', err.message);
      thrivecart = { error: err.message };
    }
  }

  // Write to Firestore, then merge into cache
  await writeBatchToFirestore(fresh);
  const { added, updated } = appendToCache(fresh);

  // Refunds/reversals on charges we already had
  await writeBatchToFirestore(refundChanges);
  const refundsUpdated = refundChanges.length ? updateCachedCharges(refundChanges) : 0;

  // Attribute native subs still showing a generic invoice label (new ones,
  // plus any older ones missed before, e.g. labels in other languages)
  let enrichedCount = 0;
  try {
    const e = await enrichCharges(getCachedCharges());
    enrichedCount = e.enriched;
  } catch (err) {
    console.error('[refresh] native-sub enrichment failed (non-fatal):', err.message);
  }

  const result = {
    sinceTs,
    pages,
    scanned,
    fetched: fresh.length,
    added,
    updated,
    refundsUpdated,
    enriched: enrichedCount,
    thrivecart,
    durationMs: Date.now() - t0,
    finishedAt: new Date().toISOString(),
  };
  recordRefresh(result);
  console.log(`[refresh] done: ${JSON.stringify(result)}`);
  return result;
}
