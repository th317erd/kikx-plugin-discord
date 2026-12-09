'use strict';

// =============================================================================
// Telling "the pool is not there yet" from "the query failed"
// =============================================================================
// create-server wraps the plugin database as { query: () => pool.query(...) } and that pool
// is created lazily by the migration run. So during boot the handle exists while
// dereferencing it throws a TypeError from inside db().query() - "Cannot read properties of
// null (reading 'query')".
//
// That throw and a genuine query failure look similar at the call site, and treating them
// alike is how a normal boot gets reported as a broken binding table (kink 2: a
// once-per-boot ERROR that read like the table was missing). They need different
// responses - wait versus investigate - so they are classified here, in one place, instead
// of by an inline pattern match at each catch.
//
// Kept deliberately narrow: it matches the lazy-pool dereference, not every TypeError, so a
// real failure can never be swallowed by being vaguely similar.

export function isLazyPoolNotReady(error) {
  if (!error) return false;
  if (error.code === 'DATABASE_NOT_READY' || error.code === 'POOL_NOT_READY') return true;
  if (error instanceof TypeError) {
    let message = String(error.message);
    if (/Cannot read propert.*'query'/.test(message)) return true;
    if (/undefined \(reading 'query'\)/.test(message)) return true;
  }
  return false;
}
