import type { EvidenceSort } from './utils/evidenceSorting';
import type { CostResponse } from './types/costs';
import { FEED_PAGE_SIZE, NEWS_FEED_PAGE_SIZE } from './constants';
import type {
  ACTION_ITEM_SORT_OPTIONS,
  ACTION_ITEM_PROPOSAL_STATUSES,
  ActionItemQueueKind,
} from './constants';

const BASE = '/api';

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function parseError(res: Response): Promise<never> {
  const body = await res.json().catch((error) => {
    if (isAborted(error)) throw error;
    return null;
  });
  const detail = body?.detail;
  const message =
    typeof detail === 'string'
      ? detail
      : Array.isArray(detail)
        ? detail
            .map(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (e: any) => `${e.loc?.slice(-1)[0] ?? 'field'}: ${e.msg}`,
            )
            .join('; ')
        : `${res.status} ${res.statusText}`;
  throw new ApiError(message, res.status);
}

function isAborted(error: unknown): boolean {
  const name =
    error && typeof error === 'object' && 'name' in error ? error.name : null;
  return (
    typeof name === 'string' && ['TimeoutError', 'AbortError'].includes(name)
  );
}

export async function request<T>(
  input: string,
  options?: RequestInit,
  timeoutMs?: number,
  allowEmpty = false,
  timeoutMessage = 'The request timed out. Refresh to check whether your change was saved before trying again.',
): Promise<T> {
  try {
    const res = await (timeoutMs === undefined
      ? options === undefined
        ? fetch(input)
        : fetch(input, options)
      : fetch(input, { ...options, signal: AbortSignal.timeout(timeoutMs) }));
    if (!res.ok) await parseError(res);
    if (allowEmpty) {
      const text = await res.text();
      return text ? JSON.parse(text) : (undefined as T);
    }
    return await res.json();
  } catch (error) {
    if (timeoutMs !== undefined && isAborted(error)) {
      throw new Error(timeoutMessage, { cause: error });
    }
    throw error;
  }
}

async function get<T>(
  path: string,
  params?: Record<string, string | string[]>,
  timeoutMs?: number,
  timeoutMessage?: string,
): Promise<T> {
  const url = new URL(path, window.location.origin);
  url.pathname = BASE + path;
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      if (Array.isArray(v)) {
        v.filter(Boolean).forEach((item) => url.searchParams.append(k, item));
      } else if (v) {
        url.searchParams.set(k, v);
      }
    });
  }
  return request<T>(
    url.toString(),
    undefined,
    timeoutMs,
    false,
    timeoutMessage,
  );
}

async function post<T>(
  path: string,
  body: unknown,
  timeoutMs?: number,
  timeoutMessage?: string,
): Promise<T> {
  return request<T>(
    BASE + path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
    false,
    timeoutMessage,
  );
}

