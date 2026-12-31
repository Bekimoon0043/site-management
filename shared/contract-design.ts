// Contract for the Design section (migrations 20261228000010_external_access.sql, 20261228000011_design.sql).
// Copy next to contract.ts in each app (npm run sync:contract).
//
// Files are attachments: a revision's file on entity_type 'design_revision' (entity_id = revision id), a comment's
// attachment on 'design_comment'. Who may do what is decided per folder by the administrator (design_folder_grants).

import type { AppRole, SyncTable } from './contract';

export interface Op { op_id?: string }

/** Tables synced to the phone for the Design screen (no money). Files ride on attachments. */
export const SYNC_TABLES_DESIGN: SyncTable[] = [
  { name: 'design_folders', pk: ['id'] },
  { name: 'design_documents', pk: ['id'] },
  { name: 'design_revisions', pk: ['id'] },
  { name: 'design_reviews', pk: ['id'] },
  { name: 'design_review_steps', pk: ['id'] },
  { name: 'design_comments', pk: ['id'] },
];

export type DesignDiscipline = 'architectural' | 'structural' | 'mep' | 'civil' | 'landscape' | 'interior' | 'other';
export const DESIGN_DISCIPLINES: DesignDiscipline[] = ['architectural', 'structural', 'mep', 'civil', 'landscape', 'interior', 'other'];
export const DISCIPLINE_LABELS: Record<DesignDiscipline, string> = {
  architectural: 'Architectural', structural: 'Structural', mep: 'MEP', civil: 'Civil', landscape: 'Landscape', interior: 'Interior', other: 'Other',
};

export type DesignDocType = 'drawing' | 'specification' | 'calculation' | 'report' | 'model' | 'boq' | 'other';
export const DESIGN_DOC_TYPES: DesignDocType[] = ['drawing', 'specification', 'calculation', 'report', 'model', 'boq', 'other'];
export const DOC_TYPE_LABELS: Record<DesignDocType, string> = {
  drawing: 'Drawing', specification: 'Specification', calculation: 'Calculation', report: 'Report', model: 'Model (BIM / CAD)', boq: 'BoQ', other: 'Other',
};

/** Access levels on a folder. They are capabilities: authors (upload) do not review, reviewers do not upload. */
export type DesignLevel = 'none' | 'view' | 'comment' | 'upload' | 'review' | 'approve' | 'manage';
export const DESIGN_LEVELS: DesignLevel[] = ['none', 'view', 'comment', 'upload', 'review', 'approve', 'manage'];
export const LEVEL_LABELS: Record<DesignLevel, string> = {
  none: 'No access', view: 'View', comment: 'Comment', upload: 'Upload (author)', review: 'Review', approve: 'Approve', manage: 'Manage',
};
export const LEVEL_HELP: Record<DesignLevel, string> = {
  none: 'Does not see the folder',
  view: 'Reads shared and published revisions, files and comments',
  comment: 'View + adds comments and replies',
  upload: 'Author team: registers documents, uploads revisions, sees work in progress, submits for review, sends transmittals',
  review: 'Comment + reviewer on "for review" rounds; closes comments',
  approve: 'Review + reviewer on "for approval / for construction" rounds; publishes',
  manage: 'Everything on the folder: sub-folders, archive, delete',
};
const RANK: Record<DesignLevel, number> = { none: 0, view: 1, comment: 2, upload: 3, review: 4, approve: 5, manage: 6 };
export type DesignCapability = 'view' | 'comment' | 'upload' | 'review' | 'approve' | 'manage';
/** Same rule as app.design_can() (UI gating only — the database re-checks). */
export function designCan(level: DesignLevel | null | undefined, what: DesignCapability): boolean {
  const l = level ?? 'none';
  switch (what) {
    case 'view': return RANK[l] >= 1;
    case 'comment': return RANK[l] >= 2;
    case 'upload': return l === 'upload' || l === 'manage';
    case 'review': return l === 'review' || l === 'approve' || l === 'manage';
    case 'approve': return l === 'approve' || l === 'manage';
    case 'manage': return l === 'manage';
  }
}

