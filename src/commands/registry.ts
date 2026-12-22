import { EXIT_CODE, VideoFlowError } from '../errors.js';

export type CommandCategory = 'Q' | 'W' | 'S';

export type CommandEffect =
  | 'read'
  | 'write-repository'
  | 'write-workspace'
  | 'write-project-state'
  | 'write-derived'
  | 'write-external'
  | 'listen-local'
  | 'long-running';

export type CommandGroup =
  | '环境与契约'
  | '项目、归档与发布'
  | '尝试与返工'
  | '查询与关系图'
  | '工作区、索引与恢复'
  | '混剪、协作与发布流程'
  | '本地服务';

export interface CommandParamRename {
  oldFlag: string;
  newFlag: string;
  targetField: string;
}

export interface CommandDefinition {
  name: string;
  category: CommandCategory;
  group: CommandGroup;
  summary: string;
  effects: CommandEffect[];
  context: Array<'--repo' | '--project'>;
  legacyEntries: string[];
  params: string[];
  paramRenames?: CommandParamRename[];
  inputType: string;
  returnType: string;
  approval?: string;
  errorCodes: string[];
  warning?: string;
  hiddenLegacy?: boolean;
  example: string;
}

export const CONTROLLED_VERBS = [
  'get',
  'list',
  'diff',
  'trace',
  'analyze',
  'check',
  'verify',
  'plan',
  'init',
  'create',
  'start',
  'finish',
  'pause',
  'abandon',
  'reopen',
  'archive',
  'record',
  'import',
  'confirm',
  'apply',
  'switch',
  'restore',
  'recover',
  'rebuild',
  'drop',
  'invalidate',
  'allocate',
  'consume',
  'hand-off',
  'accept',
  'take-over',
  'prepare',
  'publish',
  'serve',
] as const;

export const BARE_VERBS = new Set<string>(['diff', 'serve']);

