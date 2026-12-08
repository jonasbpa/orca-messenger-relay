import { z } from 'zod';

/**
 * Questions the bot asks on Telegram with inline buttons or a native poll, and the answers the
 * owner gives by tapping or voting. Pure: the keyboard, the callback data, the edited text and
 * the webhook answer are built here; storage and Bot API calls live in the services.
 */

export interface ButtonOption {
  label: string;
  recommended: boolean;
}

export interface ButtonQuestion {
  /** The question; a single question may leave it out (the message text asks it). */
  text?: string;
  options: ButtonOption[];
}

export interface ButtonSpec {
  questions: ButtonQuestion[];
  /** Label of the button that answers every open question with its recommended option. */
  allLabel?: string;
}

/** Chosen option index per question; null while the question is open. */
export type Answers = (number | null)[];

/** One answered question, as the webhook receives it in `answers`. */
export interface Answer {
  type: 'button' | 'poll';
  /** The question text (the message text for a single question without its own). */
  question: string;
  /** Which question of the message (0-based; always 0 for a poll). */
  questionIndex: number;
  /** Chosen option labels (one for a button, one or more for a poll). */
  options: string[];
  optionIndexes: number[];
  /** Buttons: whether the chosen option was the recommended one. */
  recommended?: boolean;
  /** Buttons: answered through the "all recommended" button. */
  all?: boolean;
}

export const DEFAULT_ALL_LABEL = 'All recommended';
export const MAX_QUESTIONS = 8;
export const MAX_OPTIONS = 10;
const MAX_LABEL = 60;
/** Telegram's limit for a poll question. */
export const MAX_POLL_QUESTION = 300;

const optionSchema = z.union([
  z
    .string()
    .trim()
    .min(1)
    .max(MAX_LABEL + 1),
  z.object({
    label: z.string().trim().min(1).max(MAX_LABEL),
    recommended: z.boolean().optional(),
  }),
]);

const questionSchema = z.object({
  text: z.string().trim().min(1).max(1000).optional(),
  question: z.string().trim().min(1).max(1000).optional(),
  options: z.array(optionSchema).min(1).max(MAX_OPTIONS),
});

const structuredSchema = z.object({
  questions: z.union([z.string().min(1).max(10_000), z.array(questionSchema).min(1)]),
  allRecommended: z.boolean().optional(),
  allLabel: z.string().trim().min(1).max(MAX_LABEL).optional(),
});

/** What `/internal/send` accepts as `buttons`: the short form, JSON, or the structured object. */
export const buttonsInputSchema = z.union([
  z.string().min(1).max(10_000),
  z.array(questionSchema).min(1),
  structuredSchema,
]);

export type ButtonsInput = z.infer<typeof buttonsInputSchema>;

/**
 * Turns `buttons` into a spec, or throws with a message for the caller. Strings are JSON
 * (starting with `{` or `[`) or the short form `Question 1:opt A|opt B*;Question 2:Yes*|No`
 * (`*` marks the recommended option; a single question may be just `opt A|opt B`).
 * `defaultAllLabel` labels the answer-all button when the input asks for one without a label.
 */
export function parseButtons(
  input: ButtonsInput,
  defaultAllLabel: string = DEFAULT_ALL_LABEL,
): ButtonSpec {
  let allRecommended = false;
  let allLabel: string | undefined;
  let raw: unknown = input;
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const outer = structuredSchema.parse(raw);
    allRecommended = outer.allRecommended ?? false;
    allLabel = outer.allLabel;
    raw = outer.questions;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      const inner = structuredSchema.parse(JSON.parse(trimmed));
      allRecommended ||= inner.allRecommended ?? false;
      allLabel ??= inner.allLabel;
      raw = typeof inner.questions === 'string' ? shortForm(inner.questions) : inner.questions;
    } else if (trimmed.startsWith('[')) {
      raw = JSON.parse(trimmed);
    } else {
      raw = shortForm(trimmed);
    }
  }
  const questions = z.array(questionSchema).min(1).max(MAX_QUESTIONS).parse(raw);
  const spec: ButtonSpec = {
    questions: questions.map((q) => {
      const text = q.text ?? q.question;
      return {
        ...(text ? { text } : {}),
        options: q.options.map((o) =>
          typeof o === 'string'
            ? { label: o.replace(/\*$/, '').trim(), recommended: o.endsWith('*') }
            : { label: o.label, recommended: o.recommended ?? false },
        ),
      };
    }),
  };
  for (const [i, q] of spec.questions.entries()) {
    if (q.options.some((o) => !o.label || o.label.length > MAX_LABEL)) {
      throw new Error(`question ${i + 1}: option labels must be 1-${MAX_LABEL} characters`);
    }
    if (spec.questions.length > 1 && !q.text) throw new Error(`question ${i + 1} has no text`);
  }
  if (allRecommended) {
    const missing = spec.questions.findIndex((q) => !q.options.some((o) => o.recommended));
    if (missing >= 0) {
      throw new Error(`allRecommended: question ${missing + 1} has no recommended option`);
    }
    spec.allLabel = allLabel ?? defaultAllLabel;
  }
  return spec;
}

