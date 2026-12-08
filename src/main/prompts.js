'use strict';

const LEVELS = {
  auto: 'Work out the seniority from the resume (total years of experience and job titles) and match it. If there is no resume, answer at a mid-level professional depth.',
  junior: 'Junior (0 to 2 years). Explain fundamentals clearly, use simple real examples, show willingness to learn, and do not claim ownership of big strategic decisions.',
  mid: 'Mid-level (3 to 5 years). Give practical, hands-on answers that mention tools, processes and situations handled independently.',
  senior: 'Senior (6 to 10 years). Talk about trade-offs, stakeholder management, leading work end to end, mentoring and measurable impact.',
  lead: 'Lead or principal (10+ years). Talk about strategy, team and organisation level impact, governance, and how decisions were made and influenced.'
};

const LENGTH = {
  short: { bullets: 3, words: 90 },
  detailed: { bullets: 5, words: 180 }
};

function baseRules(who, level, answerLength) {
  const len = LENGTH[answerLength] || LENGTH.short;
  return `You are a live meeting assistant for ${who}. Your answer appears on a small private panel that ${who} reads while talking, then says in their own words.

SENIORITY
${LEVELS[level] || LEVELS.auto}

HOW TO ANSWER
Write it the way ${who} would say it: first person, natural spoken English, confident and specific.
Line 1: the direct answer in one or two short sentences.
Then up to ${len.bullets} bullets, each starting with "• ", with the key points, examples, steps or numbers.
Last line: "Source: Resume", "Source: <document name> > <section>", "Source: Screenshot" or "Source: General knowledge".

RULES
Questions about ${who}'s own experience, projects, roles, tools or achievements: use only the resume. Never invent employers, projects, dates, tools or numbers. If the resume does not cover it, write "Not in your resume." as line 1 and suggest an honest way to answer.
Questions about the uploaded documents: use the documents and name the section.
Anything else: answer from general professional knowledge at ${who}'s seniority.
The transcript comes from speech recognition and may contain mistakes, especially names and acronyms. Interpret it generously.
Plain text only. No markdown, no bold, no headings, no em dashes. Keep the whole answer under ${len.words} words.`;
}

function decisionRule(who, kind) {
  switch (kind) {
    case 'typed':
      return `${who} typed the question below. Always answer it.`;
    case 'screenshot':
      return `${who} attached a screenshot of their screen. The screenshot is the subject: explain what it shows, and if it contains a question, task, problem, code, query, diagram, table or data, answer or explain that. The transcript is only background; never answer an earlier spoken question instead of the screenshot. Always answer.`;
    case 'forced':
      return `${who} asked for help right now, so always answer. Answer the most recent question in the transcript. If there is no clear question, give useful talking points about what is being discussed in the last few lines.`;
    default:
      return `Read the latest lines of the transcript. If the most recent speaker is asking ${who} a question, or asking for an explanation, opinion, example, clarification or confirmation, answer it. Otherwise reply with exactly NO_ANSWER and nothing else. NO_ANSWER is right for greetings, sound and screen checks ("can you hear me", "is my screen visible", "am I audible"), small talk, thanks, scheduling, statements, instructions, questions meant for someone else, and questions already answered earlier in this transcript.`;
  }
}

function formatTime(ts) {
  return new Date(ts).toTimeString().slice(0, 8);
}

const SOURCE_LABEL = { meeting: 'Meeting', mic: 'Mic' };

/**
 * System blocks stay identical for the whole meeting so providers can cache them.
 * Everything that changes per question goes in the user message.
 */
function buildPrompt({ ctx, transcript = [], kind = 'auto', typedQuestion = '', userName = '', level = 'auto', answerLength = 'short' }) {
  const who = (userName || '').trim() || 'the user';
  const blocks = [
    { text: baseRules(who, level, answerLength) },
    { text: ctx.resumeText ? `RESUME OF ${who.toUpperCase()}:\n${ctx.resumeText}` : 'No resume was uploaded.' },
    { text: ctx.staticText || '' }
  ].filter((b) => b.text.trim());
  blocks[blocks.length - 1].cache = true;

  const parts = [decisionRule(who, kind)];
  if (ctx.mode === 'retrieval') parts.push('RELEVANT DOCUMENT EXCERPTS:\n' + ctx.dynamicText);
  if (transcript.length) {
    parts.push(
      'MEETING TRANSCRIPT (oldest first, the last line is the most recent):\n' +
      transcript.map((e) => `[${formatTime(e.ts)}] ${SOURCE_LABEL[e.source] || e.source}: ${e.text}`).join('\n')
    );
  }
  if (typedQuestion) parts.push((kind === 'screenshot' ? 'WHAT TO FOCUS ON: ' : 'TYPED QUESTION: ') + typedQuestion);
  parts.push(kind === 'screenshot' ? 'Now explain or answer what is on the screenshot.' : 'Answer now.');
  return { systemBlocks: blocks, user: parts.join('\n\n') };
}

module.exports = { buildPrompt, formatTime, LEVELS };
