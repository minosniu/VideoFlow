import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_CODE, VideoFlowError } from './errors.js';

export function resolveSkillPath(): string {
  const skillDir = fileURLToPath(new URL('../skills/videoflow', import.meta.url));
  const skillMd = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMd)) {
    throw new VideoFlowError(
      `Bundled skill not found at ${skillMd}`,
      EXIT_CODE.VALIDATION,
      'SKILL_NOT_FOUND',
    );
  }
  return skillDir;
}
