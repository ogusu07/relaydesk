/**
 * 仕様 3.1 / 3.3:
 * 役割（仕分け・整理/下書き・確認）ごとの JSON Schema 定義と検証器
 */

export const TRIAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['important_candidate', 'importance_reason', 'needs_action', 'one_line_summary', 'ambiguities'],
  properties: {
    important_candidate: { type: 'boolean' },
    importance_reason: { type: 'string' },
    needs_action: { type: 'boolean' },
    one_line_summary: { type: 'string' },
    ambiguities: { type: 'array', items: { type: 'string' } },
  },
};

export const ORGANIZE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'requests', 'deadlines', 'next_actions', 'reply_draft', 'decisions'],
  properties: {
    summary: { type: 'string' },
    requests: { type: 'array', items: { type: 'string' } },
    deadlines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['raw_text', 'resolved_iso', 'needs_confirmation', 'reason'],
        properties: {
          raw_text: { type: 'string' },
          resolved_iso: { type: ['string', 'null'] },
          needs_confirmation: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
    },
    next_actions: { type: 'array', items: { type: 'string' } },
    reply_draft: { type: 'string' },
    decisions: { type: 'array', items: { type: 'string' } },
  },
};

export const VERIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verified', 'issues', 'uncertain_items', 'corrected_deadlines'],
  properties: {
    verified: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'string' } },
    uncertain_items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'note', 'evidence'],
        properties: {
          field: { type: 'string' },
          note: { type: 'string' },
          evidence: { type: 'string' },
        },
      },
    },
    corrected_deadlines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['raw_text', 'resolved_iso', 'needs_confirmation', 'reason'],
        properties: {
          raw_text: { type: 'string' },
          resolved_iso: { type: ['string', 'null'] },
          needs_confirmation: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
    },
  },
};

export function validateStepOutput(role, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, error: 'not_an_object' };
  }
  const schema = role === 'triage' ? TRIAGE_SCHEMA : role === 'organize' ? ORGANIZE_SCHEMA : VERIFY_SCHEMA;
  for (const key of schema.required) {
    if (!(key in data)) {
      return { valid: false, error: `missing_required_${key}` };
    }
  }
  if (role === 'triage') {
    if (typeof data.important_candidate !== 'boolean' || typeof data.needs_action !== 'boolean') {
      return { valid: false, error: 'invalid_triage_types' };
    }
    if (!Array.isArray(data.ambiguities)) return { valid: false, error: 'invalid_ambiguities' };
  } else if (role === 'organize') {
    if (
      typeof data.summary !== 'string' ||
      !Array.isArray(data.requests) ||
      !Array.isArray(data.deadlines) ||
      !Array.isArray(data.next_actions)
    ) {
      return { valid: false, error: 'invalid_organize_types' };
    }
  } else if (role === 'verify') {
    if (typeof data.verified !== 'boolean' || !Array.isArray(data.issues) || !Array.isArray(data.uncertain_items)) {
      return { valid: false, error: 'invalid_verify_types' };
    }
  }
  return { valid: true };
}
