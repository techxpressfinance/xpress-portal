import { useEffect, useState } from 'react';
import { applicantHasSigned } from '../../lib/applicantSigned';
import { Link, useNavigate, useParams } from 'react-router-dom';
import api from '../../api/client';
import { useToast } from '../../components/Toast';
import { Breadcrumbs, Card, DetailSkeleton } from '../../components/ui';
import CompleteApplication from '../../components/apply/CompleteApplication';
import { applicantDisplayName, applicantKind } from '../../lib/applicantName';
import { LOAN_TYPE_LABELS, parseSectionKeys } from '../../lib/constants';
import type { LoanApplication } from '../../types';

/** The signed-in client completing and signing their application — their own
 *  profile, section by section (components/apply/CompleteApplication). */
export default function CompleteApplicationPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [app, setApp] = useState<LoanApplication | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    api.get<LoanApplication>(`/applications/${id}`)
      .then(({ data }) => { if (active) setApp(data); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [id]);

  if (failed) return <Card><p className="text-sm">We couldn&rsquo;t find that application. <Link className="text-primary" to="/applications">Your applications</Link></p></Card>;
  if (!app) return <DetailSkeleton blocks={3} />;

  const crumbs = <Breadcrumbs items={[{ label: 'Applications', href: '/applications' }, { label: 'Complete your application' }]} />;
  if (applicantHasSigned(app)) {
    return (
      <div className="space-y-6 max-w-3xl">
        {crumbs}
        <Card>
          <h1 className="text-lg font-semibold">Already submitted</h1>
          <p className="mt-1 text-sm text-muted-foreground">This application has been signed and sent to your broker. Message them if anything needs to change.</p>
          <Link to={`/applications/${app.id}`} className="mt-3 inline-block text-sm font-medium text-primary hover:underline">View the application</Link>
        </Card>
      </div>
    );
  }

  const kind = applicantKind(app);
  const sections = parseSectionKeys(app.client_sections);
  const showDocs = !sections || sections.has('documents');
  return (
    <div className="space-y-6 max-w-4xl">
      {crumbs}
      {app.is_locked && (
        <Card><p className="text-sm">Your broker is working on this application at the moment, so it can&rsquo;t be changed. You can still read it below.</p></Card>
      )}
      <CompleteApplication
        base={`/applications/${app.id}/my-profile`}
        info={{
          applicantLabel: kind.kind === 'entity' ? `Entity applicant · ${kind.detail}` : `Individual applicant · ${kind.detail}`,
          applicantName: applicantDisplayName(app) || 'Your application',
          loanLabel: LOAN_TYPE_LABELS[app.loan_type] ?? app.loan_type,
          amount: app.amount ?? null,
          role: kind.kind === 'entity' ? 'director' : null,
          sections,
        }}
        extra={showDocs ? (
          <Card padding="sm">
            <div className="flex items-center justify-between gap-3 text-sm">
              <span><span className="font-medium">Supporting documents</span> <span className="text-muted-foreground">— upload payslips, ID and statements on your application page.</span></span>
              <Link to={`/applications/${app.id}`} className="font-medium text-primary hover:underline whitespace-nowrap">Upload documents</Link>
            </div>
          </Card>
        ) : undefined}
        onSigned={() => {
          toast('Signed and sent to your broker', 'success');
          navigate(`/applications/${app.id}`);
        }}
      />
    </div>
  );
}
