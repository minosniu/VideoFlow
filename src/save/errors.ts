import { EXIT_CODE, VideoFlowError } from '../errors.js';
import type { SavePlanResult } from '../save-plan.js';

export class PlanChangedError extends VideoFlowError {
  readonly freshPlan: SavePlanResult;

  constructor(message: string, freshPlan: SavePlanResult) {
    super(message, EXIT_CODE.CONFLICT, 'PLAN_CHANGED');
    this.freshPlan = freshPlan;
  }
}

