import { describe, expect, it } from 'vitest';
import { briefProblem, briefToDraft, draftToBrief, emptyBrief } from './brief';

describe('brief draft', () => {
  it('round-trips a brief through the editor form', () => {
    const brief = {
      ...emptyBrief('Sprout Planner'),
      oneLiner: 'Plan your garden',
      audience: ['Allotment owners', 'Balcony growers'],
      keywords: ['garden planner'],
      objections: [{ objection: 'Too pricey', answer: 'One coffee a month' }],
    };
    const draft = briefToDraft(brief);
    expect(draft.audience).toBe('Allotment owners\nBalcony growers');
    expect(draftToBrief(draft)).toEqual(brief);
  });

  it('cleans what the owner typed', () => {
    const draft = briefToDraft(emptyBrief());
    draft.name = '  Seed Swap ';
    draft.features = 'Maps\n\n Maps \nChat';
    draft.objections = [
      { objection: ' Is it safe? ', answer: ' Yes ' },
      { objection: '', answer: '' },
    ];
    const brief = draftToBrief(draft);
    expect(brief.name).toBe('Seed Swap');
    expect(brief.features).toEqual(['Maps', 'Chat']);
    expect(brief.objections).toEqual([{ objection: 'Is it safe?', answer: 'Yes' }]);
  });
});

describe('briefProblem', () => {
  it('accepts a normal brief', () => {
    expect(briefProblem(emptyBrief('x'))).toBeNull();
  });

  it('names the field that breaks a server limit', () => {
    expect(briefProblem({ ...emptyBrief(), name: 'x'.repeat(201) })).toMatch(/^Name is too long/);
    expect(briefProblem({ ...emptyBrief(), keywords: Array.from({ length: 61 }, (_, i) => `k${i}`) })).toBe('Search words: at most 60 lines.');
    expect(briefProblem({ ...emptyBrief(), proof: ['x'.repeat(1001)] })).toMatch(/^Proof: each line/);
    expect(briefProblem({ ...emptyBrief(), keywords: ['x'.repeat(101)] })).toMatch(/at most 100 characters/);
  });
});
