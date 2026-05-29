// 评审循环控制流 produce → review → reproduce(maxIter 轮)。verdict 解析归 agent-output-parser。
import { parseVerdict } from './agent-output-parser.js';

export { parseVerdict };

// passOnMaxIterAdjust=true:NEEDS_ADJUSTMENT 撞顶视为 PASSED_MAX_ITER。设计阶段适合(stage 03 还有 code-reviewer)。
// onPhaseStart('produce'|'review'|'reproduce', i):每个耗时子阶段开始前调,调用方可发"进行中"评论。
export async function reviewLoop({
  produce,
  reproduce,
  review,
  maxIter = 3,
  passOnMaxIterAdjust = false,
  onIteration,
  onPhaseStart,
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
      if (passOnMaxIterAdjust) {
        return { passed: true, iterations: i, finalVerdict: 'PASSED_MAX_ITER', productPath, reviewPath };
      }
      return { passed: false, iterations: i, finalVerdict: 'FAILED_MAX_ITER', productPath, reviewPath };
    }
    if (onPhaseStart) await onPhaseStart('reproduce', i + 1);
    ({ productPath, productMd } = await reproduce(reviewMd));
  }
  return { passed: false, iterations: maxIter, finalVerdict: 'FAILED', productPath, reviewPath };
}
