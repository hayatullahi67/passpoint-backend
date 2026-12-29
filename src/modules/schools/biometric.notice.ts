/**
 * Constants and wording for the face-biometric feature.
 *
 * The notice below is the APPROVED wording, signed off on 2026-12-29. Never
 * edit its meaning in place: if the wording changes, bump the version and set
 * status back to 'draft' until it is approved again. Consent rows keep the
 * version they agreed to, and only a consent whose version matches the current
 * notice counts for enrolment.
 */

/** The one recognition model the server accepts embeddings from. */
export const BIOMETRIC_MODEL_VERSION = 'sface_v1';
export const BIOMETRIC_METHOD = 'face';

export interface BiometricNotice {
  version: string;
  status: 'draft' | 'approved';
  title: string;
  summary: string;
  sections: { heading: string; body: string }[];
}

export const BIOMETRIC_NOTICE: BiometricNotice = {
  version: '2026-12-29',
  status: 'approved',
  title: 'Face recognition at the school gate',
  summary:
    'This notice explains how your school uses face recognition to identify students and pickup collectors at the gate, what is stored, who can see it, and how to withdraw consent. Face recognition is optional — codes and QR cards always keep working.',
  sections: [
    {
      heading: 'Why face recognition is being introduced',
      body: 'The gate can already identify a student or a pickup collector from a code or QR card. A face check is an alternative way to identify the same person at the gate, so the officer can use whichever works. Using a code always remains possible.',
    },
    {
      heading: 'What is collected and stored',
      body: 'An authorised school staff member takes a picture in the school’s app. The app converts the picture on the phone into a set of 128 numbers (a face template) and sends only those numbers to Hentory’s server. The picture itself is not uploaded or kept. The numbers are stored encrypted, cannot be turned back into a photograph, and are never compared with another school’s records.',
    },
    {
      heading: 'Who may see it',
      body: 'Only the school’s own records are ever compared. The school’s security officers can use a face check at the gate to identify a student or collector, but cannot view the stored numbers. Parents can see whether their child is enrolled, but not the numbers. Other schools can never see or match a student from this school.',
    },
    {
      heading: 'How long it is kept',
      body: 'A student’s template is kept while the student is enrolled at the school and consent is active. It is deactivated — no longer usable for matching — when the student leaves the school, when consent is withdrawn, or when the school asks for it to be removed. A collector’s template belongs to one pickup pass and is deactivated when that pass is used, revoked or expires. The school and Hentory keep a minimal record that consent was given or withdrawn.',
    },
    {
      heading: 'Your choice and how to withdraw consent',
      body: 'Face enrolment is optional. A parent or legal guardian decides in the app whether to allow it. Saying no, or withdrawing consent later, does not stop the child using their student card or a pickup pass. Withdrawal takes effect immediately and face recognition stops working for that child.',
    },
    {
      heading: 'Collectors',
      body: 'A parent can offer face enrolment for a named pickup collector on a pickup pass. The collector must read this notice themselves, agree themselves and complete their own face capture with a staff member — a parent cannot do it on their behalf. If the collector prefers not to, the pickup pass code works exactly as before.',
    },
    {
      heading: 'Limits',
      body: 'Face recognition can fail in poor light or with an unclear view, and the officer always reviews the person’s photo before acting. A face match never by itself allows a child to leave: the same pickup-pass and release rules apply as with a code.',
    },
  ],
};
