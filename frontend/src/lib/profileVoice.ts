import { createContext, useContext } from 'react';

// Who is reading the profile panels: the team ("they") or the person themselves
// ("you", on the Complete your application form). Panels default to staff.
export type ProfileVoice = 'staff' | 'self';

export const ProfileVoiceContext = createContext<ProfileVoice>('staff');

/** Pick the staff or the applicant's wording for the current panel. */
export function useVoice(): (staff: string, self: string) => string {
  const voice = useContext(ProfileVoiceContext);
  return (staff, self) => (voice === 'self' ? self : staff);
}