/** ISO 19650 container states. */
export type DesignState = 'wip' | 'shared' | 'published' | 'archived';
export const STATE_LABELS: Record<DesignState, string> = { wip: 'Work in progress', shared: 'Shared', published: 'Published', archived: 'Archived' };

/** ISO 19650 (UK NA) suitability codes. */
export type Suitability = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'A1' | 'A2' | 'A3' | 'B1' | 'CR';
export const SUITABILITIES: Suitability[] = ['S0', 'S1', 'S2', 'S3', 'S4', 'A1', 'A2', 'A3', 'B1', 'CR'];
export const SUITABILITY_LABELS: Record<Suitability, string> = {
  S0: 'S0 · Work in progress', S1: 'S1 · For coordination', S2: 'S2 · For information', S3: 'S3 · For review & comment',
  S4: 'S4 · For stage approval', A1: 'A1 · Approved for construction', A2: 'A2 · Approved (stage 2)', A3: 'A3 · Approved (stage 3)',
  B1: 'B1 · Partially approved (with comments)', CR: 'CR · As constructed record',
};

export type RevisionStatus = 'draft' | 'under_review' | 'approved' | 'approved_with_comments' | 'revise_resubmit' | 'rejected';
export const REVISION_STATUS_LABELS: Record<RevisionStatus, string> = {
  draft: 'Draft', under_review: 'Under review', approved: 'A · Approved', approved_with_comments: 'B · Approved with comments',
  revise_resubmit: 'C · Revise & resubmit', rejected: 'D · Rejected',
};

export type ReviewOutcome = 'A' | 'B' | 'C' | 'D';
export const OUTCOME_LABELS: Record<ReviewOutcome, string> = {
  A: 'A — Approved', B: 'B — Approved with comments', C: 'C — Revise and resubmit', D: 'D — Rejected',
};
export type ReviewPurpose = 'for_review' | 'for_approval' | 'for_construction' | 'for_information';
export const PURPOSE_LABELS: Record<ReviewPurpose, string> = {
  for_review: 'For review & comment', for_approval: 'For approval', for_construction: 'For construction', for_information: 'For information',
};
export type ReviewMode = 'parallel' | 'sequential';
export type ReviewStatus = 'open' | 'completed' | 'cancelled';
export type StepStatus = 'waiting' | 'pending' | 'done' | 'skipped';
export type CommentStatus = 'open' | 'answered' | 'closed';
export type ChangeOrigin = 'client' | 'design_development' | 'site_condition' | 'authority' | 'coordination' | 'error' | 'other';
export const CHANGE_ORIGIN_LABELS: Record<ChangeOrigin, string> = {
  client: 'Client request', design_development: 'Design development', site_condition: 'Site condition', authority: 'Authority requirement',
  coordination: 'Coordination clash', error: 'Design error / omission', other: 'Other',
};
export type ChangeStatus = 'proposed' | 'approved' | 'rejected' | 'implemented' | 'withdrawn';

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------
export interface DesignFolder {
  id: string; project_id: string; parent_id: string | null; name: string; discipline: DesignDiscipline; code: string | null;
  sort_order: number; archived_at: string | null; created_by: string; created_at: string; updated_at: string;
}
/** v_design_folders */
export interface DesignFolderRow extends DesignFolder { my_level: DesignLevel; documents: number }

export interface DesignDocument {
  id: string; project_id: string; folder_id: string; doc_no: string; title: string; discipline: DesignDiscipline; doc_type: DesignDocType;
  originator: string | null; description: string | null; current_revision_id: string | null; drawing_document_id: string | null;
  created_by: string; created_at: string; updated_at: string; deleted_at: string | null;
}
/** v_design_documents */
export interface DesignDocumentRow extends DesignDocument {
  current_rev: string | null; current_state: DesignState | null; current_suitability: Suitability | null; current_status: RevisionStatus | null;
  current_rev_at: string | null; published_drawing_revision_id: string | null; folder_name: string | null; my_level: DesignLevel;
  open_comments: number; last_review_no: string | null; last_review_status: ReviewStatus | null; review_due: string | null;
}

