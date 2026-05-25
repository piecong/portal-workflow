// 评审循环控制流(produce → review → reproduce,最多 maxIter 轮)。
//
// verdict 的 marker 解析已经搬到 agent-output-parser.js(TODO #17 单一入口),
// 本文件只剩控制流。re-export parseVerdict 是为了避免外部历史 import 路径全部需要改。
import { parseVerdict } from './agent-output-parser.js';

export { parseVerdict };

// 评审循环 helper
//   makeProducer: () => Promise<string>  生产被评审产物路径(architecture-design.md 或 git diff 信息)
//   makeReviewer: (productPath, iteration) => Promise<string>  跑 reviewer 输出 review-N.md 路径
//   maxIter: 默认 3
//   onFailed(iteration, reviewMd): 评审 FAILED 时回调
//   onAdjust(iteration, reviewMd): NEEDS_ADJUSTMENT 时回调,通常用于把 review 反馈传回 producer
// 返回:
//   { passed: true/false, iterations, finalVerdict }
export async function reviewLoop({
  produce,        // () => Promise<{ productPath, productMd }>
  reproduce,      // (reviewMd) => Promise<{ productPath, productMd }>
  review,         // (productMd, iteration) => Promise<{ reviewPath, reviewMd }>
  maxIter = 3,
  onIteration,    // (i, {productMd, reviewMd, verdict}) => Promise<void>
  onPhaseStart,   // (phase, i) => Promise<void>  phase ∈ {'produce','review','reproduce'}
                  //   给调用方机会在每个耗时子阶段开始前发"进行中"评论
                  //   (一次 review loop 最多 3 轮 × 2 phase = 6 次回调)
}) {
  if (onPhaseStart) await onPhaseStart('produce', 1);
  let { productPath, productMd } = await produce();
  let verdict, reviewPath, reviewMd;
  for (let i = 1; i <= maxIter; i++) {
    if (onPhaseStart) await onPhaseStart('review', i);
    ({ reviewPath, reviewMd } = await review(productMd, i));
    verdict = parseVerdict(reviewMd) || 'NEEDS_ADJUSTMENT';
    if (onIteration) await onIteration(i, { productMd, reviewMd, verdict, productPath, reviewPath });
    if (verdict === 'PASSED') {
      return { passed: true, iterations: i, finalVerdict: verdict, productPath, reviewPath };
    }
    if (verdict === 'FAILED') {
      return { passed: false, iterations: i, finalVerdict: verdict, productPath, reviewPath };
    }
    if (i === maxIter) {
      // NEEDS_ADJUSTMENT 撞到上限 → 强制降级 FAILED
      return { passed: false, iterations: i, finalVerdict: 'FAILED_MAX_ITER', productPath, reviewPath };
    }
    if (onPhaseStart) await onPhaseStart('reproduce', i + 1);
    ({ productPath, productMd } = await reproduce(reviewMd));
  }
  return { passed: false, iterations: maxIter, finalVerdict: 'FAILED', productPath, reviewPath };
}
