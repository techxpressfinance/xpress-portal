import { useEffect, useState } from 'react';
import api from '../../api/client';
import { useToast } from '../Toast';
import { getErrorMessage } from '../../lib/utils';
import { Button, Card } from '../ui';
import { EntityProfilePrint, PersonProfilePrint } from '../print/ApplicationPrint';
import type { PrintProfiles } from '../../types';

/** The people (and entity) on an application, read-only — for referrers, who
 *  can see a client's profile but not change it, and only the parts the broker
 *  sent the client (the server leaves the rest out). Laid out like the
 *  application PDF, on a white sheet. */
export default function ProfilesReadOnly({ applicationId, invite }: {
  applicationId: string;
  /** The client's email, when the referrer may send them their form link. */
  invite?: string | null;
}) {
  const { toast } = useToast();
  const [sending, setSending] = useState(false);
  const sendForm = async () => {
    if (!invite) return;
    setSending(true);
    try {
      await api.post(`/applications/${applicationId}/client-invite`, { email: invite, portal_url: window.location.origin });
      toast(`Sent ${invite} a link to fill in their details`, 'success');
    } catch (err) {
      toast(getErrorMessage(err, 'Could not send the link'), 'error');
    } finally {
      setSending(false);
    }
  };
  const [data, setData] = useState<PrintProfiles | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api.get<PrintProfiles>(`/applications/${applicationId}/people-profiles`)
      .then(({ data: d }) => { if (active) setData(d); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [applicationId]);

  if (failed) return null;
  if (!data) return <Card><p className="text-sm text-muted-foreground">Loading the client&rsquo;s details…</p></Card>;
  const empty = !data.entity && data.people.length === 0;
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-foreground">Client details</h2>
        {invite && <Button variant="secondary" size="sm" loading={sending} onClick={sendForm}>Send the client their form</Button>}
      </div>
      <p className="text-[13px] text-muted-foreground mt-0.5 mb-4">
        What the client has filled in on their profile. Only they (or our team) can change it.
      </p>
      {empty ? (
        <p className="text-sm text-muted-foreground">Nothing filled in yet — the client completes this through their link.</p>
      ) : (
        <div className="rounded-xl border border-border px-5 pb-5" style={{ background: '#fff', color: '#111' }}>
          {data.entity && <EntityProfilePrint entity={data.entity} />}
          {data.people.map((p) => <PersonProfilePrint key={p.contact_id} person={p} />)}
        </div>
      )}
    </Card>
  );
}