/** `Q1:a|b*;Q2:c|d` → questions. The question ends at the last `:` before the first `|`. */
function shortForm(text: string): { text?: string; options: string[] }[] {
  return text
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const bar = part.indexOf('|');
      const colon = part.lastIndexOf(':', bar < 0 ? part.length : bar);
      const question = colon >= 0 ? part.slice(0, colon).trim() : '';
      const options = (colon >= 0 ? part.slice(colon + 1) : part)
        .split('|')
        .map((o) => o.trim())
        .filter(Boolean);
      return { ...(question ? { text: question } : {}), options };
    });
}

/**
 * Text of a button message: the bot's text, then the questions (numbered when several) so each
 * block of buttons has its question on screen. A question already in the text is not repeated.
 */
export function questionsText(spec: ButtonSpec, text = ''): string {
  const intro = text.trim();
  const listed =
    spec.questions.length === 1
      ? (spec.questions[0]!.text ?? '')
      : spec.questions.map((q, i) => `${i + 1}. ${q.text ?? ''}`).join('\n');
  if (!intro) return listed || 'Choose an option:';
  if (!listed || intro.includes(listed)) return text;
  return `${text.trimEnd()}\n\n${listed}`;
}

export function initialAnswers(spec: ButtonSpec): Answers {
  return spec.questions.map(() => null);
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

const ALL_DATA = 'a:all';
const ROW_MAX_BUTTONS = 4;
const ROW_MAX_CHARS = 36;

/** Button label: numbered when the message has several questions, a star on the recommended. */
function buttonLabel(spec: ButtonSpec, q: number, option: ButtonOption): string {
  const prefix = spec.questions.length > 1 ? `${q + 1}·` : '';
  return `${prefix}${option.label}${option.recommended ? ' ⭐' : ''}`;
}

/** Inline keyboard for the open questions (one block of rows each); empty once all are answered. */
export function keyboard(spec: ButtonSpec, answers: Answers): InlineButton[][] {
  const rows: InlineButton[][] = [];
  spec.questions.forEach((question, q) => {
    if (answers[q] !== null && answers[q] !== undefined) return;
    let row: InlineButton[] = [];
    let chars = 0;
    question.options.forEach((option, o) => {
      const text = buttonLabel(spec, q, option);
      if (row.length && (row.length >= ROW_MAX_BUTTONS || chars + text.length > ROW_MAX_CHARS)) {
        rows.push(row);
        row = [];
        chars = 0;
      }
      row.push({ text, callback_data: `a:${q}:${o}` });
      chars += text.length;
    });
    if (row.length) rows.push(row);
  });
  const open = answers.filter((a) => a === null).length;
  if (rows.length && spec.allLabel && open > 1) {
    rows.push([{ text: `⭐ ${spec.allLabel}`, callback_data: ALL_DATA }]);
  }
  return rows;
}

/**
 * Applies a tap. Returns the new answers and what was answered by it, or undefined when the tap
 * answers nothing (unknown data, question already answered).
 */
export function applyTap(
  spec: ButtonSpec,
  answers: Answers,
  data: string,
  messageText: string,
): { answers: Answers; answered: Answer[] } | undefined {
  const next = [...answers];
  const answered: Answer[] = [];
  const answer = (q: number, o: number, all: boolean) => {
    const option = spec.questions[q]!.options[o]!;
    next[q] = o;
    answered.push({
      type: 'button',
      question: spec.questions[q]!.text ?? messageText,
      questionIndex: q,
      options: [option.label],
      optionIndexes: [o],
      recommended: option.recommended,
      ...(all ? { all: true } : {}),
    });
  };
  if (data === ALL_DATA) {
    if (!spec.allLabel) return undefined;
    spec.questions.forEach((question, q) => {
      if (next[q] !== null) return;
      const o = question.options.findIndex((opt) => opt.recommended);
      if (o >= 0) answer(q, o, true);
    });
  } else {
    const m = /^a:(\d+):(\d+)$/.exec(data);
    if (!m) return undefined;
    const q = Number(m[1]);
    const o = Number(m[2]);
    if (!spec.questions[q]?.options[o] || next[q] !== null) return undefined;
    answer(q, o, false);
  }
  return answered.length ? { answers: next, answered } : undefined;
}

/** The message text after answers: the original plus a ✅ line per answered question. */
export function answeredText(text: string, spec: ButtonSpec, answers: Answers): string {
  const lines = spec.questions.flatMap((question, q) => {
    const o = answers[q];
    if (o === null || o === undefined) return [];
    const label = question.options[o]?.label ?? '?';
    return [spec.questions.length > 1 ? `✅ ${q + 1} · ${label}` : `✅ ${label}`];
  });
  return lines.length ? `${text}\n\n${lines.join('\n')}` : text;
}

/** Webhook `text` for answers: the label alone for a single question, else one line each. */
export function answersText(
  spec: { questions: unknown[] } | undefined,
  answered: Answer[],
): string {
  if (answered.length === 1 && (!spec || spec.questions.length === 1)) {
    return answered[0]!.options.join(', ');
  }
  return answered
    .map((a) => `${a.questionIndex + 1}. ${a.question}: ${a.options.join(', ')}`)
    .join('\n');
}

/** A poll vote as an answer; undefined for a retracted vote (no options). */
export function pollAnswer(
  question: string,
  options: string[],
  optionIds: number[],
): Answer | undefined {
  const ids = optionIds.filter((i) => options[i] !== undefined);
  if (!ids.length) return undefined;
  return {
    type: 'poll',
    question,
    questionIndex: 0,
    options: ids.map((i) => options[i]!),
    optionIndexes: ids,
  };
}
