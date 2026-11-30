import { useEffect, useState, type ReactNode } from 'react';
import api from '../../api/client';
import { useToast } from '../Toast';
import { Button, Card } from '../ui';
import { getErrorMessage } from '../../lib/utils';
import { PersonAddressPanel, PersonEmploymentPanel } from './PersonHistory';
import {
  ExpensesPanel, IncomePanel, LandlordPanel, PersonAccountantPanel, PersonalDetailsPanel, ReferencesPanel,
} from './PersonDetails';
import FinancialPositionSection from './FinancialPositionSection';
import type { ContactBasics, ContactProfile } from '../../types';

/** The contact fields the board shows (a Contact or ContactDetail). */
export interface ProfilePerson {
  id: string;
  first_name: string;
  middle_name?: string | null;
  last_name: string;
  email: string | null;
  phone: string | null;
  date_of_birth: string | null;
  drivers_license_number: string | null;
  address: string | null;
  suburb: string | null;
  state: string | null;
  postcode: string | null;
  notes?: string | null;
}

/**
 * Everything lenders ask about one person, kept on their contact profile and
 * reused by every loan: personal details, address and employment history,
 * references, income, expenses, landlord, accountant and the statement of
 * financial position. Used on the contact page and on each application.
 *
 * With `applicationId`, offers to copy what the person gave on that
 * application's (older) form into the empty parts of the profile.
 */
export default function PersonProfileBoard({ person, applicationId, header, onAddressChanged }: {
  person: ProfilePerson;
  applicationId?: string;
  header?: ReactNode;
  /** The contact's own fields changed here — its name and details, or its
   *  address (a saved history moves it to the current row). */
  onAddressChanged?: (a: Partial<ProfilePerson>) => void;
}) {
  const { toast } = useToast();
  const base = `/contacts/${person.id}`;
  const [profile, setProfile] = useState<ContactProfile | null>(null);
  const [failed, setFailed] = useState(false);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    let active = true;
    setProfile(null);
    setFailed(false);
    api.get<ContactProfile>(`${base}/profile`)
      .then(({ data }) => { if (active) setProfile(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [base]);

  const saved = (p: ContactProfile) => {
    setProfile(p);
    const current = p.addresses.find((a) => !a.to_month);
    const b: ContactBasics = p.basics;
    onAddressChanged?.({
      first_name: b.first_name, middle_name: b.middle_name, last_name: b.last_name, email: b.email, phone: b.phone,
      date_of_birth: b.date_of_birth, drivers_license_number: b.drivers_license_number,
      ...(current ? { address: current.address, suburb: current.suburb, state: current.state, postcode: current.postcode } : {}),
    });
  };

  const importFromApplication = async () => {
    if (!applicationId) return;
    setImporting(true);
    try {
      const { data } = await api.post<{ profile: ContactProfile; imported: string[] }>(
        `/contacts/${person.id}/import-from-application/${applicationId}`,
      );
      saved(data.profile);
      toast(data.imported.length
        ? `Copied ${data.imported.length} section${data.imported.length === 1 ? '' : 's'} from this application`
        : 'Nothing to copy — the profile already has those sections, or the form had none', data.imported.length ? 'success' : 'info');
    } catch (err) {
      toast(getErrorMessage(err, 'Could not copy from the application'), 'error');
    } finally {
      setImporting(false);
    }
  };

  const name = [person.first_name, person.middle_name, person.last_name].filter(Boolean).join(' ');
  const currentAddress = [person.address, [person.suburb, person.state, person.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null;
  const legacyAddress = person.address
    ? { address: person.address, suburb: person.suburb, state: person.state, postcode: person.postcode, from_month: null, to_month: null }
    : null;

  if (failed) return <Card><p className="text-sm text-muted-foreground">Couldn&rsquo;t load {name}&rsquo;s profile.</p></Card>;

  return (
    <div className="space-y-6">
      <Card padding="none" className="overflow-hidden">
        {(header || applicationId) && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
            <div className="min-w-0">{header}</div>
            {applicationId && (
              <Button variant="secondary" size="sm" loading={importing} onClick={importFromApplication} title="Fill the empty parts of this profile from what they entered on this application's form">
                Copy from this application
              </Button>
            )}
          </div>
        )}
        <div className="grid md:grid-cols-2 divide-y md:divide-y-0 divide-border">
          <div className="divide-y divide-border md:border-r md:border-border">
            {profile ? (
              <PersonalDetailsPanel base={base} profile={profile} onSaved={saved} canEditEmail notes={person.notes} />
            ) : (
              <p className="p-5 text-sm text-muted-foreground">Loading profile…</p>
            )}
            {profile && <PersonEmploymentPanel base={base} profile={profile} onSaved={saved} />}
            {profile && <ReferencesPanel base={base} profile={profile} onSaved={saved} />}
          </div>
          <div className="divide-y divide-border">
            {profile ? (
              <>
                <PersonAddressPanel base={base} profile={profile} legacyAddress={legacyAddress} onSaved={saved} />
                <IncomePanel base={base} profile={profile} onSaved={saved} />
                <ExpensesPanel base={base} profile={profile} onSaved={saved} />
                {profile.residential_status === 'renting' && (
                  <LandlordPanel base={base} profile={profile} currentAddress={currentAddress} onSaved={saved} />
                )}
                <PersonAccountantPanel base={base} profile={profile} onSaved={saved} />
              </>
            ) : (
              <p className="p-5 text-sm text-muted-foreground">Loading profile…</p>
            )}
          </div>
        </div>
      </Card>
      {profile && <FinancialPositionSection base={base} personName={name} profile={profile} onSaved={saved} />}
    </div>
  );
}
