export type ProvenanceConfidence = 'verified' | 'inferred' | 'unknown';

export interface ProvenanceRef {
  sourceReleaseId?: string;
  sourceSha?: string;
  sourcePath?: string;
  confidence: ProvenanceConfidence;
  basis: string;
}

export interface EvidenceRecord {
  format: 1;
  kind: 'videoflow.evidence';
  action: 'import' | 'cut' | 'track' | 'generate';
  source: {
    sha: string;
    path: string;
    releaseId?: string;
    entry?: Record<string, unknown>;
    contentId?: string;
  };
  use: {
    path: string;
    pointer?: string;
    cutId?: string | null;
    assetId?: string | null;
    trackId?: string | null;
    sceneId?: string | null;
    role?: 'visual' | 'narration' | 'music';
  };
  requestItem?: string;
  run?: {
    receiptPath?: string;
    opId?: string;
  };
}
