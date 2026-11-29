/**
 * 仕様 2.2:
 * 重要指定はユーザー設定を優先する。AIは重要度や理由を提案できる。
 * AIの推定や障害によって、手動指定の重要度や対応状況が変わることを防ぐ。
 */
export function evaluateImportanceRules(db, userId, message) {
  const rules = db
    .prepare('SELECT id, rule_type, pattern, label FROM importance_rules WHERE user_id = ? AND enabled = 1')
    .all(userId);

  const reasons = [];
  const sender = (message.senderName || '').toLowerCase();
  const conv = (message.conversationName || '').toLowerCase();
  const body = (message.body || '').toLowerCase();

  for (const rule of rules) {
    const pat = (rule.pattern || '').toLowerCase().trim();
    if (!pat) continue;

    if (rule.rule_type === 'sender' && sender.includes(pat)) {
      reasons.push(`重要送信者: ${rule.label}`);
    } else if (rule.rule_type === 'group' && conv.includes(pat)) {
      reasons.push(`重要会話: ${rule.label}`);
    } else if (rule.rule_type === 'mention' && (body.includes(pat) || conv.includes(pat))) {
      reasons.push(`メンション/キーワード一致: ${rule.label}`);
    }
  }

  return {
    isImportant: reasons.length > 0,
    reason: reasons.join(' / '),
  };
}

/**
 * 有効な重要度を算出（手動指定 > ユーザー設定ルール > AI提案）
 */
export function resolveEffectiveImportance(state) {
  if (state.manual_important === 1) {
    return { important: true, source: 'manual', reason: '手動で重要に設定' };
  }
  if (state.manual_important === 0) {
    return { important: false, source: 'manual_off', reason: '手動で重要を解除' };
  }
  if (state.rule_important === 1) {
    return { important: true, source: 'rule', reason: state.rule_reason || '重要ルールに一致' };
  }
  if (state.ai_important === 1) {
    return { important: true, source: 'ai', reason: state.ai_important_reason || 'AIが重要と提案' };
  }
  return { important: false, source: 'none', reason: '' };
}