export const COMMAND_REGISTRY: readonly CommandDefinition[] = [
  // 环境与契约
  {
    name: 'check-environment',
    category: 'Q',
    group: '环境与契约',
    summary: '检查 OpenMontage 环境、Python、FFmpeg、Git LFS 等依赖',
    effects: ['read'],
    context: [],
    legacyEntries: ['preflight'],
    params: ['[--json]'],
    inputType: 'void',
    returnType: 'PreflightReport',
    errorCodes: ['VALIDATION', 'OPENMONTAGE_PREFLIGHT'],
    example: 'vf check-environment --json',
  },
  {
    name: 'check-contract',
    category: 'Q',
    group: '环境与契约',
    summary: '校验契约目录、单文件或 fixture 集合',
    effects: ['read'],
    context: [],
    legacyEntries: ['contract check'],
    params: ['[--repo <dir> | --fixture <dir> | --file <file> --kind <kind>]', '[--json]'],
    inputType: 'ContractCheckInput',
    returnType: 'ContractCheckReport',
    errorCodes: ['VALIDATION'],
    example: 'vf check-contract --fixture test/fixtures --json',
  },

  // 项目、归档与发布
  {
    name: 'init-project',
    category: 'W',
    group: '项目、归档与发布',
    summary: '初始化 VideoFlow 项目与初始尝试状态',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['project init'],
    params: ['--repo <project>', '--project <id>', '[--issue <ref>]', '[--json]'],
    inputType: 'InitProjectInput',
    returnType: 'InitProjectResult',
    errorCodes: ['VALIDATION', 'GIT', 'PROJECT_EXISTS'],
    example: 'vf init-project --repo ./demo --project demo --json',
  },
  {
    name: 'start-receipt',
    category: 'W',
    group: '项目、归档与发布',
    summary: '开始外部调用回执并预占预算',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['receipt begin'],
    params: ['--repo <project>', '--project <id>', '--file <receipt.json>', '[--retry]', '[--json]'],
    inputType: 'ReceiptBeginInput',
    returnType: 'ReceiptResult',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf start-receipt --repo ./demo --project demo --file receipt.json --json',
  },
  {
    name: 'finish-receipt',
    category: 'W',
    group: '项目、归档与发布',
    summary: '结束外部调用回执并结算成本',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['receipt end'],
    params: ['--repo <project>', '--project <id>', '--file <receipt.json>', '[--json]'],
    inputType: 'ReceiptEndInput',
    returnType: 'ReceiptResult',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf finish-receipt --repo ./demo --project demo --file receipt.json --json',
  },
  {
    name: 'archive-stage',
    category: 'W',
    group: '项目、归档与发布',
    summary: '归档指定阶段的快照与证据',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['archive'],
    params: [
      '--repo <project>',
      '--project <id>',
      '--stage <stage>',
      '--task <id>',
      '--archive-task <id>',
      '--run <id>',
      '--base <sha>',
      '--paths <a,b>',
      '[--attempt <id>]',
      '[--change <id>]',
      '[--issue <ref>]',
      '[--generation <n>]',
      '[--retry]',
      '[--json]',
    ],
    inputType: 'ArchiveStageInput',
    returnType: 'ArchiveStageResult',
    errorCodes: ['VALIDATION', 'BLOCKED', 'CONFLICT'],
    example: 'vf archive-stage --repo ./demo --project demo --stage script --task t1 --archive-task at1 --run r1 --base HEAD --paths a.json --json',
  },
  {
    name: 'get-archive-status',
    category: 'Q',
    group: '项目、归档与发布',
    summary: '查询归档任务状态',
    effects: ['read'],
    context: ['--repo', '--project'],
    legacyEntries: ['status'],
    params: ['--repo <project>', '--project <id>', '--task <id>', '[--run <id>]', '[--json]'],
    inputType: 'ArchiveStatusInput',
    returnType: 'ArchiveStatusResult',
    errorCodes: ['VALIDATION'],
    example: 'vf get-archive-status --repo ./demo --project demo --task t1 --json',
  },
  {
    name: 'create-release',
    category: 'W',
    group: '项目、归档与发布',
    summary: '创建正式发布标签与记录',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['release create'],
    params: [
      '--repo <project>',
      '--project <id>',
      '--release <id|auto>',
      '--request-id <id>',
      '--at <sha>',
      '--final-path <rel>',
      '[--approval-file <file>]',
      '[--allow-v1]',
      '[--source-release <id>]',
      '[--remix-result <file>]',
      '[--credential-file <file>]',
      '[--candidate <id>]',
      '[--task <id>]',
      '[--issue <ref>]',
      '[--approval-comment <id>]',
      '[--authorization <file>]',
      '[--json]',
    ],
    paramRenames: [{ oldFlag: '--request', newFlag: '--request-id', targetField: 'request' }],
    inputType: 'CreateReleaseInput',
    returnType: 'CreateReleaseResult',
    approval: 'managed 模式需审批凭证与授权',
    errorCodes: ['VALIDATION', 'BLOCKED', 'CONFLICT'],
    example: 'vf create-release --repo ./demo --project demo --release V1 --request-id req-1 --at <sha> --final-path out.mp4 --json',
  },
  {
    name: 'verify-release',
    category: 'Q',
    group: '项目、归档与发布',
    summary: '校验发布标签与快照完整性（只读）',
    effects: ['read'],
    context: ['--repo'],
    legacyEntries: ['release verify'],
    params: ['--repo <project>', '--release <id>', '[--json]'],
    inputType: 'VerifyReleaseInput',
    returnType: 'VerifyReleaseResult',
    errorCodes: ['VALIDATION'],
    example: 'vf verify-release --repo ./demo --release V2 --json',
  },

  // 尝试与返工
  {
    name: 'start-attempt',
    category: 'W',
    group: '尝试与返工',
    summary: '从指定发布或快照创建并启动尝试工作区',
    effects: ['write-workspace', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['attempt start'],
    params: [
      '--repo <main>',
      '--project <id>',
      '--attempt <id>',
      '--from <Vn|sha>',
      '--task <id>',
      '[--issue <ref>]',
      '[--requirement-file <file>]',
      '[--json]',
    ],
    inputType: 'StartAttemptInput',
    returnType: 'AttemptResult',
    errorCodes: ['VALIDATION', 'CONFLICT'],
    example: 'vf start-attempt --repo ./demo --project demo --attempt a1 --from V1 --task t1 --json',
  },
  {
    name: 'get-attempt-status',
    category: 'Q',
    group: '尝试与返工',
    summary: '查询单个尝试的当前状态',
    effects: ['read'],
    context: ['--project'],
    legacyEntries: ['attempt status'],
    params: ['--project <id>', '--attempt <id>', '[--json]'],
    inputType: 'AttemptRefInput',
    returnType: 'AttemptResult',
    errorCodes: ['VALIDATION'],
    example: 'vf get-attempt-status --project demo --attempt a1 --json',
  },
  {
    name: 'pause-attempt',
    category: 'W',
    group: '尝试与返工',
    summary: '暂停进行中的尝试',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['attempt pause'],
    params: ['--project <id>', '--attempt <id>', '[--reason <text>]', '[--json]'],
    inputType: 'AttemptTransitionInput',
    returnType: 'AttemptResult',
    errorCodes: ['VALIDATION'],
    example: 'vf pause-attempt --project demo --attempt a1 --reason "wait review" --json',
  },
  {
    name: 'abandon-attempt',
    category: 'W',
    group: '尝试与返工',
    summary: '放弃指定尝试',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['attempt abandon'],
    params: ['--project <id>', '--attempt <id>', '[--reason <text>]', '[--json]'],
    inputType: 'AttemptTransitionInput',
    returnType: 'AttemptResult',
    errorCodes: ['VALIDATION'],
    example: 'vf abandon-attempt --project demo --attempt a1 --reason "superseded" --json',
  },
  {
    name: 'list-attempts',
    category: 'Q',
    group: '尝试与返工',
    summary: '列出项目的全部尝试',
    effects: ['read'],
    context: ['--project'],
    legacyEntries: ['attempts'],
    params: ['--project <id>', '[--json]'],
    inputType: 'ProjectInput',
    returnType: 'AttemptListResult',
    errorCodes: ['VALIDATION'],
    example: 'vf list-attempts --project demo --json',
  },
  {
    name: 'analyze-impact',
    category: 'Q',
    group: '尝试与返工',
    summary: '分析变更请求对阶段与产物的影响（只读）',
    effects: ['read'],
    context: ['--repo', '--project'],
    legacyEntries: ['impact'],
    params: ['--repo <project>', '--project <id>', '--at <Vn|sha>', '--request-file <file>', '[--json]'],
    paramRenames: [{ oldFlag: '--request', newFlag: '--request-file', targetField: 'request' }],
    inputType: 'AnalyzeImpactInput',
    returnType: 'ImpactReport',
    errorCodes: ['VALIDATION'],
    example: 'vf analyze-impact --repo ./demo --project demo --at V2 --request-file req.json --json',
  },
  {
    name: 'start-change',
    category: 'W',
    group: '尝试与返工',
    summary: '在工作区内创建变更记录并开始返工流程',
    effects: ['write-repository'],
    context: ['--repo', '--project'],
    legacyEntries: ['change begin'],
    params: [
      '--repo <ws>',
      '--project <id>',
      '--attempt <id>',
      '--change <id>',
      '--task <id>',
      '--plan-file <file>',
      '[--source-release <id>]',
      '[--json]',
    ],
    inputType: 'StartChangeInput',
    returnType: 'ChangeRecordResult',
    errorCodes: ['VALIDATION'],
    example: 'vf start-change --repo ./ws --project demo --attempt a1 --change c1 --task t1 --plan-file plan.json --json',
  },
  {
    name: 'get-next-rework-stage',
    category: 'Q',
    group: '尝试与返工',
    summary: '查询变更流程中下一个待返工阶段',
    effects: ['read'],
    context: ['--repo'],
    legacyEntries: ['rework next'],
    params: ['--repo <ws>', '--change <id>', '[--json]'],
    inputType: 'ReworkNextInput',
    returnType: 'ReworkNextResult',
    errorCodes: ['VALIDATION'],
    example: 'vf get-next-rework-stage --repo ./ws --change c1 --json',
  },
  {
    name: 'record-reverification',
    category: 'W',
    group: '尝试与返工',
    summary: '写入返工阶段的复核记录（会写仓库文件）',
    effects: ['write-repository'],
    context: ['--repo', '--project'],
    legacyEntries: ['rework reverify'],
    params: ['--repo <ws>', '--project <id>', '--change <id>', '--stage <stage>', '--evidence <text>', '[--json]'],
    inputType: 'ReverificationInput',
    returnType: 'ReverificationResult',
    errorCodes: ['VALIDATION'],
    warning: '旧名 rework reverify 虽似查询，但会向仓库写入返工复核记录（write-repository）。',
    example: 'vf record-reverification --repo ./ws --project demo --change c1 --stage script --evidence "ok" --json',
  },

  // 查询与关系图
  {
    name: 'list-releases',
    category: 'Q',
    group: '查询与关系图',
    summary: '列出项目的发布版本集合',
    effects: ['read'],
    context: ['--repo', '--project'],
    legacyEntries: ['releases'],
    params: ['--repo <project>', '[--project <id>]', '[--json]'],
    inputType: 'ListReleasesInput',
    returnType: 'ReleaseListResult',
    errorCodes: ['VALIDATION'],
    example: 'vf list-releases --repo ./demo --project demo --json',
  },
  {
    name: 'get-release-graph',
    category: 'Q',
    group: '查询与关系图',
    summary: '获取发布关系图（JSON 含节点/snapshotSha/诊断/当前视图/generation，或 Mermaid）',
    effects: ['read'],
    context: ['--repo', '--project'],
    legacyEntries: ['releases --mermaid'],
    params: ['--repo <project>', '--project <id>', '[--format mermaid|json]', '[--json]'],
    inputType: 'ReleaseGraphInput',
    returnType: 'ReleaseGraphResult | MermaidText',
    errorCodes: ['VALIDATION'],
    example: 'vf get-release-graph --repo ./demo --project demo --json',
  },
  {
    name: 'list-snapshots',
    category: 'Q',
    group: '查询与关系图',
    summary: '列出仓库或项目的快照历史',
    effects: ['read'],
    context: ['--repo'],
    legacyEntries: ['snapshots'],
    params: ['--repo <project>', '[--project <id>]', '[--json]'],
    inputType: 'ListSnapshotsInput',
    returnType: 'SnapshotListResult',
    errorCodes: ['VALIDATION'],
    example: 'vf list-snapshots --repo ./demo --project demo --json',
  },
  {
    name: 'list-assets',
    category: 'Q',
    group: '查询与关系图',
    summary: '按快照 SHA 或发布引用列出素材，可选统计覆盖率',
    effects: ['read'],
    context: ['--repo'],
    legacyEntries: ['assets'],
    params: [
      '--repo <project>',
      '--at <snapshotSha|V1>',
      '[--stage <stage>]',
      '[--relation produced|imported|used|derived]',
      '[--coverage]',
      '[--json]',
    ],
    inputType: 'ListAssetsInput',
    returnType: 'AssetListResult | CoverageReport',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf list-assets --repo ./demo --at <snapshotSha> --json',
  },
  {
    name: 'diff',
    category: 'Q',
    group: '查询与关系图',
    summary: '比较两个快照或与指定父提交的差异',
    effects: ['read'],
    context: ['--repo'],
    legacyEntries: ['diff', 'diff --at … --parent'],
    params: ['--repo <project>', '[--project <id>]', '(--from <Vn|sha> --to <Vn|sha> | --at <ref> --parent <n>)', '[--json]'],
    inputType: 'DiffInput',
    returnType: 'DiffResult',
    errorCodes: ['VALIDATION'],
    example: 'vf diff --repo ./demo --project demo --from V1 --to V2 --json',
  },
  {
    name: 'trace-asset',
    category: 'Q',
    group: '查询与关系图',
    summary: '按路径追踪单个素材的血缘来源',
    effects: ['read'],
    context: ['--repo'],
    legacyEntries: ['trace --path'],
    params: ['--repo <project>', '--at <snapshotSha|V1>', '--path <rel>', '[--json]'],
    inputType: 'TraceAssetInput',
    returnType: 'TraceAssetResult',
    errorCodes: ['VALIDATION'],
    example: 'vf trace-asset --repo ./demo --at V2 --path assets/shot1.mp4 --json',
  },
  {
    name: 'trace-scene',
    category: 'Q',
    group: '查询与关系图',
    summary: '按逻辑镜头 ID 追踪场景历史',
    effects: ['read'],
    context: ['--repo', '--project'],
    legacyEntries: ['trace --scene … --history'],
    params: ['--repo <project>', '--project <id>', '--scene <logicalId>', '[--history]', '[--json]'],
    inputType: 'TraceSceneInput',
    returnType: 'TraceSceneResult',
    errorCodes: ['VALIDATION'],
    example: 'vf trace-scene --repo ./demo --project demo --scene s1 --history --json',
  },
  {
    name: 'trace-source',
    category: 'Q',
    group: '查询与关系图',
    summary: '按来源查询单层或多层溯源（返回可判别结果类型，保留 hits/levels）',
    effects: ['read'],
    context: ['--repo'],
    legacyEntries: ['trace --source'],
    params: [
      '--repo <project>',
      '--source <query>',
      '[--project <id>]',
      '[--at <ref>]',
      '[--direction backward|forward|both]',
      '[--depth <n>]',
      '[--json]',
    ],
    inputType: 'TraceSourceInput',
    returnType: 'TraceSourceSingleResult | TraceSourceMultiLevelResult',
    errorCodes: ['VALIDATION'],
    hiddenLegacy: true,
    example: 'vf trace-source --repo ./demo --source shot1 --json',
  },

  // 工作区、索引与恢复
  {
    name: 'rebuild-index',
    category: 'W',
    group: '工作区、索引与恢复',
    summary: '重建可再生的派生索引（JSON/SQLite）',
    effects: ['write-derived'],
    context: ['--repo', '--project'],
    legacyEntries: ['index rebuild'],
    params: ['--repo <project>', '--project <id>', '[--json]'],
    inputType: 'RebuildIndexInput',
    returnType: 'IndexRebuildResult',
    errorCodes: ['VALIDATION'],
    example: 'vf rebuild-index --repo ./demo --project demo --json',
  },
  {
    name: 'drop-index',
    category: 'W',
    group: '工作区、索引与恢复',
    summary: '删除可再生的派生索引',
    effects: ['write-derived'],
    context: ['--project'],
    legacyEntries: ['index drop'],
    params: ['--project <id>', '[--json]'],
    inputType: 'ProjectInput',
    returnType: 'IndexDropResult',
    errorCodes: ['VALIDATION'],
    example: 'vf drop-index --project demo --json',
  },
  {
    name: 'switch-workspace',
    category: 'W',
    group: '工作区、索引与恢复',
    summary: '切换当前活动工作区到指定快照或尝试',
    effects: ['write-workspace', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['switch'],
    params: ['--repo <project>', '--project <id>', '--at <ref> | --target <attempt>', '[--expected-generation <n>]', '[--json]'],
    inputType: 'SwitchWorkspaceInput',
    returnType: 'SwitchWorkspaceResult',
    errorCodes: ['VALIDATION', 'CONFLICT'],
    example: 'vf switch-workspace --repo ./demo --project demo --at <sha> --json',
  },
  {
    name: 'restore-project',
    category: 'W',
    group: '工作区、索引与恢复',
    summary: '按项目与引用将历史内容恢复到目标目录并检查 checkpoint 路径',
    effects: ['write-external'],
    context: ['--repo', '--project'],
    legacyEntries: ['restore'],
    params: ['--repo <project>', '--project <id>', '--at <Vn|sha>', '--dest <dir>', '[--json]'],
    inputType: 'RestoreProjectInput',
    returnType: 'RestoreResult',
    errorCodes: ['VALIDATION'],
    warning: '会向 --dest 目标目录写入文件（write-external）；即使验证失败，目标目录也可能已存在部分文件。',
    example: 'vf restore-project --repo ./demo --project demo --at V2 --dest /tmp/restore-v2 --json',
  },
  {
    name: 'restore-snapshot',
    category: 'W',
    group: '工作区、索引与恢复',
    summary: '按快照 SHA 克隆、检出到目标目录并验证 LFS 文件',
    effects: ['write-external'],
    context: ['--repo'],
    legacyEntries: ['restore-check'],
    params: ['--repo <project>', '--at <sha>', '--dest <dir>', '[--json]'],
    inputType: 'RestoreSnapshotInput',
    returnType: 'RestoreResult',
    errorCodes: ['VALIDATION'],
    warning: '旧名 restore-check 虽似只读检查，但会向 --dest 目标目录写入克隆与检出文件（write-external）；即使验证失败也可能留有文件。',
    example: 'vf restore-snapshot --repo ./demo --at <sha> --dest /tmp/check-v2 --json',
  },
  {
    name: 'recover-operation',
    category: 'W',
    group: '工作区、索引与恢复',
    summary: '恢复未完成的操作日志记录',
    effects: ['write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['recover'],
    params: ['--repo <project>', '--project <id>', '[--json]'],
    inputType: 'RecoverInput',
    returnType: 'RecoverResult',
    errorCodes: ['VALIDATION'],
    example: 'vf recover-operation --repo ./demo --project demo --json',
  },

  // 混剪、协作与发布流程
  {
    name: 'plan-remix',
    category: 'Q',
    group: '混剪、协作与发布流程',
    summary: '计算混剪计划、成本与阻塞项（只读，不加锁不保存）',
    effects: ['read'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix plan'],
    params: ['--repo <project>', '--project <id>', '--file <intent.json>', '[--json]'],
    inputType: 'PlanRemixInput',
    returnType: 'RemixPlan',
    errorCodes: ['VALIDATION'],
    example: 'vf plan-remix --repo ./demo --project demo --file intent.json --json',
  },
  {
    name: 'get-remix-status',
    category: 'Q',
    group: '混剪、协作与发布流程',
    summary: '查询混剪任务当前状态',
    effects: ['read'],
    context: ['--project'],
    legacyEntries: ['remix status'],
    params: ['--project <id>', '--task <id>', '[--json]'],
    inputType: 'RemixStatusInput',
    returnType: 'RemixTaskStatus',
    errorCodes: ['VALIDATION'],
    example: 'vf get-remix-status --project demo --task t1 --json',
  },
  {
    name: 'confirm-remix',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '确认混剪计划并写入审批/锁状态',
    effects: ['write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix confirm'],
    params: [
      '--repo <project>',
      '--project <id>',
      '--plan-file <file>',
      '--issue <ref>',
      '--approver <name>',
      '[--task <id>]',
      '[--candidate <id>]',
      '[--credential-file <file>]',
      '[--approval-comment <id>]',
      '[--supersedes <digest>]',
      '[--json]',
    ],
    inputType: 'ConfirmRemixInput',
    returnType: 'ConfirmRemixResult',
    approval: '需要 issueRef 与 approver；managed 模式需凭证',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf confirm-remix --repo ./demo --project demo --plan-file plan.json --issue ISSUE-1 --approver reviewer --json',
  },
  {
    name: 'apply-remix',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '执行已确认的混剪计划并写入工程',
    effects: ['write-repository', 'write-workspace', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix apply'],
    params: [
      '--repo <project>',
      '--project <id>',
      '--plan-file <file>',
      '--request-id <id>',
      '[--attempt <id>]',
      '[--change <id>]',
      '[--lock-token <token>]',
      '[--json]',
    ],
    paramRenames: [{ oldFlag: '--request', newFlag: '--request-id', targetField: 'request' }],
    inputType: 'ApplyRemixInput',
    returnType: 'ApplyRemixResult',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf apply-remix --repo ./demo --project demo --plan-file plan.json --request-id req-1 --json',
  },
  {
    name: 'reopen-remix',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '重新打开混剪变更记录',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix reopen'],
    params: ['--repo <project>', '--project <id>', '--change <id>', '--reason <text>', '[--json]'],
    inputType: 'ReopenRemixInput',
    returnType: 'ReopenRemixResult',
    errorCodes: ['VALIDATION'],
    example: 'vf reopen-remix --repo ./demo --project demo --change c1 --reason "revise" --json',
  },
  {
    name: 'record-remix-result',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '记录混剪执行结果',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix result'],
    params: ['--repo <project>', '--project <id>', '--file <result.json>', '[--mix-path <rel>]', '[--json]'],
    inputType: 'RecordRemixResultInput',
    returnType: 'RemixResultRecord',
    errorCodes: ['VALIDATION'],
    example: 'vf record-remix-result --repo ./demo --project demo --file result.json --json',
  },
  {
    name: 'record-external-operation',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '记录外部操作日志（op）',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['remix op'],
    params: ['--project <id>', '--task <id>', '--op <id>', '--phase <phase>', '[--json]'],
    inputType: 'RecordExternalOpInput',
    returnType: 'ExternalOpResult',
    errorCodes: ['VALIDATION'],
    example: 'vf record-external-operation --project demo --task t1 --op op1 --phase start --json',
  },
  {
    name: 'init-task',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '初始化混剪任务状态',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['remix task-init'],
    params: ['--project <id>', '--task <id>', '[--issue <ref>]', '[--json]'],
    inputType: 'InitTaskInput',
    returnType: 'RemixTaskStatus',
    errorCodes: ['VALIDATION'],
    example: 'vf init-task --project demo --task t1 --json',
  },
  {
    name: 'hand-off-task',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '将任务所有权从一方交接给另一方',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['remix handoff'],
    params: ['--project <id>', '--task <id>', '--from-owner <owner>', '--to-owner <owner>', '[--json]'],
    paramRenames: [
      { oldFlag: '--from', newFlag: '--from-owner', targetField: 'from' },
      { oldFlag: '--to', newFlag: '--to-owner', targetField: 'to' },
    ],
    inputType: 'HandOffTaskInput',
    returnType: 'RemixTaskStatus',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf hand-off-task --project demo --task t1 --from-owner planner --to-owner coder --json',
  },
  {
    name: 'accept-task',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '接收并确认任务',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['remix accept'],
    params: ['--project <id>', '--task <id>', '--approver <name>', '[--json]'],
    inputType: 'AcceptTaskInput',
    returnType: 'RemixTaskStatus',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf accept-task --project demo --task t1 --approver auditor --json',
  },
  {
    name: 'create-candidate',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '创建候选发布记录',
    effects: ['write-repository'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix candidate-create'],
    params: ['--repo <project>', '--project <id>', '--candidate <id>', '--at <sha>', '[--json]'],
    inputType: 'CreateCandidateInput',
    returnType: 'CandidateRecord',
    errorCodes: ['VALIDATION'],
    example: 'vf create-candidate --repo ./demo --project demo --candidate cand-1 --at <sha> --json',
  },
  {
    name: 'invalidate-candidate',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '保留历史但使候选发布失效',
    effects: ['write-repository'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix candidate-invalidate'],
    params: ['--repo <project>', '--project <id>', '--candidate <id>', '--reason <text>', '[--json]'],
    inputType: 'InvalidateCandidateInput',
    returnType: 'CandidateRecord',
    errorCodes: ['VALIDATION'],
    example: 'vf invalidate-candidate --repo ./demo --project demo --candidate cand-1 --reason "superseded" --json',
  },
  {
    name: 'allocate-approval-code',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '分配一次性审批短码',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['remix code-alloc'],
    params: ['--project <id>', '--issue <ref>', '--prefix <prefix>', '[--plan-file <file>]', '[--task <id>]', '[--json]'],
    inputType: 'AllocateApprovalCodeInput',
    returnType: 'ApprovalCodeResult',
    errorCodes: ['VALIDATION'],
    example: 'vf allocate-approval-code --project demo --issue ISSUE-1 --prefix RMX --json',
  },
  {
    name: 'consume-checkpoint-approval',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '校验并消费检查点审批（direct 写审批账本；managed 消费凭证）',
    effects: ['write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix checkpoint-verify'],
    params: [
      '--repo <project>',
      '--project <id>',
      '--issue <ref>',
      '--task <id>',
      '--at <sha>',
      '[--comment-id <id>]',
      '[--credential-file <file>]',
      '[--json]',
    ],
    paramRenames: [{ oldFlag: '--request', newFlag: '--comment-id', targetField: 'commentId' }],
    inputType: 'ConsumeCheckpointApprovalInput',
    returnType: 'CheckpointApprovalResult',
    approval: 'direct 模式写入审批账本；managed 模式消费一次性凭证',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    warning: '旧名 remix checkpoint-verify 不是只读查询：direct 模式会写入审批账本，managed 模式会消费一次性凭证（write-project-state）。',
    example: 'vf consume-checkpoint-approval --repo ./demo --project demo --task t1 --at <sha> --comment-id c1 --json',
  },
  {
    name: 'take-over-lock',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '接管混剪任务写锁',
    effects: ['write-project-state'],
    context: ['--project'],
    legacyEntries: ['remix lock-takeover'],
    params: ['--project <id>', '--task <id>', '--reason <text>', '[--json]'],
    inputType: 'TakeOverLockInput',
    returnType: 'LockResult',
    errorCodes: ['VALIDATION', 'CONFLICT'],
    example: 'vf take-over-lock --project demo --task t1 --reason "stale lock" --json',
  },
  {
    name: 'import-remix-evidence',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '导入混剪外部证据并提交',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['remix evidence-import'],
    params: ['--repo <project>', '--project <id>', '--file <evidence.json>', '[--json]'],
    inputType: 'ImportEvidenceInput',
    returnType: 'ImportEvidenceResult',
    errorCodes: ['VALIDATION'],
    hiddenLegacy: true,
    example: 'vf import-remix-evidence --repo ./demo --project demo --file evidence.json --json',
  },
  {
    name: 'prepare-pipeline',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '准备发布流水线所需候选状态',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['pipeline prepare'],
    params: ['--repo <project>', '--project <id>', '--file <spec.json>', '[--json]'],
    inputType: 'PreparePipelineInput',
    returnType: 'PreparePipelineResult',
    errorCodes: ['VALIDATION'],
    example: 'vf prepare-pipeline --repo ./demo --project demo --file spec.json --json',
  },
  {
    name: 'publish-candidate',
    category: 'W',
    group: '混剪、协作与发布流程',
    summary: '将已获批候选发布为正式版本',
    effects: ['write-repository', 'write-project-state'],
    context: ['--repo', '--project'],
    legacyEntries: ['pipeline release'],
    params: ['--repo <project>', '--project <id>', '--candidate <id>', '[--authorization <file>]', '[--json]'],
    inputType: 'PublishCandidateInput',
    returnType: 'PublishCandidateResult',
    approval: '需候选、审批与发布检查点通过',
    errorCodes: ['VALIDATION', 'BLOCKED'],
    example: 'vf publish-candidate --repo ./demo --project demo --candidate cand-1 --json',
  },

  // 本地服务
  {
    name: 'serve',
    category: 'S',
    group: '本地服务',
    summary: '启动持续运行的本地 Web 服务（只读监听，不授权改写工程）',
    effects: ['read', 'listen-local', 'long-running'],
    context: ['--repo', '--project'],
    legacyEntries: ['serve'],
    params: ['--repo <project>', '--project <id>', '[--port <n>]'],
    inputType: 'ServeInput',
    returnType: 'ServeStartupJson',
    errorCodes: ['VALIDATION'],
    example: 'vf serve --repo ./demo --project demo',
  },
];

const BY_NAME = new Map<string, CommandDefinition>();
for (const def of COMMAND_REGISTRY) {
  if (BY_NAME.has(def.name)) {
    throw new Error(`Duplicate command definition: ${def.name}`);
  }
  BY_NAME.set(def.name, def);
}

export function getCommandDefinition(name: string): CommandDefinition | undefined {
  return BY_NAME.get(name);
}

export function findCommandByLegacy(command: string, subcommand?: string): CommandDefinition | undefined {
  const pair = subcommand ? `${command} ${subcommand}` : '';
  if (pair) {
    for (const def of COMMAND_REGISTRY) {
      if (def.legacyEntries.includes(pair)) return def;
    }
  }
  for (const def of COMMAND_REGISTRY) {
    if (def.legacyEntries.includes(command)) return def;
  }
  return undefined;
}

export function isValidControlledName(name: string): { ok: boolean; reason?: string } {
  if (BARE_VERBS.has(name)) {
    return { ok: true };
  }
  const verb = [...CONTROLLED_VERBS]
    .sort((a, b) => b.length - a.length)
    .find((v) => name.startsWith(`${v}-`));
  if (!verb) {
    return { ok: false, reason: `Command "${name}" does not start with an allowed controlled verb.` };
  }
  const object = name.slice(verb.length + 1);
  if (!object || !/^[a-z0-9-]+$/.test(object)) {
    return { ok: false, reason: `Command "${name}" must have a lowercase hyphenated object after "${verb}-".` };
  }
  if (verb === 'list' && !object.endsWith('s')) {
    return { ok: false, reason: `Command "${name}" with verb "list-" must use a plural object.` };
  }
  return { ok: true };
}

export function renderRegistryHelp(version: string): string {
  const groups = new Map<CommandGroup, CommandDefinition[]>();
  for (const def of COMMAND_REGISTRY) {
    const list = groups.get(def.group) ?? [];
    list.push(def);
    groups.set(def.group, list);
  }
  const lines: string[] = [
    `vf ${version} — VideoFlow (v0.5.7 flat command language)`,
    '',
    'Usage:',
    '  vf <verb[-object]> [named flags] [--json]',
    '  vf <command> --help',
    '  vf --help',
    '  vf --version',
    '',
  ];
  for (const [group, defs] of groups) {
    lines.push(`${group}:`);
    for (const def of defs) {
      const pad = ' '.repeat(Math.max(2, 30 - def.name.length));
      lines.push(`  ${def.name}${pad}[${def.category}] ${def.summary}`);
    }
    lines.push('');
  }
  lines.push('Legacy v0.5.6 commands remain supported and normalize to the canonical commands above.');
  lines.push('Use `vf <legacy-command> --help` to see its replacement and side effects.');
  return lines.join('\n') + '\n';
}

export function renderCommandHelp(def: CommandDefinition, queriedLegacy?: string): string {
  const lines: string[] = [
    `vf ${def.name}  [${def.category}]`,
    '',
    `Summary: ${def.summary}`,
    `Effects: ${def.effects.join(', ')}`,
    `Context: ${def.context.length > 0 ? def.context.join(', ') : 'none'}`,
    `Params:  ${def.params.join(' ')}`,
    `Input:   ${def.inputType}`,
    `Return:  ${def.returnType}`,
    `Errors:  ${def.errorCodes.join(', ')}`,
  ];
  if (def.approval) {
    lines.push(`Approval: ${def.approval}`);
  }
  if (def.legacyEntries.length > 0) {
    lines.push(`Legacy:  ${def.legacyEntries.join(', ')}`);
  }
  if (def.warning) {
    lines.push('');
    lines.push(`WARNING: ${def.warning}`);
  }
  if (queriedLegacy && queriedLegacy !== def.name) {
    lines.push('');
    lines.push(`Note: "${queriedLegacy}" is a legacy v0.5.6 alias. Use "vf ${def.name}" instead.`);
  }
  lines.push('');
  lines.push(`Example:`);
  lines.push(`  ${def.example}`);
  return lines.join('\n') + '\n';
}

export interface NormalizedInvocation {
  command: string;
  subcommand?: string;
  canonicalDef?: CommandDefinition;
  isLegacyAlias: boolean;
}

const CANONICAL_TO_LEGACY_DISPATCH: Record<string, { command: string; subcommand?: string }> = {
  'check-environment': { command: 'preflight' },
  'check-contract': { command: 'contract', subcommand: 'check' },
  'init-project': { command: 'project', subcommand: 'init' },
  'start-receipt': { command: 'receipt', subcommand: 'begin' },
  'finish-receipt': { command: 'receipt', subcommand: 'end' },
  'archive-stage': { command: 'archive' },
  'get-archive-status': { command: 'status' },
  'create-release': { command: 'release', subcommand: 'create' },
  'verify-release': { command: 'release', subcommand: 'verify' },
  'start-attempt': { command: 'attempt', subcommand: 'start' },
  'get-attempt-status': { command: 'attempt', subcommand: 'status' },
  'pause-attempt': { command: 'attempt', subcommand: 'pause' },
  'abandon-attempt': { command: 'attempt', subcommand: 'abandon' },
  'list-attempts': { command: 'attempts' },
  'analyze-impact': { command: 'impact' },
  'start-change': { command: 'change', subcommand: 'begin' },
  'get-next-rework-stage': { command: 'rework', subcommand: 'next' },
  'record-reverification': { command: 'rework', subcommand: 'reverify' },
  'list-releases': { command: 'releases' },
  'list-snapshots': { command: 'snapshots' },
  'list-assets': { command: 'assets' },
  'diff': { command: 'diff' },
  'trace-asset': { command: 'trace' },
  'trace-scene': { command: 'trace' },
  'trace-source': { command: 'trace' },
  'rebuild-index': { command: 'index', subcommand: 'rebuild' },
  'drop-index': { command: 'index', subcommand: 'drop' },
  'switch-workspace': { command: 'switch' },
  'restore-project': { command: 'restore' },
  'restore-snapshot': { command: 'restore-check' },
  'recover-operation': { command: 'recover' },
  'plan-remix': { command: 'remix', subcommand: 'plan' },
  'get-remix-status': { command: 'remix', subcommand: 'status' },
  'confirm-remix': { command: 'remix', subcommand: 'confirm' },
  'apply-remix': { command: 'remix', subcommand: 'apply' },
  'reopen-remix': { command: 'remix', subcommand: 'reopen' },
  'record-remix-result': { command: 'remix', subcommand: 'result' },
  'record-external-operation': { command: 'remix', subcommand: 'op' },
  'init-task': { command: 'remix', subcommand: 'task-init' },
  'hand-off-task': { command: 'remix', subcommand: 'handoff' },
  'accept-task': { command: 'remix', subcommand: 'accept' },
  'create-candidate': { command: 'remix', subcommand: 'candidate-create' },
  'invalidate-candidate': { command: 'remix', subcommand: 'candidate-invalidate' },
  'allocate-approval-code': { command: 'remix', subcommand: 'code-alloc' },
  'consume-checkpoint-approval': { command: 'remix', subcommand: 'checkpoint-verify' },
  'take-over-lock': { command: 'remix', subcommand: 'lock-takeover' },
  'import-remix-evidence': { command: 'remix', subcommand: 'evidence-import' },
  'prepare-pipeline': { command: 'pipeline', subcommand: 'prepare' },
  'publish-candidate': { command: 'pipeline', subcommand: 'release' },
  'serve': { command: 'serve' },
};

export function resolveInvocation(
  command: string | undefined,
  subcommand: string | undefined,
): NormalizedInvocation {
  if (!command) {
    return { command: '' , isLegacyAlias: false };
  }
  const canonical = getCommandDefinition(command);
  if (canonical) {
    const mapped = CANONICAL_TO_LEGACY_DISPATCH[canonical.name];
    if (mapped) {
      return {
        command: mapped.command,
        subcommand: mapped.subcommand,
        canonicalDef: canonical,
        isLegacyAlias: false,
      };
    }
    return { command: canonical.name, subcommand, canonicalDef: canonical, isLegacyAlias: false };
  }
  const legacy = findCommandByLegacy(command, subcommand);
  return {
    command,
    subcommand,
    canonicalDef: legacy,
    isLegacyAlias: legacy !== undefined,
  };
}

export function applyFlagRenames(
  flags: Record<string, unknown>,
  def: CommandDefinition | undefined,
): void {
  if (!def?.paramRenames) return;
  for (const rename of def.paramRenames) {
    const newKey = flagToField(rename.newFlag);
    const oldVal = flags[rename.targetField] as string | undefined;
    const newVal = flags[newKey] as string | undefined;
    if (oldVal !== undefined && newVal !== undefined && oldVal !== newVal) {
      throw new VideoFlowError(
        `Conflicting flags: ${rename.oldFlag} ("${oldVal}") and ${rename.newFlag} ("${newVal}") differ.`,
        EXIT_CODE.VALIDATION,
        'VALIDATION',
      );
    }
    if (newVal !== undefined && oldVal === undefined) {
      flags[rename.targetField] = newVal;
    }
  }
}

function flagToField(flag: string): string {
  return flag.replace(/^--/, '').replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}
