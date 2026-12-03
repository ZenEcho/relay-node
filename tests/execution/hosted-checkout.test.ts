import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hostedAmountTotal,
  hostedPollOutcome,
  hostedSubmissionFailure,
  pageIsWaitable,
} from '../../apps/worker/src/execution/hosted-checkout.js';

test('the checkout page amount wins over any snapshot total', () => {
  assert.equal(hostedAmountTotal({ total_summary: { due: 98214, total: 110000 } }), 98214);
  assert.equal(hostedAmountTotal({ total_summary: { total: 110000 } }), 110000);
  assert.equal(hostedAmountTotal({ amount_due: 0 }), 0);
  assert.equal(hostedAmountTotal({ checkout_session: { total_summary: { due: 1234 } } }), 1234);
  assert.equal(hostedAmountTotal({ invoice: { amount_due: 500 } }), 500);
  for (const value of [{}, { total_summary: { due: -1 } }, { total_summary: { due: 1.5 } }, null])
    assert.equal(hostedAmountTotal(value), undefined);
});

test('a failed submission attempt reports the Stripe error code', () => {
  assert.equal(
    hostedSubmissionFailure({
      submission_attempt: { state: 'failed', error: { code: 'checkout_upcoming_invoice_mismatch' } },
    }),
    'checkout_upcoming_invoice_mismatch',
  );
  assert.equal(
    hostedSubmissionFailure({ submission_attempt: { state: 'failed', error: { decline_code: 'card_declined' } } }),
    'card_declined',
  );
  // 审批前、成功后和普通页面都不算失败。
  assert.equal(hostedSubmissionFailure({ submission_attempt: { state: 'requires_approval' } }), undefined);
  assert.equal(hostedSubmissionFailure({ submission_attempt: { state: 'succeeded' } }), undefined);
  assert.equal(hostedSubmissionFailure({ status: 'open', payment_status: 'unpaid' }), undefined);
  assert.equal(hostedSubmissionFailure(null), undefined);
});

test('a page that can no longer change ends the page polling early', () => {
  assert.equal(pageIsWaitable({ status: 'open', payment_status: 'unpaid' }), true);
  assert.equal(pageIsWaitable({ status: 'incomplete', payment_status: 'unpaid' }), true);
  assert.equal(pageIsWaitable({ status: 'open' }), true);
  // Expired or complete-but-unpaid pages never become paid by waiting.
  assert.equal(pageIsWaitable({ status: 'expired', payment_status: 'unpaid' }), false);
  assert.equal(pageIsWaitable({ status: 'complete', payment_status: 'unpaid' }), false);
  assert.equal(pageIsWaitable({ status: 'canceled' }), false);
  assert.equal(pageIsWaitable(null), true);
});

test('a /poll snapshot decides settle, wait or stop from the reported states', () => {
  assert.deepEqual(hostedPollOutcome(['paid']), { outcome: 'paid' });
  assert.deepEqual(hostedPollOutcome(['processing']), { outcome: 'paid' });
  assert.deepEqual(hostedPollOutcome(['open', 'unpaid']), { outcome: 'wait' });
  assert.deepEqual(hostedPollOutcome(['requires_action']), { outcome: 'wait' });
  assert.deepEqual(hostedPollOutcome(['failed']), { outcome: 'failed', state: 'failed' });
  assert.deepEqual(hostedPollOutcome(['expired']), { outcome: 'failed', state: 'expired' });
  assert.deepEqual(hostedPollOutcome(['requires_payment_method']), {
    outcome: 'failed',
    state: 'requires_payment_method',
  });
  // An unfamiliar or empty snapshot must not burn the remaining poll rounds.
  assert.deepEqual(hostedPollOutcome(['some_new_state']), { outcome: 'stop' });
  assert.deepEqual(hostedPollOutcome([]), { outcome: 'stop' });
});
