'use strict';

/**
 * 全店当天消耗达到 20 元后，严格按费用分 > 订单数 × 每单阈值分判断。
 * 真实 0 单的费用限额为 0。订单缺失或非法时拒绝判定。
 * 上游核实费用、订单属于同店同日。比较时不对每单成本四舍五入。
 */

const { DataGuardError } = require('../lib/errors');

const SPEND_FLOOR_CENTS = 2000;

/**
 * @param {object} p
 * @param {number} p.costCents       整数分（>=0）
 * @param {number} p.orders          整数（>=0）
 * @param {number} p.thresholdCents  整数分/单（>0）
 * @returns {{over:boolean, spendProtected:boolean, pauseEligible:boolean, roiTooLow:boolean,
 *   costCents, orders, expectedCents:number, spendFloorCents:number, reason:string}}
 */
function evaluateWholeShopCostPerOrder({ costCents, orders, thresholdCents }) {
  if (!Number.isSafeInteger(costCents) || costCents < 0) {
    throw new DataGuardError(`全店推广费用不是有效整数分: ${JSON.stringify(costCents)}`);
  }
  if (!Number.isSafeInteger(orders) || orders < 0) {
    throw new DataGuardError(`全店订单数不是有效非负整数: ${JSON.stringify(orders)}`);
  }
  if (!Number.isSafeInteger(thresholdCents) || thresholdCents <= 0) {
    throw new DataGuardError(`每单成本阈值不是有效正整数分: ${JSON.stringify(thresholdCents)}`);
  }
  const expectedCents = orders * thresholdCents; // 整数运算：订单数×阈值分（0 单 → 0）
  const spendProtected = costCents < SPEND_FLOOR_CENTS;
  const over = costCents > expectedCents;
  const pauseEligible = over && !spendProtected;
  const roiTooLow = pauseEligible;
  let reason;
  if (orders === 0) {
    reason = `当天全店 0 单，消耗 ${costCents} 分，${spendProtected ? '不足' : '已达到'} ${SPEND_FLOOR_CENTS / 100} 元，${pauseEligible ? '满足暂停条件' : '不自动暂停'}`;
  } else if (over && spendProtected) {
    reason = `全店每单成本超标，当天消耗 ${costCents} 分不足 ${SPEND_FLOOR_CENTS / 100} 元，不自动暂停`;
  } else if (over) {
    reason = `全店触发：当天推广费用 ${costCents} 分 > 订单数 ${orders} × 阈值 ${thresholdCents} 分 = ${expectedCents} 分（严格大于，恰好相等不关闭；暂停资格成立）`;
  } else {
    reason = `未触发：当天推广费用 ${costCents} 分 ≤ 订单数 ${orders} × 阈值 ${thresholdCents} 分 = ${expectedCents} 分`;
  }
  return {
    over,
    spendProtected,
    pauseEligible,
    roiTooLow,
    costCents, orders, expectedCents, spendFloorCents: SPEND_FLOOR_CENTS,
    reason,
  };
}

/** 供展示的每单成本文本（仅展示用，绝不参与判定）。 */
function perOrderDisplayText(costCents, orders) {
  if (!Number.isSafeInteger(orders) || orders <= 0) return '—（订单为 0，无法计算）';
  return `${(costCents / orders / 100).toFixed(4)} 元/单（精确值 ${costCents}/${orders} 分，判定用整数运算）`;
}

module.exports = { evaluateWholeShopCostPerOrder, perOrderDisplayText, SPEND_FLOOR_CENTS };
// 开关目标状态决策见 ad-switch-decision.js（单独 require，避免与本模块循环依赖）。
