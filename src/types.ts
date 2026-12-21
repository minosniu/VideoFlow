export interface OpenMontageConfig {
  dir?: string;
}

export type ApprovalMode = 'issuer' | 'direct';

export interface ApprovalConfig {
  mode?: ApprovalMode;
}

export interface VideoFlowConfig {
  openmontage?: OpenMontageConfig;
  approval?: ApprovalConfig;
}