export interface DesignRevision {
  id: string; project_id: string; document_id: string; rev: string; seq: number; state: DesignState; suitability: Suitability;
  status: RevisionStatus; notes: string | null; previous_revision_id: string | null; resubmits_review_id: string | null;
  superseded_at: string | null; published_drawing_revision_id: string | null; published_at: string | null; published_by: string | null;
  created_by: string; created_at: string; updated_at: string;
}

export interface DesignReview {
  id: string; project_id: string; number: string; document_id: string; revision_id: string; purpose: ReviewPurpose; mode: ReviewMode;
  due_date: string | null; message: string | null; status: ReviewStatus; outcome: ReviewOutcome | null; submitted_by: string;
  submitted_at: string; completed_at: string | null; cancelled_reason: string | null;
}
export interface DesignReviewStep {
  id: string; review_id: string; project_id: string; step_no: number; reviewer_id: string; due_date: string | null;
  status: StepStatus; outcome: ReviewOutcome | null; comment: string | null; decided_at: string | null;
}

export interface DesignComment {
  id: string; project_id: string; document_id: string; revision_id: string; parent_id: string | null; review_id: string | null;
  body: string; page: number | null; x: number | null; y: number | null; status: CommentStatus; mentions: string[];
  created_by: string; created_at: string; updated_at: string; edited_at: string | null; deleted_at: string | null;
  closed_by: string | null; closed_at: string | null;
}

export interface DesignTransmittal {
  id: string; project_id: string; number: string; subject: string; purpose: ReviewPurpose; message: string | null;
  recipient_company: string | null; sent_by: string; sent_at: string;
}
export interface DesignTransmittalRecipient { transmittal_id: string; user_id: string; project_id: string; acknowledged_at: string | null }
export interface DesignTransmittalItem { transmittal_id: string; revision_id: string; project_id: string }

export interface DesignChange {
  id: string; project_id: string; number: string; title: string; reason: string | null; description: string | null; origin: ChangeOrigin;
  cost_impact: boolean; time_impact: boolean; cost_note: string | null; time_days: number | null; status: ChangeStatus;
  raised_by: string; decided_by: string | null; decided_at: string | null; decision_note: string | null; created_at: string;
}

export interface DesignActivity {
  id: string; project_id: string; document_id: string | null; revision_id: string | null; action: string; detail: string | null;
  actor: string | null; created_at: string;
}

export interface DesignFolderGrant {
  id: string; project_id: string; folder_id: string; role: AppRole | null; user_id: string | null; level: DesignLevel;
  granted_by: string; created_at: string; updated_at: string;
}
export interface DesignAccessLog {
  id: string; project_id: string; actor: string; action: 'folder_grant' | 'module'; folder_id: string | null; target_role: string | null;
  target_user: string | null; module: string | null; old_value: string | null; new_value: string | null; created_at: string;
}
/** design_access_matrix(project) row */
export interface DesignAccessCell { folder_id: string; user_id: string; full_name: string; role: AppRole; level: DesignLevel; source: 'user' | 'role' | 'inherited' }
/** design_people(document) row */
export interface DesignPerson { user_id: string; full_name: string; role: AppRole; level: DesignLevel }

/** Read-only modules the administrator opens to external accounts (user_module_access). */
export type ExternalModule = 'drawings' | 'quality';
export const EXTERNAL_MODULE_LABELS: Record<ExternalModule, string> = { drawings: 'Drawings register (read-only)', quality: 'Quality: inspections, accepted quantities & NCRs (no cost)' };