async function put<T>(
  path: string,
  body: unknown,
  timeoutMs?: number,
): Promise<T> {
  return request<T>(
    BASE + path,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
}

async function patch<T>(
  path: string,
  body: unknown,
  timeoutMs?: number,
): Promise<T> {
  return request<T>(
    BASE + path,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
}

async function del<T = void>(
  path: string,
  body?: unknown,
  timeoutMs?: number,
): Promise<T> {
  return request<T>(
    BASE + path,
    {
      method: 'DELETE',
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    },
    timeoutMs,
    true,
  );
}

export interface Paginated<T> {
  items: T[];
  total: number;
}

export interface ResourceListParams extends PaginationParams {
  q?: string;
  sort?: string;
}

export interface PaginationParams {
  limit?: number;
  offset?: number;
}

export type ActionItemStatus = 'open' | 'completed';
export type ActionItemSort = (typeof ACTION_ITEM_SORT_OPTIONS)[number]['value'];
export interface ActionItemRow {
  id: number;
  title: string;
  project: string | null;
  tags: string[];
  status: ActionItemStatus;
  completed_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  priority: number | null;
  is_priority?: boolean;
  due_at?: string | null;
}
export interface ActionItem extends ActionItemRow {
  description: string;
}
export interface ActionItemFields {
  is_priority?: boolean;
  title: string;
  description?: string | null;
  project?: string | null;
  tags?: string[] | null;
  status?: ActionItemStatus;
  due_at?: string | null;
}
export interface ActionItemCreate extends Omit<
  ActionItemFields,
  'description' | 'tags'
> {
  description?: string;
  tags?: string[];
  request_id: string;
}
export interface ActionItemPatch extends Partial<ActionItemFields> {
  expected_revision: number;
}
export type ActionItemMove = { expected_revision: number } & (
  | { before_id: number; after_id?: never }
  | { after_id: number; before_id?: never }
);
export interface ActionItemFilters extends PaginationParams {
  q?: string;
  project?: string;
  unassigned?: boolean;
  priority_only?: boolean;
  due_within_hours?: number;
  tags?: string[];
  status?: ActionItemStatus | 'all';
  sort?: ActionItemSort;
}

export interface ActionItemQueueFilters extends ActionItemFilters {
  kind?: ActionItemQueueKind;
}

export interface ActionItemEpic {
  id: number;
  title: string;
  revision: number;
  created_at: string;
  updated_at: string;
  entry_id: number;
  position: number;
  cohort: string;
  open_count: number;
  total_count?: number;
}
export interface ActionItemEpicReference {
  id: number;
  expected_revision: number;
  cohort: string;
}
export interface ActionItemMembership {
  expected_revision: number;
  expected_parent?: ActionItemEpicReference | null;
  destination?: ActionItemEpicReference | null;
}
export interface ActionItemEpicCreate {
  title: string;
  request_id: string;
  item_id?: number;
  membership?: ActionItemMembership;
}
export interface ActionItemQueueEntry {
  kind: 'item';
  item: ActionItemRow;
  entry_id: number;
  parent_epic_id: number | null;
  position: number | null;
  parent?: ActionItemEpic | null;
  root_index?: number;
}
export interface ActionItemTaskEntry extends ActionItemQueueEntry {
  parent: ActionItemEpic | null;
  root_index: number;
}
export interface ActionItemEpicGroup {
  kind: 'epic';
  epic: ActionItemEpic;
  children: ActionItemQueueEntry[];
  matching_count: number;
  total_count: number;
}
export type ActionItemQueueRoot = ActionItemQueueEntry | ActionItemEpicGroup;
export interface ActionItemGroupedPage extends Paginated<ActionItemQueueRoot> {
  matching_count: number;
  root_total?: number;
}
export interface ActionItemTaskPage extends ActionItemGroupedPage {
  items: ActionItemTaskEntry[];
  root_total: number;
}
export type ActionItemEntryReference =
  | { kind: 'item'; id: number; expected_revision: number }
  | { kind: 'epic'; id: number; expected_revision: number; cohort: string };
export type ActionItemQueueMove = {
  source: ActionItemEntryReference;
  parent?: ActionItemEpicReference | null;
} & (
  | { before: ActionItemEntryReference; after?: never; edge?: never }
  | { after: ActionItemEntryReference; before?: never; edge?: never }
  | {
      source: Extract<ActionItemEntryReference, { kind: 'item' }>;
      parent: ActionItemEpicReference;
      edge: 'top' | 'bottom';
      before?: never;
      after?: never;
    }
);

export interface ProfileDiscussionTopicRow extends Omit<
  ActionItemRow,
  'due_at' | 'is_priority'
> {
  readonly profile_id: string;
}
export interface ProfileDiscussionTopic extends ProfileDiscussionTopicRow {
  description: string;
}
export interface ProfileDiscussionTopicPage extends Paginated<ProfileDiscussionTopicRow> {
  readonly profile_id: string;
}
export type ProfileDiscussionTopicCreate = Omit<
  ActionItemCreate,
  'project' | 'due_at' | 'is_priority'
>;
export type ProfileDiscussionTopicPatch = Omit<
  ActionItemPatch,
  'project' | 'due_at' | 'is_priority'
>;
export type ProfileDiscussionTopicFilters = Omit<
  ActionItemFilters,
  'project' | 'unassigned' | 'due_within_hours' | 'priority_only'
>;

export interface ActionItemProject {
  id: number;
  name: string;
  created_at: string;
}

export interface Project extends ActionItemProject {
  description: string;
  revision: number;
  updated_at: string;
}
export interface ProjectFields {
  name: string;
  description: string;
}
export type ProjectPatch = Partial<ProjectFields> & {
  expected_revision: number;
};

const ACTION_ITEM_TIMEOUT_MS = 30_000;
const HARNESS_TIMEOUT_MS = 30_000;

export interface AssignableAgents {
  agents: string[];
  virtual_agents: string[];
}

export interface HarnessConfig {
  id: number;
  device: string;
  repo: string;
  agents: string[];
  subagents: string[];
  enabled: boolean;
  exclude: boolean;
}

export interface HarnessItem {
  id: number;
  name: string;
  project: string | null;
  agents: string[];
  content?: { body: string; metadata: Record<string, unknown> };
  sort_key: number;
  enabled: boolean;
  clone_as_skill?: boolean;
  version: number;
  created_at: string;
  updated_at: string;
  configs: HarnessConfig[];
}

export type HarnessMove = {
  expected_updated_at: string;
  expected_anchor_updated_at: string;
} & (
  | { before_id: number; after_id?: never }
  | { after_id: number; before_id?: never }
);

export interface Rule {
  name: string;
  content: string;
}

export interface Skill {
  name: string;
  content: string;
  files: string[];
}

export interface McpServer {
  name: string;
  config: Record<string, unknown>;
}

export interface MemoryConfig {
  listing: {
    mode: 'cursor' | 'offset';
    source: string;
    filters: boolean;
    sort_options: string[];
    total: boolean;
  };
  search: { max_candidates: number };
}

export interface MemoryCursorPage {
  mode: 'cursor';
  items: MemoryItem[];
  next_cursor: string | null;
  order: 'id_asc';
}

export interface MemoryOffsetPage extends Paginated<MemoryItem> {
  mode: 'offset';
}

export type MemoryListPage = MemoryCursorPage | MemoryOffsetPage;

export interface MemoryItem {
  context_tags?: string[];
  from_meeting?: boolean;
  source_type?: string | null;
  source_id?: string | null;
  id: string;
  content: string;
  repo?: string;
  tags?: string[];
  created_at?: string | null;
  last_accessed_at?: string | null;
}

export interface MeetingSummary {
  labels?: string[];
  labels_revision?: number;
  labels_source?: 'human' | 'agent' | null;
  id: string;
  provider: string;
  account_key: string;
  external_id: string;
  source_name: string;
  project: string | null;
  title: string | null;
  summary_text: string;
  summary_markdown: string | null;
  source_url: string;
  metadata: Record<string, unknown>;
  provider_created_at: string;
  provider_updated_at: string;
  meeting_start: string | null;
  meeting_end: string | null;
  revision: number;
  first_seen_at: string;
  updated_at: string;
}

export interface MeetingListParams extends ResourceListParams {
  labels?: string[];
  source?: string;
  project?: string;
  after?: string;
  before?: string;
}

export interface MeetingLabels {
  labels: string[];
  labels_revision: number;
  labels_source?: 'human' | 'agent' | null;
}

export interface MeetingLabelSuggestion {
  labels: string[];
  labels_revision: number;
  meeting_revision: number;
}

export interface TranscriptSegment {
  id: string;
  text: string;
  speaker: {
    name?: string | null;
    source?: string | null;
    attribution?: string | null;
    diarization_label?: string | null;
  };
  effective_speaker?: EffectiveSpeaker | null;
  speaker_assignment?: MeetingParticipantInput | null;
  start_time: string | null;
  end_time: string | null;
}

export interface EffectiveSpeaker {
  profile_id: string | null;
  display_name: string;
  email: string | null;
  source:
    | 'manual_assignment'
    | 'automatic_statement'
    | 'speaker_email'
    | 'attendee_match'
    | 'speaker_label';
}

export interface MeetingTranscript extends Paginated<TranscriptSegment> {
  status:
    | 'not_imported'
    | 'pending'
    | 'capturing'
    | 'ready'
    | 'unsupported'
    | 'unavailable'
    | 'failed'
    | 'deleted';
  offset: number;
  limit: number;
  error_type: string | null;
  captured_at: string | null;
  transcript_hash?: string | null;
}

export interface MeetingMemory {
  id: string;
  content: string;
  source?: 'summary' | 'transcript';
  tags?: string[];
  kind:
    | 'fact'
    | 'decision'
    | 'commitment'
    | 'constraint'
    | 'preference'
    | 'lesson'
    | 'question';
  evidence: { segment_id: string; quote: string }[];
}

export interface MeetingGeneration {
  status:
    'not_imported' | 'pending' | 'running' | 'done' | 'failed' | 'blocked';
  reason: string | null;
  error_type: string | null;
  progress?: {
    processed_units: number;
    total_units: number | null;
    staged_count: number;
    saved_count: number;
    attempts: number;
    next_attempt_at: string | null;
  };
}

export type MeetingAnalysisScope = 'profiles' | 'memories' | 'both';
export interface MeetingAnalysisExpected {
  provider: string;
  account_key: string;
  source_name: string;
  meeting_revision: number;
  transcript_hash: string | null;
  participants_revision: number;
  speaker_updated_at: string | null;
  profile_updated_at: string | null;
  memory_updated_at: string | null;
}
export interface MeetingAnalysisCandidate {
  id: string;
  title: string;
  source_name: string;
  meeting_start: string | null;
  labels: string[];
  match_reasons: string[];
  attribution_ready: boolean;
  expected: MeetingAnalysisExpected;
  stages: Record<
    'profile' | 'memory',
    {
      status: string;
      can_reanalyze: boolean;
      blocked_reason: string | null;
      progress: NonNullable<MeetingGeneration['progress']>;
      job_id: number | null;
      job_name: string | null;
    }
  >;
}
export interface MeetingAnalysisCandidates extends Paginated<MeetingAnalysisCandidate> {
  profile: { id: string; revision: number; display_name: string } | null;
}
export interface MeetingAnalysisInput {
  request_id: string;
  confirmed: true;
  scope: MeetingAnalysisScope;
  target_profile?: { id: string; expected_revision: number };
  meetings: { id: string; expected: MeetingAnalysisExpected }[];
}
export interface MeetingAnalysisReceipt {
  request_id: string;
  scope: MeetingAnalysisScope;
  target_profile_id: string | null;
  created_at: string;
  updated_at: string;
  status: 'queued' | 'running' | 'continued' | 'done' | 'failed';
  items: {
    meeting_id: string;
    title: string;
    stages: Partial<
      Record<
        'profile' | 'memory',
        {
          status: MeetingAnalysisReceipt['status'];
          error_type: string | null;
          progress: NonNullable<MeetingGeneration['progress']>;
          job_id: number;
          job_name: string;
          waiting_for?: 'job';
        }
      >
    >;
  }[];
}
export interface MeetingAnalysisCandidateParams extends PaginationParams {
  profile_id?: string;
  meeting_id?: string;
  related?: boolean;
  q?: string;
  search_transcript?: boolean;
  source?: string;
  after?: string;
  before?: string;
}

export interface MeetingActionItemProposals {
  status: 'not_queued' | 'pending' | 'running' | 'done' | 'failed';
  error_type: string | null;
  proposal_count: number;
  attempts: number;
  next_attempt_at: string | null;
  worker_available: boolean;
  reason?: string | null;
  phase?: 'generated' | 'filtering' | 'publishing' | 'done';
  candidate_count?: number;
  candidates_checked?: number;
  comparisons_checked?: number;
  can_resume?: boolean;
}

export interface MeetingProcessingState {
  transcript: Pick<
    MeetingTranscript,
    'status' | 'total' | 'error_type' | 'captured_at'
  >;
  speakers: NonNullable<MeetingParticipants['attribution']>;
  memories: MeetingGeneration;
  profiles: MeetingGeneration;
  edit_lock_reason: MeetingParticipants['edit_lock_reason'];
  action_item_proposals?: MeetingActionItemProposals;
}
export interface MeetingPerson {
  key: string;
  profile_id: string | null;
  display_name: string;
  emails: string[];
  names?: string[];
  sources: ('provider' | 'manual')[];
  assignments: MeetingParticipantInput[];
}

export interface MeetingMemories extends MeetingGeneration {
  items: MeetingMemory[];
  updated_at: string | null;
}

export interface MeetingProfileSummary {
  id: string;
  display_name: string;
  email: string | null;
  revision: number;
}

export interface MeetingProfiles extends MeetingGeneration {
  items: MeetingProfileSummary[];
}

export interface MeetingParticipantInput {
  name: string;
  email?: string | null;
  profile_id?: string | null;
  speaker_key?: string | null;
  segment_id?: string | null;
}

export interface MeetingParticipants {
  people?: MeetingPerson[];
  unlinked_attendees?: {
    source: 'provider' | 'manual';
    participant: MeetingParticipantInput;
  }[];
  revision: number;
  items: MeetingParticipantInput[];
  provider_participants: { name?: string; email?: string }[];
  speakers: {
    key: string;
    label: string;
    segment_count: number;
    source?: string | null;
    attribution?: string | null;
    sample?: string;
    assignment?: MeetingParticipantInput | null;
    effective_speaker?: EffectiveSpeaker | null;
  }[];
  running: boolean;
  enrolled: boolean;
  stale_speaker_keys?: string[];
  stale_segment_ids?: string[];
  edit_lock_reason?: 'capturing_transcript' | 'analyzing_personas' | null;
  transcript_hash?: string | null;
  attribution?: {
    status:
      | 'pending'
      | 'done'
      | 'failed'
      | 'legacy'
      | 'not_imported'
      | 'running'
      | 'disabled';
    error_type: string | null;
    progress: {
      processed_units: number;
      total_units: number | null;
      staged_count: number;
      saved_count: number;
      attempts: number;
      next_attempt_at: string | null;
    };
  };
}

export interface ProfileClaimCorrection {
  action: 'correct' | 'reject';
  content: string | null;
  reason: string;
  corrected_at: string;
}

export interface ProfileClaim {
  id: string;
  category:
    | 'driver'
    | 'priority'
    | 'communication'
    | 'decision_pattern'
    | 'perception'
    | 'interaction'
    | 'uncertainty'
    | 'strength'
    | 'development_area'
    | 'relationship'
    | 'role';
  epistemic: 'self_report' | 'observed' | 'inference';
  confidence: 'low' | 'medium' | 'high';
  content: string;
  rationale: string;
  target_id: string | null;
  target_name: string | null;
  evidence: { segment_id: string; quote: string }[];
  meeting_id: string;
  source_url: string;
  status: 'active' | 'corrected' | 'rejected';
  correction: ProfileClaimCorrection | null;
  meeting_title?: string | null;
  meeting_date?: string | null;
}

export interface ParticipantProfile extends MeetingProfileSummary {
  identity_scope: 'email' | 'meeting' | 'manual';
  deleted: boolean;
  claims: ProfileClaim[];
  updated_at: string;
  tags: string[];
  starred: boolean;
  aliases: Pick<
    ParticipantProfile,
    'id' | 'display_name' | 'email' | 'identity_scope'
  >[];
  emails?: string[];
  nicknames?: string[];
  metadata?: ProfileMetadataFields;
  metadata_provenance?: Partial<
    Record<keyof ProfileMetadataFields, ProfileMetadataSource>
  >;
  section_notes?: ProfileSectionNotes;
  section_evidence?: Partial<Record<ProfileSectionKey, ProfileSectionEvidence>>;
  assessment?: ProfileAssessmentState;
  relationships?: ProfileRelationship[];
  relationship_cards: ProfileRelationshipCard[];
  relationship_unassigned?: { notes: string; version: string } | null;
  evidence_loaded?: boolean;
  claim_count?: number;
  meeting_count?: number;
}

export interface ProfileMetadataFields {
  gender?: string;
  marital_status?: string;
  company?: string;
  job_role?: string;
  start_date?: string;
  supervisor?: string;
  other?: string;
}

export type ProfileMetadataOptions = Record<
  'gender' | 'marital_status',
  string[]
>;

export type ProfileMetadataSource =
  | { human: true }
  | {
      human?: false;
      meeting_id: string;
      transcript_hash?: string;
      participants_revision?: number;
      evidence: { segment_id: string; quote: string }[];
      evidence_count?: number;
    };

export type ProfileSectionKey =
  | 'overview'
  | 'drivers'
  | 'strengths'
  | 'development_areas'
  | 'working_style'
  | 'relationships';
export type ProfileSectionNotes = Partial<Record<ProfileSectionKey, string>>;
export interface ProfileSectionEvidence {
  human: boolean;
  status?: 'supported' | 'insufficient_evidence';
  claim_ids?: string[];
  coverage?: { claim_count: number; meeting_count: number };
  generated_at?: string;
  claim_count?: number;
}
export interface ProfileAssessmentState {
  status:
    'pending' | 'running' | 'failed' | 'current' | 'insufficient_evidence';
  attempts: number;
  next_attempt_at: string | null;
  error: string | null;
  coverage: { claim_count: number; meeting_count: number };
  can_generate: boolean;
}
export interface ProfileRevision {
  id: number;
  profile_id: string;
  base_revision: number;
  new_revision: number;
  actor: 'human' | 'agent' | 'system';
  source: 'meeting' | 'assessment' | 'manual' | 'merge';
  source_id: string | null;
  input_hash: string | null;
  source_restricted?: boolean;
  changes: Record<string, { before: unknown; after: unknown }>;
  created_at: string;
}
export interface ProfileBuildResult extends JobRunResult {
  job_id: number;
  profile_id: string;
}

export interface ProfileRelationship {
  id: string;
  subject_id: string;
  target_id: string | null;
  subject_name: string;
  target_name: string;
  label: string;
  notes: string;
  revision: number;
  dismissed: boolean;
  claims: ProfileClaim[];
  created_at: string;
  updated_at: string;
  claim_count?: number;
  history_count?: number;
  analysis_evidence?: Omit<
    ProfileSectionEvidence,
    'status' | 'generated_at'
  > & {
    status?: 'supported' | 'insufficient_evidence' | 'stale';
    generated_at?: string | null;
    origin?: 'human';
  };
}

export interface ProfileClaimsParams extends PaginationParams {
  q?: string;
  epistemic?: ProfileClaim['epistemic'];
  category?: ProfileClaim['category'];
  confidence?: ProfileClaim['confidence'];
  status?: ProfileClaim['status'];
  target_id?: string;
  sort?: EvidenceSort;
}

export interface ProfileRelationshipUpdateInput {
  expected_revision: number;
  label?: string;
  notes?: string;
  allow_agent_notes?: true;
}

export interface ProfileRelationshipCard {
  id: string;
  name: string;
  profile_id: string | null;
  notes: string;
  label: string;
  version: string;
  human: boolean;
  status: 'pending' | 'supported' | 'insufficient_evidence' | 'stale';
  coverage: { claim_count: number; meeting_count: number };
  evidence_links: { profile_id: string; target_id: string; count: number }[];
}

export interface ProfileRelationshipCardCreateInput {
  expected_revision: number;
  name: string;
  profile_id?: string | null;
  target_revision?: number;
  notes?: string;
  label?: string;
  assignment_version?: string;
}

export interface ProfileRelationshipCardUpdateInput {
  version: string;
  name?: string;
  profile_id?: string | null;
  target_revision?: number;
  notes?: string;
  label?: string;
  allow_agent_notes?: boolean;
}

export interface ProfileClaimsPage extends Paginated<ProfileClaim> {
  profile_id: string;
  revision: number;
}

export interface MeetingVocabulary {
  id: string;
  term: string;
  definition: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface ProfileSummary extends Pick<
  ParticipantProfile,
  | 'id'
  | 'display_name'
  | 'email'
  | 'identity_scope'
  | 'revision'
  | 'updated_at'
  | 'tags'
  | 'starred'
> {
  created_at: string;
  claim_count: number;
  meeting_count: number;
  emails?: string[];
  nicknames?: string[];
  metadata?: ProfileMetadataFields;
}

export interface ProfileUpdateInput {
  expected_revision: number;
  display_name?: string;
  tags?: string[];
  starred?: boolean;
  metadata?: ProfileMetadataFields;
  nicknames?: string[];
  section_notes?: ProfileSectionNotes;
  allow_agent_sections?: ProfileSectionKey[];
}

export interface ClaimCorrectionInput {
  expected_revision: number;
  action: 'correct' | 'reject';
  content?: string;
  reason: string;
}

export interface EvalRun {
  id: number;
  timestamp: string;
  eval_type: string;
  subcategory: string | null;
  scenario: string;
  test_model: string;
  judge_model: string;
  threshold: number;
  results?: { rule: string; score: number; reason: string }[];
  score_avg?: number;
  score_count?: number;
  eval_suite_id: number | null;
  created_at: string;
}

export interface EvalRunDetail extends EvalRun {
  prompt: string | null;
  output: string;
}

export interface PlanFeedback {
  id: number;
  plan_id: number;
  source: string;
  body: string;
  created_at: string;
  updated_at: string;
}

export interface Plan {
  id: number;
  title: string;
  body: string;
  project: string | null;
  status: 'draft' | 'final';
  created_at: string;
  updated_at: string;
  feedback?: PlanFeedback[];
}

export interface JobConfig {
  id: number;
  job_id: number;
  device: string;
  repo: string;
  enabled: boolean;
  exclude: boolean;
  created_at: string;
  updated_at: string;
}

export interface Job {
  id: number;
  name: string;
  schedule_enabled: boolean;
  description: string | null;
  schedule_config: Record<string, number>;
  input_params: Record<string, unknown>;
  version: number;
  created_at: string;
  updated_at: string;
  configs?: JobConfig[];
  device_name?: string;
  runs_on_device?: boolean;
}

export interface JobExecution {
  id: number;
  job_id: number;
  status: string;
  started_at: string;
  completed_at: string | null;
  result: Record<string, unknown>;
}

export interface ProposalGenerationStatus {
  job_id: number | null;
  device_name: string;
  runs_on_device?: boolean;
  schedule_enabled?: boolean;
  status: string;
  message: string;
  execution_id: number | null;
  started_at?: string;
  completed_at?: string | null;
  device?: string;
  created?: number;
  last_success_at: string | null;
}

export interface GraphJob extends Job {
  configs: JobConfig[];
  runs_on_device: boolean;
}

export interface JobRunResult {
  execution_id?: number;
  success: boolean;
  output: string;
  error: string;
  duration_seconds: number;
  exit_code: number | null;
}

export type ProposalStatus = 'pending' | 'approved' | 'rejected';

export type ActionItemProposalStatus =
  (typeof ACTION_ITEM_PROPOSAL_STATUSES)[number];

interface ReviewMetadata<Status extends string = ProposalStatus> {
  id: number;
  action: 'create' | 'update';
  target_name: string;
  project: string | null;
  target_id: number | null;
  base_version: number | null;
  title: string;
  rationale: string;
  status: Status;
  created_at: string;
  updated_at: string;
}

export interface ProposalEvidence {
  source: 'plan' | 'memory';
  id: string;
  note: string;
}

export interface Proposal extends ReviewMetadata {
  target_kind: 'rule' | 'skill' | 'hook' | 'job';
  proposed_item_id: number;
  evidence: ProposalEvidence[];
  applied_ref: Record<string, unknown> | null;
  proposed_item?: (Partial<HarnessItem> & Partial<Job>) | null;
  current_target?: (Partial<HarnessItem> & Partial<Job>) | null;
}

export interface ActionItemProposalPlacement {
  expected_parent: ActionItemEpicReference | null;
  destination: ActionItemEpicReference;
}

export interface ActionItemProposalApproval {
  placement?: ActionItemProposalPlacement | null;
  complete?: boolean;
}

export type ActionItemProposalDecisionAction =
  'approve' | 'reject' | 'complete';

export interface ActionItemProposal extends ReviewMetadata<ActionItemProposalStatus> {
  superseded_by_id: number | null;
  evidence: {
    source: 'meeting';
    id: string;
    note: string;
    quote: string;
    revision: number;
    segment_id?: string;
  }[];
  applied_ref: {
    action_item_id: number;
    placement?: ActionItemProposalPlacement | null;
    review_outcome?: 'completed';
  } | null;
  review_outcome?: 'accepted' | 'completed' | 'rejected' | null;
  proposed_item?: Partial<ActionItem> | null;
  current_target?: Partial<ActionItem> | null;
  current_parent?: ActionItemEpicReference | null;
  current_parent_title?: string | null;
  before_snapshot?: Partial<ActionItem> | null;
  source_stale?: boolean;
  source_available?: boolean;
  target_stale?: boolean;
}

export interface ProposalCounts {
  pending: number;
  approved: number;
  rejected: number;
}

export interface ActionItemProposalCounts extends ProposalCounts {
  superseded: number;
}

export interface AuditEvent {
  id: number;
  correlation_key: string;
  agent: 'claude' | 'codex' | 'gemini';
  session_id: string;
  tool_name: string;
  cwd: string | null;
  project: string | null;
  status: 'pending' | 'success' | 'error';
  created_at: string;
  completed_at: string | null;
  duration_ms: number | null;
  // Present only on GET /audit/events/{id}: the full payloads.
  tool_input?: Record<string, unknown>;
  result?: unknown;
}

export interface AuditCounts {
  claude: number;
  codex: number;
  gemini: number;
}

export interface AuditFilters extends ResourceListParams {
  agent?: string;
  tool_name?: string;
  session_id?: string;
  project?: string;
  status?: string;
}

export interface EvalSuite {
  id: number;
  name: string;
  eval_type: string;
  subcategory: string;
  judge_prompt: string;
  items: Record<string, unknown>;
  config: Record<string, unknown>;
  enabled: boolean;
  created_at: string;
  updated_at: string;
  scenario_count?: number;
  scenarios?: EvalScenario[];
}

export interface EvalScenario {
  id: number;
  suite_id: number;
  name: string;
  prompt: string;
  enabled: boolean;
  sort_key: number;
  created_at: string;
  updated_at: string;
}

export interface ChartPoint {
  id: number;
  timestamp: string;
  scores: Record<string, number>;
}

export interface AverageChartPoint {
  id: number;
  timestamp: string;
  score: number;
}

export interface ChatRoom {
  id: number;
  topic: string;
  context: string;
  state: 'open' | 'closed';
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface ChatMessage {
  id: number;
  room_id: number;
  // Widened beyond user/claude/codex/gemini: AI participants post under
  // names configured in CHAT_MODEL_NAMES.
  author: string;
  body: string;
  created_at: string;
}

export interface ChatConfig {
  participants: string[];
}

export type NewsFeedKind =
  'progress' | 'discovery' | 'claim' | 'handoff' | 'completed';

export interface NewsFeedInput {
  body: string;
  kind: NewsFeedKind;
  project: string;
  handoff_to: string;
  request_id: string;
}

export interface NewsFeedUpdate extends NewsFeedInput {
  id: number;
  author: string;
  created_at: string;
}

export interface FeedPage<Item = { id: number }> {
  items: Item[];
  total: number;
  next_after_id: number;
  next_before_id: number | null;
  has_more: boolean;
}

export type NewsFeedPage = FeedPage<NewsFeedUpdate>;

export interface ChatMessagePage extends FeedPage<ChatMessage> {
  room: ChatRoom;
}

export interface NewsFeedQuery {
  beforeId?: number;
  offset?: number;
  project?: string;
}

export interface ChatRoomDetail {
  room: ChatRoom;
  messages: ChatMessage[];
  last_message_id: number;
  has_more: boolean;
}

function paginationToParams(p?: PaginationParams): Record<string, string> {
  const params: Record<string, string> = {};
  if (p?.limit !== undefined) params.limit = String(p.limit);
  if (p?.offset !== undefined) params.offset = String(p.offset);
  return params;
}

function resourceListParams(
  params?: ResourceListParams,
): Record<string, string> {
  return {
    ...paginationToParams(params),
    ...(params?.q ? { q: params.q } : {}),
    ...(params?.sort ? { sort: params.sort } : {}),
  };
}

function itemFilterParams(
  filters: ProfileDiscussionTopicFilters,
): Record<string, string | string[]> {
  return {
    ...paginationToParams(filters),
    ...(filters.q ? { q: filters.q } : {}),
    ...(filters.tags?.length ? { tags: filters.tags } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.sort ? { sort: filters.sort } : {}),
  };
}
function topicPath(profileId: string, id?: number): string {
  return `/profiles/${encodeURIComponent(profileId)}/discussion-topics${id === undefined ? '' : `/${id}`}`;
}

function actionItemFilterParams(filters: ActionItemFilters) {
  const params = itemFilterParams(filters);
  if (filters.project) params.project = filters.project;
  if (filters.unassigned) params.unassigned = 'true';
  if (filters.priority_only) params.priority_only = 'true';
  if (filters.due_within_hours !== undefined)
    params.due_within_hours = String(filters.due_within_hours);
  return params;
}

export const api = {
  projects: {
    list: (params?: ResourceListParams) =>
      get<Paginated<Project>>(
        '/projects',
        resourceListParams(params),
        ACTION_ITEM_TIMEOUT_MS,
      ),
    get: (id: number) =>
      get<Project>(`/projects/${id}`, undefined, ACTION_ITEM_TIMEOUT_MS),
    create: (fields: ProjectFields) =>
      post<Project>('/projects', fields, ACTION_ITEM_TIMEOUT_MS),
    update: (id: number, fields: ProjectPatch) =>
      patch<Project>(`/projects/${id}`, fields, ACTION_ITEM_TIMEOUT_MS),
  },
  costs: {
    get: (provider: string) => get<CostResponse>(`/costs/${provider}`),
  },
  actionItemProjects: {
    list: () =>
      get<Paginated<ActionItemProject>>(
        '/action-items/projects',
        undefined,
        ACTION_ITEM_TIMEOUT_MS,
      ),
    create: (name: string) =>
      post<ActionItemProject>(
        '/action-items/projects',
        { name },
        ACTION_ITEM_TIMEOUT_MS,
      ),
    remove: (id: number) =>
      del<{ deleted: boolean; id: number }>(
        `/action-items/projects/${id}`,
        undefined,
        ACTION_ITEM_TIMEOUT_MS,
      ),
  },
  actionItems: {
    list: (filters: ActionItemFilters = {}) => {
      const params = actionItemFilterParams(filters);
      return get<Paginated<ActionItemRow>>(
        '/action-items',
        params,
        ACTION_ITEM_TIMEOUT_MS,
      );
    },
    get: (id: number) =>
      get<ActionItem>(`/action-items/${id}`, undefined, ACTION_ITEM_TIMEOUT_MS),
    create: (body: ActionItemCreate) =>
      post<ActionItem>('/action-items', body, ACTION_ITEM_TIMEOUT_MS),
    update: (id: number, body: ActionItemPatch) =>
      patch<ActionItem>(`/action-items/${id}`, body, ACTION_ITEM_TIMEOUT_MS),
    remove: (id: number, expectedRevision: number) =>
      del<{ deleted: boolean; id: number }>(
        `/action-items/${id}`,
        { expected_revision: expectedRevision },
        ACTION_ITEM_TIMEOUT_MS,
      ),
    move: (id: number, body: ActionItemMove) =>
      post<ActionItem>(
        `/action-items/${id}/move`,
        body,
        ACTION_ITEM_TIMEOUT_MS,
      ),
  },
  actionItemQueue: {
    list: (filters: ActionItemQueueFilters = {}) => {
      const params = actionItemFilterParams(filters);
      if (filters.kind && filters.kind !== 'all') params.kind = filters.kind;
      return get<ActionItemGroupedPage>(
        '/action-items/queue',
        params,
        ACTION_ITEM_TIMEOUT_MS,
      );
    },
    move: (body: ActionItemQueueMove) =>
      post<{ saved: boolean }>(
        '/action-items/queue/move',
        body,
        ACTION_ITEM_TIMEOUT_MS,
      ),
    setEpic: (id: number, body: ActionItemMembership) =>
      post<ActionItem>(
        `/action-items/${id}/epic`,
        body,
        ACTION_ITEM_TIMEOUT_MS,
      ),
  },
  actionItemEpics: {
    list: () =>
      get<{ items: ActionItemEpic[] }>(
        '/action-items/epics',
        undefined,
        ACTION_ITEM_TIMEOUT_MS,
      ),
    create: (body: ActionItemEpicCreate) =>
      post<ActionItemEpic>('/action-items/epics', body, ACTION_ITEM_TIMEOUT_MS),
    rename: (id: number, body: { title: string; expected_revision: number }) =>
      patch<ActionItemEpic>(
        `/action-items/epics/${id}`,
        body,
        ACTION_ITEM_TIMEOUT_MS,
      ),
    remove: (id: number, body: { expected_revision: number; cohort: string }) =>
      del<{ deleted: boolean; id: number }>(
        `/action-items/epics/${id}`,
        body,
        ACTION_ITEM_TIMEOUT_MS,
      ),
  },
  harness: {
    editor: {
      descriptors: () =>
        get<import('./types/harnessEditor').EditorDescriptors>(
          '/harness/editor/descriptors',
          undefined,
          HARNESS_TIMEOUT_MS,
        ),
      decode: (kind: string, name: string, content: HarnessItem['content']) =>
        post<import('./types/harnessEditor').HarnessDraft>(
          `/harness/editor/${kind}/decode`,
          { name, content },
          HARNESS_TIMEOUT_MS,
        ),
      preview: (
        kind: string,
        body: import('./types/harnessEditor').HarnessEditorPayload,
      ) =>
        post<{
          content: HarnessItem['content'];
          draft: import('./types/harnessEditor').HarnessDraft;
        }>(`/harness/editor/${kind}/preview`, body, HARNESS_TIMEOUT_MS),
      create: (
        kind: string,
        body: import('./types/harnessEditor').HarnessEditorPayload,
      ) =>
        post<HarnessItem>(`/harness/editor/${kind}`, body, HARNESS_TIMEOUT_MS),
      update: (
        kind: string,
        id: number,
        body: import('./types/harnessEditor').HarnessEditorPayload,
      ) =>
        put<HarnessItem>(
          `/harness/editor/${kind}/${id}`,
          body,
          HARNESS_TIMEOUT_MS,
        ),
    },
    assignableAgents: () => get<AssignableAgents>('/harness/agents/assignable'),
    rules: () => get<Rule[]>('/harness/rules'),
    skills: () => get<Skill[]>('/harness/skills'),
    mcp: () => get<McpServer[]>('/harness/mcp'),
    sync: () =>
      post<{ success: boolean; stdout: string; stderr: string }>(
        '/harness/sync',
        {},
      ),
    unsync: () =>
      post<{ success: boolean; removed: string[] }>('/harness/unsync', {}),
    items: {
      list: (
        type: string,
        params?: ResourceListParams & { name?: string; project?: string },
      ) => {
        const query = resourceListParams(params);
        if (params?.name) query.name = params.name;
        if (params?.project) query.project = params.project;
        return get<Paginated<HarnessItem>>(
          `/harness/items/${type}`,
          query,
          HARNESS_TIMEOUT_MS,
        );
      },
      get: (type: string, id: number) =>
        get<HarnessItem>(`/harness/items/${type}/${id}`),
      create: (type: string, body: unknown) =>
        post<HarnessItem>(`/harness/items/${type}`, body),
      updateContent: (type: string, id: number, content: unknown) =>
        put<HarnessItem>(`/harness/items/${type}/${id}/content`, { content }),
      updateMetadata: (type: string, id: number, body: unknown) =>
        patch<HarnessItem>(
          `/harness/items/${type}/${id}`,
          body,
          HARNESS_TIMEOUT_MS,
        ),
      move: (type: string, id: number, body: HarnessMove) =>
        post<Pick<HarnessItem, 'id' | 'sort_key' | 'updated_at'>>(
          `/harness/items/${type}/${id}/move`,
          body,
          HARNESS_TIMEOUT_MS,
        ),
      history: (type: string, id: number) =>
        get<HarnessItem[]>(`/harness/items/${type}/${id}/history`),
      remove: (type: string, id: number) => del(`/harness/items/${type}/${id}`),
      configs: {
        add: (type: string, itemId: number, body: Partial<HarnessConfig>) =>
          post<{ id: number }>(
            `/harness/items/${type}/${itemId}/configs`,
            body,
          ),
        update: (
          type: string,
          itemId: number,
          configId: number,
          body: Partial<HarnessConfig>,
        ) =>
          patch<HarnessConfig[]>(
            `/harness/items/${type}/${itemId}/configs/${configId}`,
            body,
          ),
        remove: (type: string, itemId: number, configId: number) =>
          del(`/harness/items/${type}/${itemId}/configs/${configId}`),
      },
      reorder: (type: string, ids: number[]) =>
        put<{ reordered: boolean }>(`/harness/items/${type}/reorder`, { ids }),
    },
  },
  meetings: {
    list: (params?: MeetingListParams) =>
      get<Paginated<MeetingSummary>>('/meetings', {
        ...resourceListParams(params),
        ...(params?.source ? { source: params.source } : {}),
        ...(params?.project ? { project: params.project } : {}),
        ...(params?.after ? { after: params.after } : {}),
        ...(params?.before ? { before: params.before } : {}),
        ...(params?.labels?.length ? { labels: params.labels } : {}),
      }),
    get: (id: string) =>
      get<MeetingSummary>(`/meetings/${encodeURIComponent(id)}`),
    processing: (id: string) =>
      get<MeetingProcessingState>(
        `/meetings/${encodeURIComponent(id)}/processing`,
        undefined,
        30_000,
      ),
    requestActionItemProposals: (id: string, expected_revision: number) =>
      post<MeetingActionItemProposals>(
        `/meetings/${encodeURIComponent(id)}/action-item-proposals`,
        { expected_revision },
      ),
    updateLabels: (
      id: string,
      body: {
        expected_revision: number;
        labels: string[];
        expected_meeting_revision?: number;
      },
    ) =>
      patch<MeetingLabels>(`/meetings/${encodeURIComponent(id)}/labels`, body),
    suggestLabels: (id: string, expected_revision: number) =>
      post<MeetingLabelSuggestion>(
        `/meetings/${encodeURIComponent(id)}/labels/suggest`,
        { expected_revision },
      ),
    transcript: (id: string, params?: PaginationParams) =>
      get<MeetingTranscript>(
        `/meetings/${encodeURIComponent(id)}/transcript`,
        paginationToParams(params),
      ),
    deleteTranscript: (id: string) =>
      del<{ deleted: boolean; id: string }>(
        `/meetings/${encodeURIComponent(id)}/transcript`,
      ),
    retryTranscript: (id: string) =>
      post<{ success: boolean }>(
        `/meetings/${encodeURIComponent(id)}/transcript/retry`,
        {},
      ),
    memories: (id: string) =>
      get<MeetingMemories>(`/meetings/${encodeURIComponent(id)}/memories`),
    retryMemories: (id: string) =>
      post<{ success: boolean }>(
        `/meetings/${encodeURIComponent(id)}/memories/retry`,
        {},
      ),
    profiles: (id: string) =>
      get<MeetingProfiles>(`/meetings/${encodeURIComponent(id)}/profiles`),
    retryProfiles: (id: string) =>
      post<{ success: boolean }>(
        `/meetings/${encodeURIComponent(id)}/profiles/retry`,
        {},
      ),
    participants: (id: string) =>
      get<MeetingParticipants>(
        `/meetings/${encodeURIComponent(id)}/participants`,
      ),
    updateParticipants: (
      id: string,
      body: {
        expected_revision: number;
        participants: MeetingParticipantInput[];
        expected_transcript_hash?: string | null;
      },
    ) =>
      put<MeetingParticipants>(
        `/meetings/${encodeURIComponent(id)}/participants`,
        body,
      ),
    process: (id: string) =>
      post<{ status: 'queued' | 'running' | 'done' }>(
        `/meetings/${encodeURIComponent(id)}/process`,
        {},
      ),
    vocabulary: {
      list: (
        params?: ResourceListParams & { definition?: 'defined' | 'undefined' },
      ) =>
        get<Paginated<MeetingVocabulary>>('/meetings/vocabulary', {
          ...resourceListParams(params),
          ...(params?.definition ? { definition: params.definition } : {}),
        }),
      get: (id: string) =>
        get<MeetingVocabulary>(
          `/meetings/vocabulary/${encodeURIComponent(id)}`,
        ),
      create: (body: { term: string; definition: string }) =>
        post<MeetingVocabulary>('/meetings/vocabulary', body),
      update: (
        id: string,
        body: { expected_revision: number; term?: string; definition?: string },
      ) =>
        patch<MeetingVocabulary>(
          `/meetings/vocabulary/${encodeURIComponent(id)}`,
          body,
        ),
      remove: (id: string, expected_revision: number) =>
        del<{ deleted: boolean; id: string }>(
          `/meetings/vocabulary/${encodeURIComponent(id)}`,
          { expected_revision },
        ),
    },
  },
  meetingAnalysis: {
    candidates: (params: MeetingAnalysisCandidateParams) =>
      get<MeetingAnalysisCandidates>(
        '/meeting-analysis/candidates',
        {
          ...paginationToParams(params),
          ...(params.profile_id ? { profile_id: params.profile_id } : {}),
          ...(params.meeting_id ? { meeting_id: params.meeting_id } : {}),
          ...(params.related !== undefined
            ? { related: String(params.related) }
            : {}),
          ...(params.q ? { q: params.q } : {}),
          ...(params.search_transcript !== undefined
            ? { search_transcript: String(params.search_transcript) }
            : {}),
          ...(params.source ? { source: params.source } : {}),
          ...(params.after ? { after: params.after } : {}),
          ...(params.before ? { before: params.before } : {}),
        },
        30_000,
      ),
    request: (body: MeetingAnalysisInput) =>
      post<MeetingAnalysisReceipt>('/meeting-analysis/requests', body, 30_000),
    progress: (id: string) =>
      get<MeetingAnalysisReceipt>(
        `/meeting-analysis/requests/${encodeURIComponent(id)}`,
        undefined,
        30_000,
      ),
    resume: (id: string) =>
      post<MeetingAnalysisReceipt>(
        `/meeting-analysis/requests/${encodeURIComponent(id)}/resume`,
        { confirmed: true },
        30_000,
      ),
  },
  profiles: {
    topics: {
      list: (profileId: string, filters: ProfileDiscussionTopicFilters = {}) =>
        get<ProfileDiscussionTopicPage>(
          topicPath(profileId),
          itemFilterParams(filters),
          ACTION_ITEM_TIMEOUT_MS,
        ),
      get: (profileId: string, id: number) =>
        get<ProfileDiscussionTopic>(
          topicPath(profileId, id),
          undefined,
          ACTION_ITEM_TIMEOUT_MS,
        ),
      create: (profileId: string, body: ProfileDiscussionTopicCreate) =>
        post<ProfileDiscussionTopic>(
          topicPath(profileId),
          body,
          ACTION_ITEM_TIMEOUT_MS,
        ),
      update: (
        profileId: string,
        id: number,
        body: ProfileDiscussionTopicPatch,
      ) =>
        patch<ProfileDiscussionTopic>(
          topicPath(profileId, id),
          body,
          ACTION_ITEM_TIMEOUT_MS,
        ),
      remove: (profileId: string, id: number, expectedRevision: number) =>
        del<{ deleted: boolean; id: number }>(
          topicPath(profileId, id),
          { expected_revision: expectedRevision },
          ACTION_ITEM_TIMEOUT_MS,
        ),
      move: (profileId: string, id: number, body: ActionItemMove) =>
        post<ProfileDiscussionTopic>(
          `${topicPath(profileId, id)}/move`,
          body,
          ACTION_ITEM_TIMEOUT_MS,
        ),
    },
    metadataOptions: () =>
      get<ProfileMetadataOptions>('/profiles/metadata-options'),
    create: (body: { display_name: string; email?: string }) =>
      post<ParticipantProfile>('/profiles?include_evidence=false', body),
    list: (
      params?: PaginationParams & {
        q?: string;
        tags?: string[];
        starred?: boolean;
        sort?: string;
      },
    ) =>
      get<Paginated<ProfileSummary>>('/profiles', {
        ...paginationToParams(params),
        ...(params?.q ? { q: params.q } : {}),
        ...(params?.tags?.length ? { tags: params.tags } : {}),
        ...(params?.starred !== undefined
          ? { starred: String(params.starred) }
          : {}),
        ...(params?.sort ? { sort: params.sort } : {}),
      }),
    get: (id: string) =>
      get<ParticipantProfile>(`/profiles/${encodeURIComponent(id)}`, {
        include_evidence: 'false',
      }),
    claims: (id: string, params?: ProfileClaimsParams) =>
      get<ProfileClaimsPage>(`/profiles/${encodeURIComponent(id)}/claims`, {
        ...paginationToParams(params),
        ...(params?.q ? { q: params.q } : {}),
        ...(params?.epistemic ? { epistemic: params.epistemic } : {}),
        ...(params?.category ? { category: params.category } : {}),
        ...(params?.confidence ? { confidence: params.confidence } : {}),
        ...(params?.status ? { status: params.status } : {}),
        ...(params?.target_id ? { target_id: params.target_id } : {}),
        ...(params?.sort ? { sort: params.sort } : {}),
      }),
    update: (id: string, body: ProfileUpdateInput) =>
      patch<ParticipantProfile>(
        `/profiles/${encodeURIComponent(id)}?include_evidence=false`,
        body,
      ),
    rebuild: (id: string, expected_revision: number) =>
      post<ProfileBuildResult>(`/profiles/${encodeURIComponent(id)}/rebuild`, {
        expected_revision,
      }),
    history: (id: string, params?: PaginationParams) =>
      get<Paginated<ProfileRevision>>(
        `/profiles/${encodeURIComponent(id)}/history`,
        paginationToParams(params),
      ),
    historyOne: (id: string, revisionId: number) =>
      get<ProfileRevision>(
        `/profiles/${encodeURIComponent(id)}/history/${revisionId}`,
      ),
    merge: (
      id: string,
      body: {
        target_id: string;
        expected_revision: number;
        target_revision: number;
      },
    ) =>
      post<ParticipantProfile>(
        `/profiles/${encodeURIComponent(id)}/merge?include_evidence=false`,
        body,
      ),
    linkEmail: (
      id: string,
      body: { email: string; expected_revision: number },
    ) =>
      post<ParticipantProfile>(
        `/profiles/${encodeURIComponent(id)}/aliases?include_evidence=false`,
        body,
      ),
    createRelationship: (
      id: string,
      body: {
        target_id: string;
        target_revision: number;
        expected_revision: number;
        label: string;
        notes?: string;
      },
    ) =>
      post<ProfileRelationship>(
        `/profiles/${encodeURIComponent(id)}/relationships?include_evidence=false`,
        body,
      ),
    updateRelationship: (
      id: string,
      relationshipId: string,
      body: ProfileRelationshipUpdateInput,
    ) =>
      patch<ProfileRelationship>(
        `/profiles/${encodeURIComponent(id)}/relationships/${encodeURIComponent(relationshipId)}?include_evidence=false`,
        body,
      ),
    removeRelationship: (
      id: string,
      relationshipId: string,
      expected_revision: number,
    ) =>
      del<{ deleted: boolean; id: string }>(
        `/profiles/${encodeURIComponent(id)}/relationships/${encodeURIComponent(relationshipId)}`,
        { expected_revision },
      ),
    createRelationshipCard: (
      id: string,
      body: ProfileRelationshipCardCreateInput,
    ) =>
      post<ParticipantProfile>(
        `/profiles/${encodeURIComponent(id)}/relationship-cards`,
        body,
      ),
    updateRelationshipCard: (
      id: string,
      cardId: string,
      body: ProfileRelationshipCardUpdateInput,
    ) =>
      patch<ParticipantProfile>(
        `/profiles/${encodeURIComponent(id)}/relationship-cards/${encodeURIComponent(cardId)}`,
        body,
      ),
    removeRelationshipCard: (id: string, cardId: string, version: string) =>
      del<ParticipantProfile>(
        `/profiles/${encodeURIComponent(id)}/relationship-cards/${encodeURIComponent(cardId)}`,
        { version },
      ),
    correctClaim: (id: string, claimId: string, body: ClaimCorrectionInput) =>
      post<ParticipantProfile>(
        `/profiles/${encodeURIComponent(id)}/claims/${encodeURIComponent(claimId)}?include_evidence=false`,
        body,
      ),
    remove: (id: string, expectedRevision: number) =>
      del<{ deleted: boolean; id: string }>(
        `/profiles/${encodeURIComponent(id)}`,
        { expected_revision: expectedRevision },
      ),
  },
  memory: {
    config: () => get<MemoryConfig>('/memory/config', undefined, 10_000),
    search: (
      q: string,
      opts?: PaginationParams & {
        repo?: string;
        tags?: string[];
        sort?: string;
        meeting_only?: boolean;
      },
    ) =>
      get<Paginated<MemoryItem>>(
        '/memory/search',
        {
          q,
          ...(opts?.repo ? { repo: opts.repo } : {}),
          ...(opts?.tags && opts.tags.length ? { tags: opts.tags } : {}),
          ...(opts?.sort ? { sort: opts.sort } : {}),
          ...(opts?.meeting_only !== undefined
            ? { meeting_only: String(opts.meeting_only) }
            : {}),
          ...paginationToParams(opts),
        },
        10_000,
      ),
    list: (
      opts?: PaginationParams & {
        cursor?: string;
        repo?: string;
        tags?: string[];
        sort?: string;
        meeting_only?: boolean;
      },
    ) =>
      get<MemoryListPage>(
        '/memory/list',
        {
          ...(opts?.cursor ? { cursor: opts.cursor } : {}),
          ...(opts?.repo ? { repo: opts.repo } : {}),
          ...(opts?.tags && opts.tags.length ? { tags: opts.tags } : {}),
          ...(opts?.sort ? { sort: opts.sort } : {}),
          ...(opts?.meeting_only !== undefined
            ? { meeting_only: String(opts.meeting_only) }
            : {}),
          ...paginationToParams(opts),
        },
        10_000,
      ),
    get: (id: string) => get<MemoryItem>(`/memory/${id}`),
    update: (
      id: string,
      body: { content?: string; repo?: string; tags?: string[] },
    ) => put<MemoryItem>(`/memory/${id}`, body),
    remove: (id: string) => del<{ deleted: boolean }>(`/memory/${id}`),
  },
  evals: {
    list: (params?: Record<string, string>) =>
      get<Paginated<EvalRun>>('/evals', params),
    chart: (params?: Record<string, string>) =>
      get<ChartPoint[]>('/evals/chart', params),
    chartAverage: (params?: Record<string, string>) =>
      get<AverageChartPoint[]>('/evals/chart/average', params),
    categories: () => get<string[]>('/evals/categories'),
    facets: (params?: Record<string, string>) =>
      get<{ scenarios: string[]; models: string[] }>('/evals/facets', params),
    subcategories: (params?: Record<string, string>) =>
      get<string[]>('/evals/subcategories', params),
    get: (id: number) => get<EvalRunDetail>(`/evals/${id}`),
    remove: (id: number) => del<{ deleted: number }>(`/evals/${id}`),
  },
  plans: {
    list: (
      pagination?: ResourceListParams & { project?: string; status?: string },
    ) =>
      get<Paginated<Plan>>('/plans', {
        ...(pagination?.project ? { project: pagination.project } : {}),
        ...(pagination?.status ? { status: pagination.status } : {}),
        ...resourceListParams(pagination),
      }),
    search: (q: string, filters?: { project?: string; status?: string }) =>
      get<Plan[]>('/plans/search', {
        q,
        ...(filters?.project ? { project: filters.project } : {}),
        ...(filters?.status ? { status: filters.status } : {}),
      }),
    get: (id: number) => get<Plan>(`/plans/${id}`),
    create: (body: { title: string; body: string; project?: string | null }) =>
      post<Plan>('/plans', body),
    update: (
      id: number,
      body: { title?: string; body?: string; project?: string | null },
    ) => put<Plan>(`/plans/${id}`, body),
    remove: (id: number) => del(`/plans/${id}`),
  },
  jobs: {
    forGraph: (type: string) =>
      get<Paginated<GraphJob>>(`/jobs/graph/${encodeURIComponent(type)}`),
    list: (params?: ResourceListParams & { schedule_enabled?: boolean }) =>
      get<Paginated<Job>>('/jobs', {
        ...resourceListParams(params),
        ...(params?.schedule_enabled !== undefined
          ? { schedule_enabled: String(params.schedule_enabled) }
          : {}),
      }),
    get: (id: number) => get<Job>(`/jobs/${id}`),
    create: (body: {
      name: string;
      schedule_config: Record<string, number>;
      input_params?: Record<string, unknown>;
      description?: string | null;
      device_scope?: 'all_devices' | 'this_device' | 'selected_devices';
      allowed_devices?: string[];
    }) => post<Job>('/jobs', body),
    update: (
      id: number,
      body: {
        name?: string;
        schedule_config?: Record<string, number>;
        input_params?: Record<string, unknown>;
        description?: string | null;
      },
    ) => put<Job>(`/jobs/${id}`, body),
    setScheduling: (id: number, body: { schedule_enabled: boolean }) =>
      patch<Job>(`/jobs/${id}/scheduling`, body),
    remove: (id: number) => del(`/jobs/${id}`),
    runNow: (id: number) => post<JobRunResult>(`/jobs/${id}/run-now`, {}),
    executions: (
      id: number,
      pagination?: PaginationParams & { sort?: string },
    ) =>
      get<Paginated<JobExecution>>(`/jobs/${id}/executions`, {
        ...paginationToParams(pagination),
        ...(pagination?.sort ? { sort: pagination.sort } : {}),
      }),
    execution: (id: number, executionId: number) =>
      get<JobExecution>(`/jobs/${id}/executions/${executionId}`),
    configs: {
      add: (jobId: number, body: Partial<JobConfig>) =>
        post<JobConfig[]>(`/jobs/${jobId}/configs`, body),
      update: (jobId: number, configId: number, body: Partial<JobConfig>) =>
        patch<JobConfig[]>(`/jobs/${jobId}/configs/${configId}`, body),
      remove: (jobId: number, configId: number) =>
        del(`/jobs/${jobId}/configs/${configId}`),
    },
  },
  actionItemProposals: {
    list: (status?: string, pagination?: ResourceListParams) => {
      const params = resourceListParams(pagination);
      if (status) params.status = status;
      return get<Paginated<ActionItemProposal>>(
        '/action-item-proposals',
        params,
        ACTION_ITEM_TIMEOUT_MS,
      );
    },
    counts: () =>
      get<ActionItemProposalCounts>(
        '/action-item-proposals/counts',
        undefined,
        ACTION_ITEM_TIMEOUT_MS,
      ),
    get: (id: number) =>
      get<ActionItemProposal>(
        `/action-item-proposals/${id}`,
        undefined,
        ACTION_ITEM_TIMEOUT_MS,
      ),
    approve: (id: number, approval: ActionItemProposalApproval = {}) =>
      post<ActionItemProposal>(
        `/action-item-proposals/${id}/approve`,
        approval,
        ACTION_ITEM_TIMEOUT_MS,
      ),
    reject: (id: number) =>
      post<ActionItemProposal>(
        `/action-item-proposals/${id}/reject`,
        {},
        ACTION_ITEM_TIMEOUT_MS,
      ),
    remove: (id: number) => del(`/action-item-proposals/${id}`),
  },
  proposals: {
    generation: () => get<ProposalGenerationStatus>('/proposals/generation'),
    list: (status?: string, pagination?: ResourceListParams) => {
      const params = resourceListParams(pagination);
      if (status) params.status = status;
      return get<Paginated<Proposal>>('/proposals', params);
    },
    counts: () =>
      get<ProposalCounts>('/proposals/counts', undefined, HARNESS_TIMEOUT_MS),
    get: (id: number) => get<Proposal>(`/proposals/${id}`),
    approve: (id: number) => post<Proposal>(`/proposals/${id}/approve`, {}),
    reject: (id: number) => post<Proposal>(`/proposals/${id}/reject`, {}),
    remove: (id: number) => del(`/proposals/${id}`),
    generate: () =>
      post<{ started: boolean; job_id: number }>('/proposals/generate', {}),
  },
  audit: {
    list: (filters?: AuditFilters, pagination?: PaginationParams) => {
      const params = {
        ...resourceListParams(filters),
        ...paginationToParams(pagination),
      };
      if (filters?.agent) params.agent = filters.agent;
      if (filters?.tool_name) params.tool_name = filters.tool_name;
      if (filters?.session_id) params.session_id = filters.session_id;
      if (filters?.project) params.project = filters.project;
      if (filters?.status) params.status = filters.status;
      return get<Paginated<AuditEvent>>('/audit/events', params);
    },
    counts: () => get<AuditCounts>('/audit/counts'),
    get: (id: number) => get<AuditEvent>(`/audit/events/${id}`),
  },
  newsFeed: {
    read: ({ beforeId, offset = 0, project }: NewsFeedQuery = {}) =>
      get<NewsFeedPage>(
        '/news-feed',
        {
          limit: String(NEWS_FEED_PAGE_SIZE),
          offset: String(offset),
          ...(beforeId === undefined ? {} : { before_id: String(beforeId) }),
          ...(project ? { project } : {}),
        },
        10_000,
        'Loading updates timed out. Retry to reload the news feed.',
      ),
    post: (body: NewsFeedInput) =>
      post<NewsFeedUpdate>(
        '/news-feed',
        body,
        10_000,
        'Posting timed out. Retry this unchanged draft to confirm publication.',
      ),
  },
  chat: {
    list: (params?: ResourceListParams & { status?: 'open' | 'closed' }) =>
      get<Paginated<ChatRoom>>('/chat', {
        ...resourceListParams(params),
        ...(params?.status ? { status: params.status } : {}),
      }),
    create: (body: { topic: string; context?: string }) =>
      post<ChatRoom>('/chat', body),
    update: (id: number, body: { topic: string; context?: string }) =>
      patch<ChatRoom>(`/chat/${id}`, body),
    remove: (id: number) => del(`/chat/${id}`),
    get: (id: number, afterMessageId = 0) =>
      get<ChatRoomDetail>(`/chat/${id}`, {
        after_message_id: String(afterMessageId),
      }),
    page: (id: number, query: { beforeId?: number; offset?: number } = {}) =>
      get<ChatMessagePage>(
        `/chat/${id}/messages`,
        {
          limit: String(FEED_PAGE_SIZE),
          offset: String(query.offset ?? 0),
          ...(query.beforeId === undefined
            ? {}
            : { before_id: String(query.beforeId) }),
        },
        10_000,
        'Chat could not refresh. Retry to load messages.',
      ),
    postMessage: (id: number, body: string) =>
      post<ChatMessage>(`/chat/${id}/messages`, { body }),
    stop: (id: number) => post<ChatRoom>(`/chat/${id}/stop`, {}),
    reopen: (id: number) => post<ChatRoom>(`/chat/${id}/reopen`, {}),
    config: () => get<ChatConfig>('/chat/config'),
  },
  evalConfigs: {
    suites: {
      list: (params?: Record<string, string>) =>
        get<Paginated<EvalSuite>>('/eval-configs/suites', params),
      get: (id: number) => get<EvalSuite>(`/eval-configs/suites/${id}`),
      create: (body: Partial<EvalSuite>) =>
        post<EvalSuite>('/eval-configs/suites', body),
      update: (id: number, body: Partial<EvalSuite>) =>
        put<EvalSuite>(`/eval-configs/suites/${id}`, body),
      remove: (id: number) =>
        del<{ deleted: number }>(`/eval-configs/suites/${id}`),
    },
    scenarios: {
      list: (suiteId: number, params?: Record<string, string>) =>
        get<EvalScenario[]>(
          `/eval-configs/suites/${suiteId}/scenarios`,
          params,
        ),
      get: (id: number) => get<EvalScenario>(`/eval-configs/scenarios/${id}`),
      create: (
        suiteId: number,
        body: { name: string; prompt: string; enabled?: boolean },
      ) =>
        post<EvalScenario>(`/eval-configs/suites/${suiteId}/scenarios`, body),
      update: (id: number, body: Partial<EvalScenario>) =>
        put<EvalScenario>(`/eval-configs/scenarios/${id}`, body),
      remove: (id: number) =>
        del<{ deleted: number }>(`/eval-configs/scenarios/${id}`),
    },
  },
};
