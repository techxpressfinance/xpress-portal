// Labels for a person's lender profile (contacts/{id}/profile).

import type { EmploymentType, Gender, MaritalStatus, ResidentialStatus } from '../types';

export const RESIDENTIAL_LABELS: Record<ResidentialStatus, string> = {
  own_outright: 'Owns outright',
  mortgage: 'Owns with a mortgage',
  renting: 'Renting',
  boarding: 'Boarding',
  with_parents: 'Living with parents / family',
  other: 'Other',
};

export const EMPLOYMENT_LABELS: Record<EmploymentType, string> = {
  full_time: 'Full time',
  part_time: 'Part time',
  casual: 'Casual',
  contract: 'Contract',
  self_employed: 'Self-employed',
  unemployed: 'Not working',
  retired: 'Retired',
  other: 'Other',
};

export const GENDER_LABELS: Record<Gender, string> = {
  male: 'Male', female: 'Female', other: 'Other', not_stated: 'Prefer not to say',
};

export const MARITAL_LABELS: Record<MaritalStatus, string> = {
  single: 'Single', married: 'Married', de_facto: 'De facto', separated: 'Separated', divorced: 'Divorced', widowed: 'Widowed',
};
