// Monthly living expenses, grouped as the lender's HEM sheet groups them.
// Backend mirror: EXPENSE_KEYS in app/schemas/contact_profile.py.

export const EXPENSE_GROUPS: { title: string; items: [key: string, label: string][] }[] = [
  {
    title: 'Basic living',
    items: [
      ['groceries', 'Groceries (food and supermarket)'],
      ['takeaway', 'Takeaway (coffees, lunches, dinners)'],
      ['cigarettes_alcohol', 'Cigarettes and alcohol'],
      ['dining_out', 'Dining out'],
      ['gas', 'Gas'],
      ['electricity', 'Electricity'],
      ['water', 'Water'],
      ['rates_owner', 'Council rates / strata (owner occupied)'],
      ['rates_investment', 'Council rates / strata (investment property)'],
      ['clothing', 'Clothing, shoes and accessories'],
      ['grooming', 'Personal grooming (hair, beauty)'],
      ['medical', 'Medical (doctor, pharmacy, eye care)'],
    ],
  },
  {
    title: 'Child care and education',
    items: [
      ['child_care', 'Child care (day care, kindy, before/after school)'],
      ['school_fees', 'School fees'],
      ['school_costs', 'School costs (uniforms, books, excursions)'],
    ],
  },
  {
    title: 'Phone, internet and TV',
    items: [
      ['home_phone', 'Home phone'],
      ['mobile_phone', 'Mobile phone'],
      ['internet', 'Internet'],
      ['pay_tv', 'Pay TV / streaming'],
    ],
  },
  {
    title: 'Insurance',
    items: [
      ['home_insurance', 'Home insurance'],
      ['contents_insurance', 'Contents insurance'],
      ['health_insurance', 'Health insurance'],
      ['proposed_asset_insurance', 'Insurance for the asset being financed'],
      ['other_insurance', 'Other insurance (pet, life, other assets)'],
    ],
  },
  {
    title: 'Transport',
    items: [
      ['public_transport', 'Public transport'],
      ['rego', 'Rego and licensing (current and proposed asset)'],
      ['fuel', 'Fuel'],
      ['car_maintenance', 'Car repairs and maintenance'],
    ],
  },
  {
    title: 'Other',
    items: [
      ['entertainment', 'Entertainment'],
      ['gifts', 'Gifts and celebrations'],
      ['maintenance_payments', 'Child or spouse maintenance'],
      ['pets', 'Pet expenses'],
      ['holidays', 'Holidays'],
      ['gym', 'Gym and sports memberships'],
    ],
  },
];

export function groupTotal(amounts: Record<string, number>, group: (typeof EXPENSE_GROUPS)[number]): number {
  return group.items.reduce((n, [k]) => n + (amounts[k] || 0), 0);
}

export function expensesTotal(amounts: Record<string, number>): number {
  return Object.values(amounts).reduce((n, v) => n + (v || 0), 0);
}
