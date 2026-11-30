import { useSearchParams } from 'react-router-dom';
import AddLead from '../referrer/AddLead';
import NewApplication from './NewApplication';

/* Staff "New application": the short form — the loan, who's applying, the
   referrer and what to send. Cloning an application (?cloneFrom=) still runs
   through AddLead, which copies the source's details and re-enters the loan. */
export default function CreateApplication() {
  const [params] = useSearchParams();
  if (params.get('cloneFrom')) {
    return (
      <AddLead
        basePath="/admin/applications"
        title="Clone Application"
        submitLabel="Create Application"
        skipEngagement
        showFullDetails
      />
    );
  }
  return <NewApplication />;
}
