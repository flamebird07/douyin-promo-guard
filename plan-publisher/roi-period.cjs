'use strict';

// Serialized by Playwright. Only the two radio labels inside the ROI formula
// are candidates. The adjacent badge is marketing copy, not a third option.
function roiPeriodInPage({ select = false, observation, index } = {}) {
  const visible = e => e.getClientRects().length && e.getBoundingClientRect().width > 0 &&
    e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility === 'visible';
  const roots = [...document.querySelectorAll('[aria-label="净成交金额口径"]')].filter(visible);
  if (roots.length !== 1) return 'missing-or-ambiguous';
  const root = roots[0];
  if (root.closest('[role="dialog"],[aria-modal="true"]')) return 'wrong-scope';
  const labels = [...root.querySelectorAll('label.aurora-qc-radio-button-wrapper')].filter(visible);
  const label = pattern => labels.find(el => pattern.test(el.innerText.replace(/\s+/g, '')));
  const one = label(/^1小时净成交金额$/);
  const day = label(/^24小时净成交金额(?:结算金额提升)?$/);
  if (labels.length !== 2 || !day || !one || root.querySelectorAll('input[type=radio]').length !== 2) return 'ambiguous-options';
  const radio = el => el.querySelector('input[type=radio]');
  const checked = el => el.classList.contains('aurora-qc-radio-button-wrapper-checked');
  if (!radio(one) || !radio(day) || radio(one).checked === radio(day).checked ||
      [one, day].some(el => checked(el) !== radio(el).checked)) return 'unstable';
  if (radio(day).checked) return '24h';
  if (!select) return '1h';
  const input = window.__directDraftElements?.[index];
  if (!observation || observation !== window.__directDraftObservation || !input?.isConnected ||
      input.tagName !== 'INPUT' || !visible(input)) return 'expired';
  let parent = input.parentElement;
  for (let i = 0; parent && i < 12; i++, parent = parent.parentElement) {
    if (!parent.contains(root)) continue;
    const fields = [...parent.querySelectorAll('input,textarea')].filter(e => visible(e) && !root.contains(e));
    if (fields.length !== 1 || fields[0] !== input) break;
    if (!/综合营销ROI目标/i.test(parent.innerText.replace(/\s+/g, ''))) continue;
    if (radio(day).matches(':disabled') || day.closest('[aria-disabled=true], [disabled]') ||
        day.classList.contains('aurora-qc-radio-button-wrapper-disabled')) return 'disabled';
    day.click();
    return 'clicked';
  }
  return 'wrong-scope';
}
module.exports = { roiPeriodInPage };