// ---------------------------------------------------------------------------
// RPC payloads
// ---------------------------------------------------------------------------
export interface EnsureFoldersPayload extends Op { project_id: string }
export interface SaveDesignFolderPayload extends Op {
  id: string; project_id: string; parent_id?: string | null; name: string; discipline?: DesignDiscipline; code?: string | null;
  sort_order?: number; archived?: boolean;
}
export interface SetDesignGrantPayload extends Op {
  project_id: string; folder_id: string; role?: AppRole; user_id?: string; level: DesignLevel | null;
}
export interface SetModuleAccessPayload extends Op { project_id: string; user_id: string; module: ExternalModule; granted: boolean }
export interface SaveDesignDocumentPayload extends Op {
  id: string; project_id: string; folder_id: string; doc_no: string; title: string; doc_type?: DesignDocType; originator?: string | null;
  description?: string | null; revision?: { id: string; rev?: string; notes?: string; suitability?: Suitability };
}
export interface AddDesignRevisionPayload extends Op { id: string; document_id: string; rev?: string; notes?: string; suitability?: Suitability }
export interface SetRevisionStatePayload extends Op { id: string; state: DesignState; suitability?: Suitability }
export interface DeleteDesignDocumentPayload extends Op { id: string }
export interface SubmitDesignReviewPayload extends Op {
  id: string; revision_id: string; purpose: ReviewPurpose; mode: ReviewMode; due_date?: string | null; message?: string | null;
  reviewers: { user_id: string; due_date?: string | null }[];
}
export interface DecideDesignReviewPayload extends Op { review_id: string; outcome: ReviewOutcome; comment?: string | null }
export interface CancelDesignReviewPayload extends Op { review_id: string; reason: string }
export interface SaveDesignCommentPayload extends Op {
  id: string; revision_id?: string; parent_id?: string | null; body: string; page?: number | null; x?: number | null; y?: number | null;
  review_id?: string | null; mentions?: string[];
}
export interface SetCommentStatusPayload extends Op { id: string; status: CommentStatus }
export interface DeleteDesignCommentPayload extends Op { id: string }
export interface SendTransmittalPayload extends Op {
  id: string; project_id: string; subject: string; purpose: ReviewPurpose; message?: string | null; recipient_company?: string | null;
  revision_ids: string[]; recipients: string[];
}
export interface AcknowledgeTransmittalPayload extends Op { id: string }
export interface SaveDesignChangePayload extends Op {
  id: string; project_id: string; title: string; reason?: string | null; description?: string | null; origin?: ChangeOrigin;
  cost_impact?: boolean; time_impact?: boolean; cost_note?: string | null; time_days?: number | null; document_ids?: string[];
}
export interface DecideDesignChangePayload extends Op { id: string; decision: 'approved' | 'rejected' | 'implemented' | 'withdrawn'; note?: string | null }
export interface PublishToDrawingsPayload extends Op { revision_id: string }

export interface RpcMapDesign {
  design_ensure_folders: EnsureFoldersPayload;
  save_design_folder: SaveDesignFolderPayload;
  set_design_grant: SetDesignGrantPayload;
  set_module_access: SetModuleAccessPayload;
  save_design_document: SaveDesignDocumentPayload;      // → { ok, id, revision_id }
  add_design_revision: AddDesignRevisionPayload;        // → { ok, id, rev }
  set_design_revision_state: SetRevisionStatePayload;
  delete_design_document: DeleteDesignDocumentPayload;
  submit_design_review: SubmitDesignReviewPayload;      // → { ok, id, number }
  decide_design_review: DecideDesignReviewPayload;      // → { ok, review_status, outcome }
  cancel_design_review: CancelDesignReviewPayload;
  save_design_comment: SaveDesignCommentPayload;
  set_design_comment_status: SetCommentStatusPayload;
  delete_design_comment: DeleteDesignCommentPayload;
  send_design_transmittal: SendTransmittalPayload;      // → { ok, id, number, items, recipients }
  acknowledge_design_transmittal: AcknowledgeTransmittalPayload;
  save_design_change: SaveDesignChangePayload;          // → { ok, id, number }
  decide_design_change: DecideDesignChangePayload;
  publish_design_to_drawings: PublishToDrawingsPayload; // → { ok, document_id, document_revision_id }
}

/** Design files: what a revision may carry (the server stores any of these; PDFs and images open in the viewer). */
export const DESIGN_FILE_EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'dwg', 'dxf', 'ifc', 'rvt', 'nwd', 'skp', 'xlsx', 'xls', 'docx', 'doc', 'zip'];
export const DESIGN_MAX_FILE_BYTES = 50 * 1024 * 1024;
