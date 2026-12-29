// App-wide constants.

// Production go-live date (YYYY-MM-DD, IST). Data before this was test/dev data that was
// wiped during pre-production cleanup, so the app must NOT evaluate or display any attendance
// status for earlier dates — they render blank, never "Absent" (nor "Sunday"/"Holiday").
export const LAUNCH_DATE = '2026-07-01';

// the ERP frames this portal and signs its user in (ERP DECISIONS 223)
export const ERP = 'https://erp.senkenindia.in';
