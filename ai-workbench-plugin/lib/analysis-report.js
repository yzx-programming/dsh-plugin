export const REPORT_TOOL = 'ai_workbench_report';

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) {
    throw new Error('分析报告包含无效字段');
  }
}
function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('分析报告文本为空或过长');
  return value.trim();
}
function list(value, map) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) throw new Error('分析报告列表最多 10 项');
  return value.map(map);
}
export function normalizeReport(value) {
  fields(value, ['conclusion', 'evidence', 'questions']);
  return {
    conclusion: text(value.conclusion, 2000),
    evidence: list(value.evidence, row => {
      fields(row, ['claim', 'source']);
      return { claim: text(row.claim, 1000), source: text(row.source, 1000) };
    }),
    questions: list(value.questions, row => {
      fields(row, ['question', 'blocking']);
      if (row.blocking !== undefined && typeof row.blocking !== 'boolean') throw new Error('blocking 必须为布尔值');
      return { question: text(row.question, 1000), blocking: row.blocking === true };
    }),
  };
}

export function createReportCapture() {
  let pending = new Map();
  let active = false;
  let report = null;
  return {
    get report() { return report; },
    accept(event) {
      const data = event.data || {};
      if (event.type === 'turn/start') { active = true; pending.clear(); report = null; return; }
      if (event.type === 'turn/end') { active = false; pending.clear(); return; }
      if (!active) return;
      if (event.type === 'tool/call' && data.name === REPORT_TOOL && data.callId && pending.size < 20) {
        try {
          const args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
          pending.set(data.callId, normalizeReport(args));
        } catch { /* Invalid arguments cannot produce a stored report. */ }
      }
      if (event.type === 'tool/result') {
        const msg = data.message || {};
        const id = msg.toolCallId || msg.source?.callId;
        const candidate = pending.get(id);
        pending.delete(id);
        if (candidate && !msg.isError && !data.meta?.isError && data.meta?.status !== 'error' && !data.meta?.error) report = candidate;
      }
    },
  };
}

const strings = maxLength => ({ type: 'string', minLength: 1, maxLength });
const object = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });
const entries = items => ({ type: 'array', maxItems: 10, items });
export const reportTool = {
  name: REPORT_TOOL,
  description: '分析结束时回传结论、可引用的证据和待确认问题。只保存工作台结果，不确认完成或发送消息。',
  parameters: object({
    conclusion: strings(2000),
    evidence: entries(object({ claim: strings(1000), source: strings(1000) }, ['claim', 'source'])),
    questions: entries(object({ question: strings(1000), blocking: { type: 'boolean' } }, ['question'])),
  }, ['conclusion']),
  output: {
    schema: object({ accepted: { type: 'boolean' } }, ['accepted']),
    render: () => [{ type: 'text', text: '报告格式已校验' }],
  },
  async execute(args) {
    normalizeReport(args);
    return { accepted: true };
  },
};
