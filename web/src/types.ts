export type ProviderType = 'line' | 'gmail' | 'slack' | 'discord' | 'other';
export type ConnectorStatus = 'running' | 'delayed' | 'stopped' | 'reconnect_required';
export type UserMessageStatus = 'inbox' | 'action_required' | 'snoozed' | 'done';
export type InboxTab = 'all' | 'important' | 'action_required' | 'snoozed' | 'done';

export interface MessageCounts {
  all: number;
  important: number;
  action_required: number;
  snoozed: number;
  done: number;
}

export interface Connector {
  id: string;
  provider: ProviderType;
  account_label: string;
  ingest_method: 'windows_os_notification' | 'gmail_api' | 'official_api';
  scope_description: string;
  status: ConnectorStatus;
  status_reason: string;
  cursor: string | null;
  last_sync_at: string | null;
  last_heartbeat_at: string | null;
  gap_start_at: string | null;
  gap_end_at: string | null;
  ai_enabled: number;
  allowed_ai_providers: string[];
  enabled: number;
  updated_at: string;
}

export interface AiDeadline {
  raw_text: string;
  resolved_iso: string | null;
  needs_confirmation: boolean;
  reason: string;
}

export interface AiStepResult {
  id: string;
  role: 'triage' | 'organize' | 'verify';
  provider: string;
  model: string;
  attempt_no: number;
  status: 'completed' | 'failed' | 'skipped';
  input_ref: string;
  output: Record<string, unknown> | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  is_live_api: number;
  error_code: string | null;
  created_at: string;
}

export interface AiJobSummary {
  triage: {
    important_candidate: boolean;
    importance_reason: string;
    needs_action: boolean;
    one_line_summary: string;
    ambiguities: string[];
  } | null;
  organize: {
    summary: string;
    requests: string[];
    deadlines: AiDeadline[];
    next_actions: string[];
    reply_draft: string;
    decisions: string[];
  } | null;
  verify: {
    verified: boolean;
    issues: string[];
    uncertain_items: Array<{ field: string; note: string; evidence: string }>;
    corrected_deadlines: AiDeadline[];
  } | null;
  partialReason?: string;
}

export interface AiJob {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'blocked' | 'failed';
  status_reason: string;
  total_api_calls: number;
  estimated_cost_usd: number;
  actual_cost_usd: number;
  cost_mode: 'actual' | 'estimated';
  summary: AiJobSummary | null;
  steps?: AiStepResult[];
  updated_at: string;
}

export interface MessageItem {
  id: string;
  connector_id: string;
  project_id?: string | null;
  provider: ProviderType;
  account_label: string;
  ai_enabled: number;
  connector_status: ConnectorStatus;
  sender_name: string;
  conversation_name: string;
  body: string;
  capture_scope: 'full_body' | 'notification_preview' | 'truncated_body';
  source_link: string | null;
  source_link_hint: string;
  occurred_at: string;
  ingested_at: string;
  content_version: number;
  user_status: UserMessageStatus;
  snooze_until: string | null;
  manual_important: number | null;
  rule_important: number;
  rule_reason: string;
  ai_important: number;
  ai_important_reason: string;
  state_version: number;
  effective_important: boolean;
  importance_source: 'manual' | 'manual_off' | 'rule' | 'ai' | 'none';
  importance_reason: string;
  latest_ai_job?: AiJob | null;
  ai_jobs?: AiJob[];
}

export interface ImportanceRule {
  id: string;
  rule_type: 'sender' | 'group' | 'mention';
  pattern: string;
  label: string;
  enabled: number;
}

export interface ConsultTurn {
  id: string;
  thread_id: string;
  role: 'user' | 'assistant';
  content: string;
  ai_job_id: string | null;
  ai_job?: AiJob | null;
  created_at: string;
}

export interface ConsultThread {
  id: string;
  title: string;
  project_id?: string | null;
  referenced_message_ids: string[];
  decisions: string[];
  created_at: string;
  updated_at: string;
  turns?: ConsultTurn[];
}

export interface Project {
  id: string;
  user_id: string;
  name: string;
  description: string;
  color: string;
  icon: string;
  status: 'active' | 'archived';
  created_at: number;
  updated_at: number;
  open_task_count?: number;
  pending_task_count?: number;
  message_count?: number;
  unread_message_count?: number;
  last_ai_run_at?: string | null;
}

export interface TaskItem {
  id: string;
  user_id: string;
  project_id: string | null;
  title: string;
  detail: string;
  assignee_type: 'human' | 'ai';
  assignee_label: string;
  due_at: number | null;
  status: 'todo' | 'doing' | 'done';
  approval_status: 'approved' | 'pending' | 'rejected';
  source_message_id: string | null;
  created_by: 'user' | 'ai';
  created_at: number;
  updated_at: number;
}

export interface UserProfile {
  id: string;
  display_name: string;
  timezone: string;
  ai_third_party_consent: number;
  job_budget_usd: number;
  monthly_budget_usd: number;
  monthly_spend_usd: number;
}
