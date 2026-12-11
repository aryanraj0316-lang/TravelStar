import { guideIdentityIssues, guideProfileIssues, GuideFormValidationError } from '../../src/lib/guide-form-validation';

const identity = () => ({
  documentType: 'AADHAAR',
  documentNumber: '999900001234',
  consent: true,
  aadhaarMasked: true,
  document: {},
  portrait: {},
});
test('guide validation identifies missing consent without replacing it with a generic save error', () => {
  const issues = guideIdentityIssues({ ...identity(), consent: false });
  expect(issues).toEqual(['Please check the consent box to allow private identity verification.']);
  expect(new GuideFormValidationError(issues).message).toBe(issues[0]);
});
test.each([
  [{ document: null }, 'Upload a photograph of your government ID document.'],
  [{ portrait: null }, 'Upload a separate recent photograph of yourself.'],
  [{ documentNumber: '1234' }, 'Enter your full Aadhaar number using exactly 12 digits.'],
  [
    { aadhaarMasked: false },
    'Check the box confirming that the first eight digits are masked in your Aadhaar photograph.',
  ],
])('guide identity validation reports the missing requirement', (patch, expected) => {
  expect(guideIdentityIssues({ ...identity(), ...patch })).toEqual([expected]);
});
test('valid profile details are accepted and invalid fields get named guidance', () => {
  const fields = {
    experience: '0',
    places: 'Jaipur, Delhi, ',
    languages: 'Hindi, English',
    hourly: '0',
    daily: '850.50',
    license: '',
  };
  expect(guideProfileIssues(fields, true)).toEqual([]);
  expect(guideProfileIssues({ ...fields, places: '' }, true)).toEqual(['Add at least one place where you guide.']);
  expect(guideProfileIssues({ ...fields, languages: '' }, true)).toEqual(['Enter at least one language you speak.']);
  expect(guideProfileIssues({ ...fields, daily: '-1' }, true)[0]).toContain('daily rate');
  expect(guideProfileIssues({ ...fields, experience: '1.5' }, true)[0]).toContain('whole number');
});
