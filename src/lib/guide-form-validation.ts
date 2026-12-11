export class GuideFormValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(issues[0]);
    this.name = 'GuideFormValidationError';
  }
}

export function guideIdentityIssues(value: {
  documentType: string;
  documentNumber: string;
  consent: boolean;
  aadhaarMasked: boolean;
  document: unknown;
  portrait: unknown;
}): string[] {
  const issues: string[] = [];
  if (!value.consent) issues.push('Please check the consent box to allow private identity verification.');
  if (!value.documentNumber.trim()) issues.push('Enter your government ID number.');
  else if (value.documentType === 'AADHAAR' && !/^\d{12}$/.test(value.documentNumber.trim()))
    issues.push('Enter your full Aadhaar number using exactly 12 digits.');
  else if (value.documentType !== 'AADHAAR' && !/^[A-Za-z0-9 -]{4,32}$/.test(value.documentNumber.trim()))
    issues.push('Enter a valid government ID number using 4 to 32 letters, digits, spaces or hyphens.');
  if (!value.document) issues.push('Upload a photograph of your government ID document.');
  if (!value.portrait) issues.push('Upload a separate recent photograph of yourself.');
  if (value.documentType === 'AADHAAR' && !value.aadhaarMasked)
    issues.push('Check the box confirming that the first eight digits are masked in your Aadhaar photograph.');
  return issues;
}

export function guideProfileIssues(
  fields: {
    experience: string;
    places: string;
    languages: string;
    hourly: string;
    daily: string;
    license: string;
  },
  applying: boolean,
): string[] {
  const issues: string[] = [];
  if (
    !fields.experience.trim() ||
    !Number.isInteger(Number(fields.experience)) ||
    Number(fields.experience) < 0 ||
    Number(fields.experience) > 80
  )
    issues.push('Enter your experience as a whole number between 0 and 80 years.');
  const places = fields.places
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (!places.length) issues.push('Add at least one place where you guide.');
  else if (places.length > 50 || places.some((v) => v.length > 120))
    issues.push('Add up to 50 places, with no more than 120 characters per place.');
  const languages = fields.languages
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (!languages.length) issues.push('Enter at least one language you speak.');
  else if (languages.length > 20 || languages.some((v) => v.length > 80))
    issues.push('Add up to 20 languages, with no more than 80 characters per language.');
  for (const [name, rate] of [
    ['hourly', fields.hourly],
    ['daily', fields.daily],
  ]) {
    if (!/^\d+(?:\.\d{1,2})?$/.test(rate.trim()) || Number(rate) > 10_000_000)
      issues.push(`Enter a valid ${name} rate from 0 to 10,000,000 rupees, with at most two decimal places.`);
  }
  if (applying && fields.license.trim() && (fields.license.trim().length < 4 || fields.license.trim().length > 64))
    issues.push('Your optional licence number must contain 4 to 64 characters, or leave it blank.');
  return issues;
}
