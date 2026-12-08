import { describe, expect, it } from 'vitest';
import {
  answeredText,
  answersText,
  applyTap,
  initialAnswers,
  keyboard,
  parseButtons,
  pollAnswer,
  questionsText,
} from './questions.js';

describe('parseButtons', () => {
  it('reads the short form, with * marking the recommended option', () => {
    expect(parseButtons('Merge PR #12?:Yes, merge*|No;Deploy:now|later*')).toEqual({
      questions: [
        {
          text: 'Merge PR #12?',
          options: [
            { label: 'Yes, merge', recommended: true },
            { label: 'No', recommended: false },
          ],
        },
        {
          text: 'Deploy',
          options: [
            { label: 'now', recommended: false },
            { label: 'later', recommended: true },
          ],
        },
      ],
    });
  });

  it('takes a single question as bare options', () => {
    expect(parseButtons('A|B*')).toEqual({
      questions: [
        {
          options: [
            { label: 'A', recommended: false },
            { label: 'B', recommended: true },
          ],
        },
      ],
    });
  });

  it('splits the question at the last colon before the options', () => {
    expect(parseButtons('Time: which?:10h|11h').questions[0]!.text).toBe('Time: which?');
  });

  it('reads JSON arrays, JSON objects and structured input', () => {
    const fromArray = parseButtons('[{"text":"Q","options":["a*","b"]}]');
    expect(fromArray.questions[0]).toEqual({
      text: 'Q',
      options: [
        { label: 'a', recommended: true },
        { label: 'b', recommended: false },
      ],
    });
    const fromObject = parseButtons(
      '{"questions":[{"question":"Q1","options":[{"label":"x","recommended":true}]},{"text":"Q2","options":["y*"]}],"allRecommended":true}',
    );
    expect(fromObject.allLabel).toBe('All recommended');
    expect(fromObject.questions[0]!.text).toBe('Q1');
    expect(parseButtons({ questions: 'Q1:a*|b;Q2:c*', allRecommended: true }).allLabel).toBe(
      'All recommended',
    );
  });

  it('rejects unusable input', () => {
    expect(() => parseButtons('Q1:a|b;c|d')).toThrow(/question 2 has no text/);
    expect(() => parseButtons({ questions: 'Q1:a*|b;Q2:c|d', allRecommended: true })).toThrow(
      /question 2 has no recommended/,
    );
    expect(() => parseButtons('[]')).toThrow();
    expect(() => parseButtons('{not json')).toThrow();
  });
});

describe('keyboard and taps', () => {
  const spec = parseButtons({
    questions: 'Merge?:Yes*|No;Deploy?:Now|Later*',
    allRecommended: true,
  });

  it('numbers labels per question, stars the recommended and adds the all button', () => {
    expect(keyboard(spec, initialAnswers(spec))).toEqual([
      [
        { text: '1·Yes ⭐', callback_data: 'a:0:0' },
        { text: '1·No', callback_data: 'a:0:1' },
      ],
      [
        { text: '2·Now', callback_data: 'a:1:0' },
        { text: '2·Later ⭐', callback_data: 'a:1:1' },
      ],
      [{ text: '⭐ All recommended', callback_data: 'a:all' }],
    ]);
  });

  it('answers questions one at a time and keeps the rest open', () => {
    const first = applyTap(spec, initialAnswers(spec), 'a:1:0', 'msg')!;
    expect(first.answers).toEqual([null, 0]);
    expect(first.answered).toEqual([
      {
        type: 'button',
        question: 'Deploy?',
        questionIndex: 1,
        options: ['Now'],
        optionIndexes: [0],
        recommended: false,
      },
    ]);
    // One question left: its row only, no "all" button.
    expect(keyboard(spec, first.answers)).toEqual([
      [
        { text: '1·Yes ⭐', callback_data: 'a:0:0' },
        { text: '1·No', callback_data: 'a:0:1' },
      ],
    ]);
    expect(applyTap(spec, first.answers, 'a:1:1', 'msg')).toBeUndefined();
    const second = applyTap(spec, first.answers, 'a:0:1', 'msg')!;
    expect(keyboard(spec, second.answers)).toEqual([]);
    expect(answeredText('Questions', spec, second.answers)).toBe(
      'Questions\n\n✅ 1 · No\n✅ 2 · Now',
    );
  });

  it('answers every open question with its recommended option', () => {
    const tap = applyTap(spec, initialAnswers(spec), 'a:all', 'msg')!;
    expect(tap.answers).toEqual([0, 1]);
    expect(tap.answered.map((a) => [a.options[0], a.all])).toEqual([
      ['Yes', true],
      ['Later', true],
    ]);
    expect(answersText(spec, tap.answered)).toBe('1. Merge?: Yes\n2. Deploy?: Later');
  });

  it('ignores unknown data', () => {
    expect(applyTap(spec, initialAnswers(spec), 'a:5:0', 'msg')).toBeUndefined();
    expect(applyTap(spec, initialAnswers(spec), 'x', 'msg')).toBeUndefined();
    const noAll = parseButtons('A|B');
    expect(applyTap(noAll, initialAnswers(noAll), 'a:all', 'msg')).toBeUndefined();
  });

  it('uses the message text for a single question without its own', () => {
    const single = parseButtons('Yes, merge*|No');
    const tap = applyTap(single, initialAnswers(single), 'a:0:0', 'Merge PR #12?')!;
    expect(tap.answered[0]!.question).toBe('Merge PR #12?');
    expect(answersText(single, tap.answered)).toBe('Yes, merge');
    expect(answeredText('Merge PR #12?', single, tap.answers)).toBe(
      'Merge PR #12?\n\n✅ Yes, merge',
    );
    expect(keyboard(single, initialAnswers(single))).toEqual([
      [
        { text: 'Yes, merge ⭐', callback_data: 'a:0:0' },
        { text: 'No', callback_data: 'a:0:1' },
      ],
    ]);
  });

  it('wraps long rows', () => {
    const wide = parseButtons(
      'Q:' + ['alpha one', 'bravo two', 'charlie three', 'delta four', 'echo'].join('|'),
    );
    const rows = keyboard(wide, initialAnswers(wide));
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.flat()).toHaveLength(5);
  });

  it('builds message text from the questions', () => {
    expect(questionsText(spec)).toBe('1. Merge?\n2. Deploy?');
    expect(questionsText(parseButtons('Q?:a|b'))).toBe('Q?');
    expect(questionsText(parseButtons('a|b'))).toBe('Choose an option:');
    expect(questionsText(spec, 'Duas perguntas')).toBe('Duas perguntas\n\n1. Merge?\n2. Deploy?');
    expect(questionsText(parseButtons('a|b'), 'Merge?')).toBe('Merge?');
    expect(questionsText(parseButtons('Merge?:a|b'), 'Merge?')).toBe('Merge?');
    expect(questionsText(parseButtons('Merge?:a|b'), 'PR #12 is green.')).toBe(
      'PR #12 is green.\n\nMerge?',
    );
  });
});

describe('pollAnswer', () => {
  it('maps option ids to labels and ignores a retracted vote', () => {
    expect(pollAnswer('Where?', ['a', 'b', 'c'], [0, 2])).toEqual({
      type: 'poll',
      question: 'Where?',
      questionIndex: 0,
      options: ['a', 'c'],
      optionIndexes: [0, 2],
    });
    expect(pollAnswer('Where?', ['a'], [])).toBeUndefined();
    expect(answersText(undefined, [pollAnswer('Q', ['a', 'b'], [0, 1])!])).toBe('a, b');
  });
});
