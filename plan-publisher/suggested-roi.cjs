'use strict';

// Serialized into the authenticated creation page. Never use the editable
// field itself, a budget, or another plan's recommendation as a quote.
function suggestedRoiInPage({observation, index}) {
  if (!observation || observation !== window.__directDraftObservation) return null;
  const input = window.__directDraftElements?.[index];
  if (!input?.isConnected || input.id !== 'overallRoiInputNumber' ||
      !input.getClientRects().length || input.closest('[role=dialog],[aria-modal=true]')) return null;
  const controls = [...document.querySelectorAll('[aria-label="净成交金额口径"]')].filter(x=>x.getClientRects().length);
  if (controls.length !== 1) return null;
  for (let p=input.parentElement; p && p!==document.body; p=p.parentElement) {
    if (!p.contains(controls[0])) continue;
    const text = p.innerText.replace(/[ \t]+/g,' ').trim();
    if (/投放日预算/.test(text)) break;
    if (!/出价分析/.test(text)) continue;
    // The card shows the number ABOVE 建议出价. Ignore the current bid,
    // hourly equivalent, predicted percentages and other scaling options.
    const lines = text.slice(text.indexOf('出价分析')+4).split(/\n+/).map(t=>t.trim()).filter(Boolean);
    const quotes = [];
    const price = /^\d+(?:\.\d{1,4})?$/;
    for (const [i,line] of lines.entries()) {
      if (/^建议出价[：:]?$/.test(line)) {
        const adjacent = [lines[i-1],lines[i+1]].filter(t=>price.test(t));
        if (adjacent.length !== 1) return null;
        quotes.push(Number(adjacent[0]));
      } else {
        const inline = line.match(/^(?:建议出价\s*[：:]?\s*(\d+(?:\.\d{1,4})?)|(\d+(?:\.\d{1,4})?)\s*建议出价)$/);
        if (inline) quotes.push(Number(inline[1] || inline[2]));
      }
    }
    if (quotes.length !== 1) return null;
    const value = quotes[0];
    const summary = text.match(/系统建议\s*[：:]?\s*(\d+(?:\.\d+)?)/);
    if (summary && Number(summary[1]) !== value) return null;
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  return null;
}

module.exports={suggestedRoiInPage};
